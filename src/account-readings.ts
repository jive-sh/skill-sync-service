import type { AccountUsage } from "@jive-sh/skill-sync";
import { Option } from "effect";
import { Query } from "effect-qb";
import { Query as SqliteQuery } from "effect-qb/sqlite";
import { accountReadings, batch, rows, sessionFirstReports } from "./database";
import { accountsFrom, sessionKey } from "./usage";

/**
 * What the service keeps of the account usage each machine's daemon reports: the machine's latest reading of each account
 * (`account_readings`), and which machine reported each session first (`session_first_reports`), which decides where a
 * session found on two machines with the same last activity counts (`groupAccounts`).
 */

/** Longer than any tool's 30-day period, so a session still counted keeps its first reporter. */
const SESSION_FIRST_REPORT_KEPT_MS = 45 * 24 * 60 * 60 * 1000;
/** Rows of `session_first_reports` to one insert: 4 bound parameters a row, under D1's 100 a statement. */
const FIRST_REPORTS_PER_STATEMENT = 24;
/** Sessions of one tool to one statement marking them shared: a bound parameter each, under D1's 100 with the 4 others. */
const SESSIONS_PER_SHARED_MARK = 90;

/**
 * The first reports a dashboard reads: those of sessions more than one machine reported. `groupAccounts` asks who reported
 * a session first only when two machines' readings of it agree, so no other first report changes what a dashboard shows.
 * Reading every one, every session of the last 45 days, was 79% of D1's rows read on 2026-12-31 (1,819 rows, 285 times);
 * through the index on `shared`, this read grows only with the sessions copied between machines.
 */
export const SHARED_FIRST_REPORTS = Query.select({
  tool: sessionFirstReports.tool,
  session_id: sessionFirstReports.session_id,
  machine_key: sessionFirstReports.machine_key,
}).pipe(Query.from(sessionFirstReports), Query.where(Query.eq(sessionFirstReports.shared, 1)));

/** What saving a machine's report changed. */
export interface SavedAccountReadings {
  /** Whether what `SHARED_FIRST_REPORTS` reads may have changed: a session became shared, or the oldest first reports were deleted. */
  readonly sharedFirstReportsChanged: boolean;
  /** The sessions the machine reported for the first time. */
  readonly newSessions: number;
}

/**
 * The machine's latest reading of each account, replacing the last one; a folder it no longer sends is gone from the
 * machine, so its row goes too. Each session the machine reports for the first time is recorded as first reported by it,
 * or, when another machine reported it first, marked shared.
 *
 * A session is new to the machine when its last readings did not hold it: every session in a reading was recorded in the
 * batch that saved the reading, which D1 applies whole. So a report reads this machine's readings alone, by primary key,
 * and never `session_first_reports`: a daemon reports every session of the last 30 days each time a figure changes.
 */
export async function saveAccountReadings(
  db: D1Database,
  input: { readonly machineKey: string; readonly usage: ReadonlyArray<AccountUsage>; readonly now: number },
): Promise<SavedAccountReadings> {
  const { machineKey, usage, now } = input;
  const previous = await rows(
    db,
    Query.select({ usage: accountReadings.usage }).pipe(Query.from(accountReadings), Query.where(Query.eq(accountReadings.machine_key, machineKey))),
  );
  const previousAccounts = previous.flatMap((row) => accountsFrom([JSON.parse(row.usage)]));
  const reported = new Set(previousAccounts.flatMap(sessionsOf).map(sessionKey));
  const sessions = usage.flatMap(sessionsOf).filter((session) => !reported.has(sessionKey(session)));
  // Several sessions to a statement, as many as D1's limit of 100 bound parameters takes at 4 a row.
  const firstReportRows = sessions.map((session) => ({ tool: session.tool, session_id: session.id, machine_key: machineKey, reported_at: now }));
  const firstReports = chunks(firstReportRows, FIRST_REPORTS_PER_STATEMENT).map((chunk) =>
    Query.insert(sessionFirstReports).pipe(
      Query.from(Query.values(chunk)),
      SqliteQuery.onConflict(["tool", "session_id"], {
        update: { reported_at: sessionFirstReports.reported_at },
        where: Query.eq(Query.literal(1), Query.literal(0)),
      }),
    ),
  );
  // A session another machine reported first is on both machines now, so dashboards read who that was.
  const sharedMarks = [...new Set(sessions.map((session) => session.tool))].flatMap((tool) => {
    const ids = sessions.filter((session) => session.tool === tool).map((session) => session.id);
    return chunks(ids, SESSIONS_PER_SHARED_MARK).map((chunk) =>
      Query.update(sessionFirstReports, { shared: 1 }).pipe(
        Query.where(
          Query.and(
            Query.eq(sessionFirstReports.tool, tool),
            Query.in(sessionFirstReports.session_id, ...chunk),
            Query.neq(sessionFirstReports.machine_key, machineKey),
            Query.neq(sessionFirstReports.shared, 1),
          ),
        ),
        Query.returning({ tool: sessionFirstReports.tool }),
      ),
    );
  });
  // At most `MAX_ACCOUNTS` homes, so the list of them fits in one statement.
  const homes = usage.map((account) => account.home);
  const changed = await batch(db, [
    ...firstReports,
    ...sharedMarks,
    // Past every tool's period, a session counts nowhere, so who reported it first no longer matters.
    Query.delete(sessionFirstReports).pipe(
      Query.where(Query.lt(sessionFirstReports.reported_at, now - SESSION_FIRST_REPORT_KEPT_MS)),
      Query.returning({ tool: sessionFirstReports.tool }),
    ),
    isNonEmpty(homes)
      ? Query.delete(accountReadings).pipe(
          Query.where(Query.and(Query.eq(accountReadings.machine_key, machineKey), Query.notIn(accountReadings.home, ...homes))),
        )
      : Query.delete(accountReadings).pipe(Query.where(Query.eq(accountReadings.machine_key, machineKey))),
    ...usage.map((account) =>
      Query.upsert(
        accountReadings,
        { machine_key: machineKey, home: account.home, usage: JSON.stringify(account), reported_at: now },
        ["machine_key", "home"],
        { usage: Query.excluded(accountReadings.usage), reported_at: Query.excluded(accountReadings.reported_at) },
      ),
    ),
  ]);
  // How many rows the marks and the deletion of old first reports changed: each returns the rows it changed.
  const markedOrDeleted = changed.slice(firstReports.length, firstReports.length + sharedMarks.length + 1);
  return { sharedFirstReportsChanged: markedOrDeleted.some((count) => count > 0), newSessions: sessions.length };
}

/** The sessions an account's reading names, each with its tool; none when its local use could not be read. */
const sessionsOf = (account: AccountUsage): Array<{ readonly tool: AccountUsage["tool"]; readonly id: string }> =>
  account.local.state === "spend" || account.local.state === "tokens" ? account.local.sessions.map((session) => ({ tool: account.tool, id: session.id })) : [];

/** `list` in runs of `size`, the last one shorter. */
const chunks = <A>(list: ReadonlyArray<A>, size: number): Array<[A, ...A[]]> => {
  const runs: Array<[A, ...A[]]> = [];
  for (let start = 0; start < list.length; start += size) {
    const slice = list.slice(start, start + size);
    const maybeFirst = Option.fromUndefinedOr(slice[0]);
    if (Option.isSome(maybeFirst)) runs.push([maybeFirst.value, ...slice.slice(1)]);
  }
  return runs;
};

const isNonEmpty = <A>(list: A[]): list is [A, ...A[]] => list.length > 0;
