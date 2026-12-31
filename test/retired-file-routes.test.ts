import { expect, mock, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { MACHINE_KEY_HEADER } from "@jive-sh/skill-sync";
import { Option, Schema } from "effect";
import type { Env } from "../src/env";
import type { Hub } from "../src/hub";
import { HeadReportedSchema, SkillsRepositoryStateSchema } from "../src/skills-repository";
import { d1, migratedDatabase, type ExecutedStatement } from "./d1";

/**
 * Skill files sync through the skills repository, and the service holds none: the routes daemons synced files through
 * answer 410 and touch nothing, while the repository's routes and folder registration keep working. Each request goes
 * through the Worker's own `fetch`, over a migrated database and a hub that records what it is asked.
 */

// The Worker's module defines the hub as a Durable Object, whose base class only the Workers runtime has.
mock.module("cloudflare:workers", () => ({ DurableObject: class {} }));
const { default: worker } = await import("../src/index");

function unused(name: string): never {
  throw new Error(`Unexpected ${name} in test`);
}

const jsonOf = async (response: Response): Promise<unknown> => response.json();
const nullValue = (): unknown => JSON.parse("null");
const decodeHeadReported = Schema.decodeUnknownSync(HeadReportedSchema);
const decodeState = Schema.decodeUnknownSync(SkillsRepositoryStateSchema);
const NameRowsSchema = Schema.Array(Schema.Struct({ name: Schema.String }));

/** A Jive machine key as jive-daemon reports one: the raw P-256 point, base64url. */
const machineKey = (): string => {
  const { publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const exported = publicKey.export({ format: "der", type: "spki" });
  const der: Uint8Array = typeof exported === "string" ? new TextEncoder().encode(exported) : exported;
  const point = der.subarray(-65);
  let binary = "";
  for (const byte of point) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
};
const commit = (letter: string) => letter.repeat(40);

/** The hub as the Worker reaches it, `HUB.get(HUB.idFromName(...))`: its `fetch` records each path it is asked for and does nothing else. */
function hubNamespace(paths: Array<string>): DurableObjectNamespace<Hub> {
  const stub: DurableObjectStub<Hub> = {
    get __DURABLE_OBJECT_BRAND(): never {
      return unused("DurableObjectStub brand");
    },
    id: { toString: () => "global", equals: (other) => other.toString() === "global" },
    fetch: async (input) => {
      paths.push(new URL(input instanceof Request ? input.url : String(input)).pathname);
      return new Response();
    },
    connect: () => unused("DurableObjectStub.connect"),
  };
  return {
    newUniqueId: () => unused("DurableObjectNamespace.newUniqueId"),
    idFromName: (name) => ({ toString: () => name, equals: (other) => other.toString() === name }),
    idFromString: () => unused("DurableObjectNamespace.idFromString"),
    get: () => stub,
    getByName: () => stub,
    jurisdiction: () => unused("DurableObjectNamespace.jurisdiction"),
  };
}

/** A request as a signed-in daemon sends it, or with no sign-in at all. */
interface Sent {
  readonly method: string;
  readonly maybeBody: Option.Option<string>;
  readonly signedIn: boolean;
}
const GET: Sent = { method: "GET", maybeBody: Option.none(), signedIn: true };
const withBody = (method: string, body: unknown): Sent => ({ method, maybeBody: Option.some(JSON.stringify(body)), signedIn: true });

/** The Worker's bindings, each statement D1 ran and each path the hub was asked for. */
function service(input: { readonly maybeRepository: Option.Option<string> } = { maybeRepository: Option.some("owner/skills") }) {
  const db = migratedDatabase();
  const executed: ExecutedStatement[] = [];
  const hubPaths: string[] = [];
  const bindings: Env = {
    DB: d1(
      db,
      Option.some((statement) => {
        executed.push(statement);
      }),
    ),
    HUB: hubNamespace(hubPaths),
    CF_VERSION_METADATA: { id: "", tag: "", timestamp: "" },
  };
  const repositoryVars = Option.match(input.maybeRepository, {
    onNone: () => ({}),
    onSome: (repository) => ({ SKILLS_REPOSITORY: repository, SKILLS_REPOSITORY_ORGANIZATION: "owner" }),
  });
  const env = Object.assign(bindings, { DEV_TOKEN: "devtok" }, repositoryVars);
  const key = machineKey();
  const send = (path: string, sent: Sent = GET) =>
    worker.fetch(
      new Request(`https://skill-sync.test${path}`, {
        method: sent.method,
        headers: sent.signedIn ? { authorization: "Bearer devtok", [MACHINE_KEY_HEADER]: key, "content-type": "application/json" } : {},
        ...Option.match(sent.maybeBody, { onNone: () => ({}), onSome: (body) => ({ body }) }),
      }),
      env,
    );
  return { db, executed, hubPaths, key, send };
}

const RETIRED = [
  { name: "GET /files", method: "GET", path: "/files?since=0" },
  { name: "PUT /files", method: "PUT", path: "/files" },
  { name: "GET /content/<hash>", method: "GET", path: `/content/${"a".repeat(64)}` },
  { name: "GET /skills", method: "GET", path: "/skills" },
  { name: "PUT /skills/<name>", method: "PUT", path: "/skills/pr-watch" },
];

test.each(RETIRED)("$name answers 410 naming the repository, signed in or not, and touches no table and no hub", async ({ method, path }) => {
  const { executed, hubPaths, send } = service();
  for (const signedIn of [true, false]) {
    const response = await send(path, { method, maybeBody: method === "PUT" ? Option.some("{}") : Option.none(), signedIn });
    expect(response.status).toBe(410);
    expect(await jsonOf(response)).toEqual({
      error: "skill files sync through the GitHub repository owner/skills, not this service: run `skill-sync upgrade`",
    });
  }
  expect(executed).toEqual([]);
  expect(hubPaths).toEqual([]);
});

test("without a named repository a retired file route still answers 410, saying files no longer sync here", async () => {
  const { executed, send } = service({ maybeRepository: Option.none() });
  const response = await send("/files?since=0");
  expect(response.status).toBe(410);
  expect(await jsonOf(response)).toEqual({ error: "this service no longer syncs skill files: run `skill-sync upgrade`" });
  expect(executed).toEqual([]);
});

test("the skills repository's routes still work: read the head, report a new one, and the hub tells every daemon once", async () => {
  const { hubPaths, send } = service();
  const read = async () => jsonOf(await send("/skills-repository"));
  expect(await read()).toEqual({ repository: "owner/skills", organization: "owner", head: nullValue() });

  const reported = await send("/skills-repository/head", withBody("PUT", { from: nullValue(), to: commit("a") }));
  expect(reported.status).toBe(200);
  expect(decodeHeadReported(await jsonOf(reported)).moved).toBe(true);
  expect(hubPaths).toEqual(["/changed"]);
  expect(Option.map(decodeState(await read()).head, (head) => head.sha)).toEqual(Option.some(commit("a")));

  const moved = await send("/skills-repository/head", withBody("PUT", { from: commit("a"), to: commit("b") }));
  expect(decodeHeadReported(await jsonOf(moved)).moved).toBe(true);
  expect(hubPaths).toEqual(["/changed", "/changed"]);
});

test("a registration keeps each folder's skills by name, never their files, and answers enabled folders with no skill list", async () => {
  const { db, hubPaths, key, send } = service();
  const report = {
    folders: [{ path: "/home/someone/.claude/skills", skills: [{ name: "pr-watch", files: [{ path: "pr-watch/SKILL.md", hash: "a".repeat(64) }] }] }],
  };
  const register = async () => jsonOf(await send("/folders", withBody("POST", report)));

  expect(await register()).toEqual({ folders: [] });
  expect(db.query("SELECT * FROM skills").all()).toEqual([{ machine_key: key, folder: "/home/someone/.claude/skills", skill: "pr-watch" }]);
  expect(hubPaths).toEqual(["/refresh"]);

  // The same report again changes nothing, so no dashboard is refreshed.
  db.run("UPDATE folders SET enabled = 1");
  expect(await register()).toEqual({ folders: [{ path: "/home/someone/.claude/skills", skills: [] }] });
  expect(hubPaths).toEqual(["/refresh"]);
});

test("migration 0006 drops the file index and the synced list, and keeps each folder's skills by name", () => {
  const db = migratedDatabase({
    maybeBefore: Option.some({
      migration: "0006_remove_file_sync.sql",
      sql: `
    INSERT INTO machines (key, id, created_at) VALUES ('k', 'panda', 0);
    INSERT INTO folders (machine_key, path, enabled, detected_at) VALUES ('k', '/skills', 1, 0);
    INSERT INTO skills (machine_key, folder, skill, files) VALUES ('k', '/skills', 'pr-watch', '[{"path":"pr-watch/SKILL.md","hash":"h"}]');
    INSERT INTO files VALUES ('pr-watch/SKILL.md', 'h', 1, 0, 'k', 0);
    INSERT INTO synced_skills VALUES ('pr-watch', 0, NULL);
  `,
    }),
  });
  const objects = Schema.decodeUnknownSync(NameRowsSchema)(db.query("SELECT name FROM sqlite_master WHERE type IN ('table', 'index')").all());
  expect(objects.map((row) => row.name).filter((name) => name.startsWith("files") || name === "synced_skills")).toEqual([]);
  expect(db.query("SELECT * FROM skills").all()).toEqual([{ machine_key: "k", folder: "/skills", skill: "pr-watch" }]);
});
