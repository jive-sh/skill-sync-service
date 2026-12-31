import type { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { Option, Schema } from "effect";
import { getSkillsRepository, getState, HeadReportedSchema, readHead, reportHead, SkillsRepositoryStateSchema } from "../src/skills-repository";
import { d1, migratedDatabase, type ExecutedStatement } from "./d1";

const repository = { repository: "owner/skills", organization: "owner" } as const;
const commit = (letter: string) => letter.repeat(40);
const nullValue = (): unknown => JSON.parse("null");

const decodeHeadReported = Schema.decodeUnknownSync(HeadReportedSchema);
const decodeState = Schema.decodeUnknownSync(SkillsRepositoryStateSchema);
const ExplainRowSchema = Schema.Struct({ detail: Schema.String });

interface ReportOverrides {
  readonly maybeMachineKey: Option.Option<string>;
  readonly maybeNow: Option.Option<number>;
}

const DEFAULT_REPORT_OVERRIDES: ReportOverrides = {
  maybeMachineKey: Option.none(),
  maybeNow: Option.none(),
};

/** The service's database, each statement it ran, and how many times the hub was asked to send `changed`. */
function service() {
  const db = migratedDatabase();
  const executed: ExecutedStatement[] = [];
  const binding = d1(
    db,
    Option.some((statement) => {
      executed.push(statement);
    }),
  );
  const state = { announced: 0 };
  const report = async (body: unknown, input: ReportOverrides = DEFAULT_REPORT_OVERRIDES) => {
    const response = await reportHead({
      request: new Request("https://skill-sync.test/skills-repository/head", {
        method: "PUT",
        body: typeof body === "string" ? body : JSON.stringify(body),
      }),
      db: binding,
      repository,
      machineKey: Option.getOrElse(input.maybeMachineKey, () => "machine-a"),
      now: Option.getOrElse(input.maybeNow, () => 5_000),
      announceChanged: async () => {
        state.announced += 1;
      },
    });
    const parsed: unknown = JSON.parse(await response.text());
    return { status: response.status, rawBody: parsed, maybeBody: Schema.decodeUnknownOption(HeadReportedSchema)(parsed) };
  };
  const head = async (): Promise<Option.Option<string>> => Option.map(await readHead(binding, repository), (entry) => entry.sha);
  return { db, binding, executed, state, report, head };
}

test("the repository and its organization come from the Worker variables; nothing is named unless both are valid", () => {
  expect(getSkillsRepository({ maybeRepository: Option.none(), maybeOrganization: Option.none() })).toEqual(Option.none());
  expect(getSkillsRepository({ maybeRepository: Option.some("owner/skills"), maybeOrganization: Option.none() })).toEqual(Option.none());
  expect(getSkillsRepository({ maybeRepository: Option.none(), maybeOrganization: Option.some("owner") })).toEqual(Option.none());
  for (const bad of ["skills", "owner/skills/x", "-owner/skills", "https://github.com/owner/skills", ""]) {
    expect(getSkillsRepository({ maybeRepository: Option.some(bad), maybeOrganization: Option.some("owner") })).toEqual(Option.none());
  }
  expect(getSkillsRepository({ maybeRepository: Option.some("owner/skills"), maybeOrganization: Option.some("Not An Org") })).toEqual(Option.none());
  expect(getSkillsRepository({ maybeRepository: Option.some("ozyman42/skills"), maybeOrganization: Option.some("ozyman42") })).toEqual(
    Option.some({ repository: "ozyman42/skills", organization: "ozyman42" }),
  );
});

test("before any report the head is null; the first report from null records it and has the hub tell every daemon once", async () => {
  const { binding, report, state } = service();
  const beforeRaw: unknown = JSON.parse(await (await getState(binding, repository)).text());
  expect(beforeRaw).toEqual({ repository: "owner/skills", organization: "owner", head: nullValue() });
  expect(decodeState(beforeRaw)).toEqual({ repository: "owner/skills", organization: "owner", head: Option.none() });

  const first = await report({ from: nullValue(), to: commit("a") });
  expect(first.status).toBe(200);
  expect(first.rawBody).toEqual({ moved: true, head: { sha: commit("a"), reportedAt: 5_000 } });
  expect(state.announced).toBe(1);
  const after = decodeState(JSON.parse(await (await getState(binding, repository)).text()));
  expect(after.head).toEqual(Option.some({ sha: commit("a"), reportedAt: 5_000 }));
});

test("the head moves only from the commit the daemon read: a report that read an older head never moves it back", async () => {
  const { report, head, state } = service();
  await report({ from: nullValue(), to: commit("a") });
  const movedToB = await report({ from: commit("a"), to: commit("b") }, { maybeMachineKey: Option.none(), maybeNow: Option.some(6_000) });
  expect(decodeHeadReported(movedToB.rawBody)).toEqual({ moved: true, head: Option.some({ sha: commit("b"), reportedAt: 6_000 }) });
  // A daemon that read `a`, then saw an older or another commit, reports after `b` landed: it is told the head is `b`.
  const stale = await report({ from: commit("a"), to: commit("c") }, { maybeMachineKey: Option.none(), maybeNow: Option.some(7_000) });
  expect(stale.status).toBe(200);
  expect(stale.rawBody).toEqual({ moved: false, head: { sha: commit("b"), reportedAt: 6_000 } });
  // A second first report finds a head already there.
  const secondFirst = await report({ from: nullValue(), to: commit("d") });
  expect(Option.getOrThrow(secondFirst.maybeBody).moved).toBe(false);
  // Reporting the head it already is moves nothing.
  const same = await report({ from: commit("b"), to: commit("b") });
  expect(same.rawBody).toEqual({ moved: false, head: { sha: commit("b"), reportedAt: 6_000 } });
  expect(await head()).toEqual(Option.some(commit("b")));
  expect(state.announced).toBe(2);
});

test("the machine that moved the head is recorded with it", async () => {
  const { db, report } = service();
  await report({ from: nullValue(), to: commit("a") }, { maybeMachineKey: Option.some("machine-a"), maybeNow: Option.none() });
  await report({ from: commit("a"), to: commit("b") }, { maybeMachineKey: Option.some("machine-b"), maybeNow: Option.none() });
  expect(db.query("SELECT repository, sha, reported_by_key FROM skills_repository_heads").all()).toEqual([
    { repository: "owner/skills", sha: commit("b"), reported_by_key: "machine-b" },
  ]);
});

test("a report that is not two full commit ids is refused and changes nothing", async () => {
  const { report, head, state } = service();
  for (const body of [
    "not json",
    { to: commit("a") },
    { from: nullValue() },
    { from: nullValue(), to: "abc123" },
    { from: "HEAD", to: commit("a") },
    { from: nullValue(), to: commit("A") },
  ]) {
    expect((await report(body)).status).toBe(400);
  }
  expect(await head()).toEqual(Option.none());
  expect(state.announced).toBe(0);
});

test("SHA-256 commit ids are accepted as well as SHA-1", async () => {
  const { report, head } = service();
  const moved = await report({ from: nullValue(), to: "e".repeat(64) });
  expect(Option.getOrThrow(moved.maybeBody).moved).toBe(true);
  expect(await head()).toEqual(Option.some("e".repeat(64)));
});

/** Statements that read a whole table, which D1 counts as one row read per row in it. */
const fullScans = (db: Database, executed: ReadonlyArray<ExecutedStatement>) =>
  executed
    .flatMap((statement) => Schema.decodeUnknownSync(Schema.Array(ExplainRowSchema))(db.query(`EXPLAIN QUERY PLAN ${statement.sql}`).all()))
    .filter((step) => step.detail.startsWith("SCAN"));

/**
 * Tracking the head here exists so files stop spending the service's daily allowance, so what a report and a read cost is
 * pinned: one statement by primary key each, and the hub asked only when the head moved. Growing any of these fails.
 */
test("a report that moves the head is one statement by primary key and one hub request; a read is one statement by primary key", async () => {
  const { db, binding, executed, report, state } = service();
  await report({ from: nullValue(), to: commit("a") });
  await report({ from: commit("a"), to: commit("b") });
  expect({
    statements: executed.length,
    rowsChanged: executed.reduce((sum, s) => sum + s.changes, 0),
    fullScans: fullScans(db, executed).length,
    hub: state.announced,
  }).toEqual({ statements: 2, rowsChanged: 2, fullScans: 0, hub: 2 });

  executed.length = 0;
  await getState(binding, repository);
  expect({
    statements: executed.length,
    rowsChanged: executed.reduce((sum, s) => sum + s.changes, 0),
    fullScans: fullScans(db, executed).length,
  }).toEqual({ statements: 1, rowsChanged: 0, fullScans: 0 });

  executed.length = 0;
  await report({ from: commit("a"), to: commit("c") });
  expect({
    statements: executed.length,
    rowsChanged: executed.reduce((sum, s) => sum + s.changes, 0),
    fullScans: fullScans(db, executed).length,
    hub: state.announced,
  }).toEqual({ statements: 2, rowsChanged: 0, fullScans: 0, hub: 2 });
});
