import { expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { Option } from "effect";
import { getSkillsRepository, getState, readHead, reportHead, type HeadReported, type SkillsRepositoryState } from "../src/skills-repository";
import { d1, migratedDatabase, type ExecutedStatement } from "./d1";

const repository = { repository: "owner/skills", organization: "owner" } as const;
const commit = (letter: string) => letter.repeat(40);

/** The service's database, each statement it ran, and how many times the hub was asked to send `changed`. */
function service() {
  const db = migratedDatabase();
  const executed: ExecutedStatement[] = [];
  const binding = d1(db, (statement) => executed.push(statement)) as never as D1Database;
  const state = { announced: 0 };
  const report = async (body: unknown, input: { readonly machineKey?: string; readonly now?: number } = {}) => {
    const response = await reportHead({
      request: new Request("https://skill-sync.test/skills-repository/head", { method: "PUT", body: typeof body === "string" ? body : JSON.stringify(body) }),
      db: binding, repository, machineKey: input.machineKey ?? "machine-a", now: input.now ?? 5_000,
      announceChanged: async () => { state.announced += 1; },
    });
    return { status: response.status, body: await response.json() as HeadReported };
  };
  const head = async () => (await readHead(binding, repository))?.sha ?? null;
  return { db, binding, executed, state, report, head };
}

test("the repository and its organization come from the Worker variables; nothing is named unless both are valid", () => {
  expect(getSkillsRepository({ repository: undefined, organization: undefined })).toEqual(Option.none());
  expect(getSkillsRepository({ repository: "owner/skills", organization: undefined })).toEqual(Option.none());
  expect(getSkillsRepository({ repository: undefined, organization: "owner" })).toEqual(Option.none());
  for (const bad of ["skills", "owner/skills/x", "-owner/skills", "https://github.com/owner/skills", ""]) {
    expect(getSkillsRepository({ repository: bad, organization: "owner" })).toEqual(Option.none());
  }
  expect(getSkillsRepository({ repository: "owner/skills", organization: "Not An Org" })).toEqual(Option.none());
  expect(getSkillsRepository({ repository: "ozyman42/skills", organization: "ozyman42" })).toEqual(Option.some({ repository: "ozyman42/skills", organization: "ozyman42" }));
});

test("before any report the head is null; the first report from null records it and has the hub tell every daemon once", async () => {
  const { binding, report, state } = service();
  const before = await (await getState(binding, repository)).json() as SkillsRepositoryState;
  expect(before).toEqual({ repository: "owner/skills", organization: "owner", head: null });

  expect(await report({ from: null, to: commit("a") })).toEqual({ status: 200, body: { moved: true, head: { sha: commit("a"), reportedAt: 5_000 } } });
  expect(state.announced).toBe(1);
  const after = await (await getState(binding, repository)).json() as SkillsRepositoryState;
  expect(after.head).toEqual({ sha: commit("a"), reportedAt: 5_000 });
});

test("the head moves only from the commit the daemon read: a report that read an older head never moves it back", async () => {
  const { report, head, state } = service();
  await report({ from: null, to: commit("a") });
  expect((await report({ from: commit("a"), to: commit("b") }, { now: 6_000 })).body).toEqual({ moved: true, head: { sha: commit("b"), reportedAt: 6_000 } });
  // A daemon that read `a`, then saw an older or another commit, reports after `b` landed: it is told the head is `b`.
  expect(await report({ from: commit("a"), to: commit("c") }, { now: 7_000 })).toEqual({ status: 200, body: { moved: false, head: { sha: commit("b"), reportedAt: 6_000 } } });
  // A second first report finds a head already there.
  expect((await report({ from: null, to: commit("d") })).body.moved).toBe(false);
  // Reporting the head it already is moves nothing.
  expect((await report({ from: commit("b"), to: commit("b") })).body).toEqual({ moved: false, head: { sha: commit("b"), reportedAt: 6_000 } });
  expect(await head()).toBe(commit("b"));
  expect(state.announced).toBe(2);
});

test("the machine that moved the head is recorded with it", async () => {
  const { db, report } = service();
  await report({ from: null, to: commit("a") }, { machineKey: "machine-a" });
  await report({ from: commit("a"), to: commit("b") }, { machineKey: "machine-b" });
  expect(db.query("SELECT repository, sha, reported_by_key FROM skills_repository_heads").all())
    .toEqual([{ repository: "owner/skills", sha: commit("b"), reported_by_key: "machine-b" }]);
});

test("a report that is not two full commit ids is refused and changes nothing", async () => {
  const { report, head, state } = service();
  for (const body of ["not json", { to: commit("a") }, { from: null }, { from: null, to: "abc123" }, { from: "HEAD", to: commit("a") }, { from: null, to: commit("A") }]) {
    expect((await report(body)).status).toBe(400);
  }
  expect(await head()).toBe(null);
  expect(state.announced).toBe(0);
});

test("SHA-256 commit ids are accepted as well as SHA-1", async () => {
  const { report, head } = service();
  expect((await report({ from: null, to: "e".repeat(64) })).body.moved).toBe(true);
  expect(await head()).toBe("e".repeat(64));
});

/** Statements that read a whole table, which D1 counts as one row read per row in it. */
const fullScans = (db: Database, executed: ReadonlyArray<ExecutedStatement>) => executed
  .flatMap((statement) => db.query(`EXPLAIN QUERY PLAN ${statement.sql}`).all() as { detail: string }[])
  .filter((step) => step.detail.startsWith("SCAN"));

/**
 * Tracking the head here exists so files stop spending the service's daily allowance, so what a report and a read cost is
 * pinned: one statement by primary key each, and the hub asked only when the head moved. Growing any of these fails.
 */
test("a report that moves the head is one statement by primary key and one hub request; a read is one statement by primary key", async () => {
  const { db, binding, executed, report, state } = service();
  await report({ from: null, to: commit("a") });
  await report({ from: commit("a"), to: commit("b") });
  expect({ statements: executed.length, rowsChanged: executed.reduce((sum, s) => sum + s.changes, 0), fullScans: fullScans(db, executed).length, hub: state.announced })
    .toEqual({ statements: 2, rowsChanged: 2, fullScans: 0, hub: 2 });

  executed.length = 0;
  await getState(binding, repository);
  expect({ statements: executed.length, rowsChanged: executed.reduce((sum, s) => sum + s.changes, 0), fullScans: fullScans(db, executed).length })
    .toEqual({ statements: 1, rowsChanged: 0, fullScans: 0 });

  executed.length = 0;
  await report({ from: commit("a"), to: commit("c") });
  expect({ statements: executed.length, rowsChanged: executed.reduce((sum, s) => sum + s.changes, 0), fullScans: fullScans(db, executed).length, hub: state.announced })
    .toEqual({ statements: 2, rowsChanged: 0, fullScans: 0, hub: 2 });
});
