import type { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { Option, Schema } from "effect";
import { saveAccountReadings, SHARED_FIRST_REPORTS } from "../src/account-readings";
import { rows, sqlOf } from "../src/database";
import { accountsFrom, groupAccounts, sessionKey, type FirstReports } from "../src/usage";
import { d1, migratedDatabase, type ExecutedStatement } from "./d1";

const NOW = 1_000_000;
const MACHINES = "INSERT INTO machines (key, id, created_at) VALUES ('machine-a', 'panda', 0), ('machine-b', 'otter', 0), ('machine-c', 'heron', 0)";

const ExplainRowSchema = Schema.Struct({ detail: Schema.String });
const FirstReportRowsSchema = Schema.Array(
  Schema.Struct({ tool: Schema.Literals(["claude", "codex", "grok"]), session_id: Schema.String, machine_key: Schema.String }),
);
const ReadingRowsSchema = Schema.Array(Schema.Struct({ machine_key: Schema.String, usage: Schema.String, reported_at: Schema.Number }));
const SharedFlagsSchema = Schema.Array(Schema.Struct({ tool: Schema.String, session_id: Schema.String, shared: Schema.Number }));

/** The service's database with three machines, and each statement it ran. */
function service() {
  const db = migratedDatabase();
  db.run(MACHINES);
  const executed: ExecutedStatement[] = [];
  const binding = d1(
    db,
    Option.some((statement) => {
      executed.push(statement);
    }),
  );
  const save = (machineKey: string, sessionIds: ReadonlyArray<string>) => saveAccountReadings(binding, { machineKey, usage: report(sessionIds), now: NOW });
  return { db, binding, executed, save };
}

/** One Claude account's usage, as `accountsFrom` keeps it, naming `sessionIds`, each last active at the same moment, as a copied session is. */
const report = (sessionIds: ReadonlyArray<string>) =>
  accountsFrom([
    {
      tool: "claude",
      home: "~/.claude",
      identity: { id: "account", email: "someone@example.test", plan: "max" },
      limits: { state: "none", reason: "test" },
      local: { state: "tokens", periodDays: 30, sessions: sessionIds.map((id) => ({ id, amount: 1, lastActiveAt: 5 })) },
    },
  ]);

/**
 * How SQLite would run `sql`. Its EXPLAIN is finalized at once: SQLite never halts an EXPLAIN, bun:sqlite 1.5 leaves one active
 * after `all()`, and an active EXPLAIN of a write makes the next transaction's COMMIT fail with SQLITE_BUSY, "SQL statements in
 * progress" (https://github.com/oven-sh/bun/pull/46444, closed unmerged). Kept in `db.query()`'s cache, it failed the next batch.
 */
function queryPlan(db: Database, sql: string) {
  const explain = db.prepare(`EXPLAIN QUERY PLAN ${sql}`);
  const steps: unknown = explain.all();
  explain.finalize();
  return Schema.decodeUnknownSync(Schema.Array(ExplainRowSchema))(steps);
}

/** Steps that read every row of a table the reports are kept in, which D1 counts as one row read per row in it. */
const tableScans = (db: Database, statements: ReadonlyArray<string>) =>
  statements
    .flatMap((sql) => queryPlan(db, sql))
    .map((step) => step.detail)
    .filter((detail) => /^SCAN (TABLE )?(account_readings|session_first_reports)\b/.test(detail));

/** What the statements in `executed` cost: how many, how many read `session_first_reports` with a SELECT, and the whole-table scans. */
const cost = (db: Database, executed: ReadonlyArray<ExecutedStatement>) => ({
  statements: executed.length,
  firstReportSelects: executed.filter((statement) => /^\s*select\b/i.test(statement.sql) && statement.sql.includes("session_first_reports")).length,
  scans: tableScans(
    db,
    executed.map((statement) => statement.sql),
  ),
});

/**
 * The read this replaces took the whole of `session_first_reports` each time a session was recorded: 1,819 rows, 285 times
 * on 2026-12-31. A report now reads only its own machine's readings, by primary key, however many sessions others hold.
 */
test("a machine's usage report reads its own readings by primary key, and never the first reports other machines' sessions fill", async () => {
  const { db, executed, save } = service();
  await save(
    "machine-b",
    Array.from({ length: 500 }, (_, index) => `b${index}`),
  );

  executed.length = 0;
  await save("machine-a", ["s1", "s2"]);
  // Its readings; the new sessions' insert and shared mark; the deletion of old first reports; its readings replaced.
  expect(cost(db, executed)).toEqual({ statements: 6, firstReportSelects: 0, scans: [] });

  executed.length = 0;
  await save("machine-a", ["s1", "s2"]);
  expect(cost(db, executed)).toEqual({ statements: 4, firstReportSelects: 0, scans: [] });

  executed.length = 0;
  const third = await save("machine-a", ["s1", "s2", "s3"]);
  expect(cost(db, executed)).toEqual({ statements: 6, firstReportSelects: 0, scans: [] });
  expect(third.newSessions).toBe(1);
});

test("a session a second machine reports is marked shared, and dashboards read the shared ones alone, through an index", async () => {
  const { db, binding, save } = service();
  const changes = [
    await save("machine-a", ["s1", "s2"]),
    await save("machine-b", ["s2", "s3"]),
    await save("machine-a", ["s1", "s2", "s3"]),
    await save("machine-a", ["s1", "s2", "s3"]),
    await save("machine-c", ["s2"]),
  ].map((saved) => saved.sharedFirstReportsChanged);
  // Only a session newly on a second machine changes what dashboards read; one already shared doesn't again.
  expect(changes).toEqual([false, true, true, false, false]);

  const shared = Schema.decodeUnknownSync(FirstReportRowsSchema)(await rows(binding, SHARED_FIRST_REPORTS));
  expect([...shared].sort((a, b) => a.session_id.localeCompare(b.session_id))).toEqual([
    { tool: "claude", session_id: "s2", machine_key: "machine-a" },
    { tool: "claude", session_id: "s3", machine_key: "machine-b" },
  ]);
  expect(tableScans(db, [sqlOf(SHARED_FIRST_REPORTS)])).toEqual([]);
});

test("dashboards count each session on the machine they did when they read every first report", async () => {
  const { db, binding, save } = service();
  // machine-b ran s1 and reported it first; machine-a holds a copy, last active at the same moment, and a session of its own.
  await save("machine-b", ["s1"]);
  await save("machine-a", ["s1", "a1"]);

  // By key, so machine-a's copy of s1 is met first and only its first report can give s1 to machine-b.
  const readingRows = db.query("SELECT machine_key, usage, reported_at FROM account_readings ORDER BY machine_key").all();
  const readings = Schema.decodeUnknownSync(ReadingRowsSchema)(readingRows).flatMap((row) =>
    accountsFrom([JSON.parse(row.usage)]).map((usage) => ({ machineKey: row.machine_key, reportedAt: row.reported_at, usage })),
  );
  const firstReportsOf = (list: typeof FirstReportRowsSchema.Type): FirstReports =>
    new Map(list.map((row) => [sessionKey({ tool: row.tool, id: row.session_id }), row.machine_key] as const));
  const counted = (firstReports: FirstReports) =>
    groupAccounts(readings, firstReports)
      .flatMap((account) => account.machines)
      .map((machine) => ({ machineKey: machine.machineKey, sessions: machine.usage.local.state === "tokens" ? machine.usage.local.sessions : 0 }));

  const shared = firstReportsOf(Schema.decodeUnknownSync(FirstReportRowsSchema)(await rows(binding, SHARED_FIRST_REPORTS)));
  const everyRow = db.query("SELECT tool, session_id, machine_key FROM session_first_reports").all();
  const every = firstReportsOf(Schema.decodeUnknownSync(FirstReportRowsSchema)(everyRow));
  expect(counted(shared)).toEqual([
    { machineKey: "machine-a", sessions: 1 },
    { machineKey: "machine-b", sessions: 1 },
  ]);
  expect(groupAccounts(readings, shared)).toEqual(groupAccounts(readings, every));
  // Without the first reports the copy would count on machine-a, which comes first: the case depends on them.
  expect(counted(new Map())).toEqual([
    { machineKey: "machine-a", sessions: 2 },
    { machineKey: "machine-b", sessions: 0 },
  ]);
});

test("migration 0006 marks shared each session a machine other than its first reporter last reported", () => {
  const claude = (sessionIds: ReadonlyArray<string>) =>
    JSON.stringify({ tool: "claude", local: { state: "tokens", periodDays: 30, sessions: sessionIds.map((id) => ({ id, amount: 1, lastActiveAt: 5 })) } });
  // A reading from a daemon before 0.7.0 holds counts, not sessions.
  const countsOnly = JSON.stringify({ tool: "codex", local: { state: "tokens", count: 3 } });
  const db = migratedDatabase({
    maybeBefore: Option.some({
      migration: "0006_shared_first_reports.sql",
      sql: `
        ${MACHINES};
        INSERT INTO account_readings VALUES ('machine-a', '~/.claude', '${claude(["s1", "s2"])}', 0);
        INSERT INTO account_readings VALUES ('machine-b', '~/.claude', '${claude(["s2"])}', 0);
        INSERT INTO account_readings VALUES ('machine-b', '~/.codex', '${countsOnly}', 0);
        INSERT INTO session_first_reports VALUES ('claude', 's1', 'machine-a', 0), ('claude', 's2', 'machine-a', 0), ('codex', 's2', 'machine-b', 0);
      `,
    }),
  });
  const flags = db.query("SELECT tool, session_id, shared FROM session_first_reports ORDER BY tool, session_id").all();
  expect(Schema.decodeUnknownSync(SharedFlagsSchema)(flags)).toEqual([
    { tool: "claude", session_id: "s1", shared: 0 },
    { tool: "claude", session_id: "s2", shared: 1 },
    { tool: "codex", session_id: "s2", shared: 0 },
  ]);
});
