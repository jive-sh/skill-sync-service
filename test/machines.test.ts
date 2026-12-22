import { expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { generateKeyPairSync, sign } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { MACHINE_KEY_HEADER, machineKeyMessage, signInClaimMessage } from "@jive-sh/skill-sync";
import { authorizeMachine, machineKeyOf, registerMachineKey, renameMachine, verifyMachineSignature } from "../src/machines";
import { approveSignInRequest, claimSignInRequest, createSignInRequest, openSignInRequest } from "../src/sign-in-requests";
import { sha256Hex } from "../src/util";
import { d1, migratedDatabase } from "./d1";

/** A machine key as a daemon makes one: the raw Ed25519 public key in base64url, and a signer for its private half. */
function machineKey() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const key = publicKey.export({ format: "jwk" }).x!;
  return { key, sign: (message: string) => sign(null, Buffer.from(message), privateKey).toString("base64url") };
}

const envOf = (db: Database) => ({ DB: d1(db) }) as never;
const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
  new Request(`https://skill-sync.test${path}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });

/** Every row that stores a machine, as (table, key), so a test can see which key each one is under. */
const keyedRows = (db: Database) => db.query(`
  SELECT 'device_tokens' AS tab, machine_key AS key FROM device_tokens
  UNION ALL SELECT 'folders', machine_key FROM folders
  UNION ALL SELECT 'skills', machine_key FROM skills
  UNION ALL SELECT 'account_readings', machine_key FROM account_readings
  UNION ALL SELECT 'session_first_reports', machine_key FROM session_first_reports
  UNION ALL SELECT 'machine_refinements', machine_key FROM machine_refinements
  UNION ALL SELECT 'files', updated_by_key FROM files
  UNION ALL SELECT 'mcp_client_workflows', machine_key FROM mcp_client_workflows
  ORDER BY 1`).all() as { tab: string; key: string }[];

const TOKEN = "alex-token";

/** The database as production held it before keys: the Mac `alex`, shown as `Panda`, with a row in every table. */
async function legacyDatabase() {
  const hash = await sha256Hex(TOKEN);
  return migratedDatabase({ before: { migration: "0002_machine_keys.sql", sql: `
    INSERT INTO machines VALUES ('alex', 'Panda'), ('mini', 'Mac Mini');
    INSERT INTO device_tokens VALUES ('${hash}', 'alex', 0, NULL), ('h-panda', 'panda', 0, NULL), ('h-box', 'old box', 0, NULL);
    INSERT INTO folders (machine, path, enabled, detected_at) VALUES ('alex', '/Users/alex/.claude/skills', 1, 0);
    INSERT INTO skills (machine, folder, skill) VALUES ('alex', '/Users/alex/.claude/skills', 'pr-watch');
    INSERT INTO account_readings VALUES ('alex', '.claude', '{}', 0);
    INSERT INTO session_first_reports VALUES ('claude', 's1', 'alex', 0);
    INSERT INTO machine_refinements VALUES ('alex', '{}', 0);
    INSERT INTO files VALUES ('pr-watch/SKILL.md', 'h', 1, 0, 'alex', 0);
    INSERT INTO mcp_clients VALUES ('c1', 't1', 'Claude', 'read',
      '[{"id":"alex-pr-watch","machine":"alex","deviceHash":"${hash}"}]', 0);
  ` } });
}

// D1 runs SQLite with tighter limits than the SQLite these tests use (https://developers.cloudflare.com/d1/platform/limits/):
// a compound SELECT over five terms passed here and failed the production migration.
test("every migration statement stays within D1's limits", () => {
  const folder = new URL("../migrations/", import.meta.url);
  const statements = readdirSync(folder).filter((name) => name.endsWith(".sql"))
    .flatMap((file) => readFileSync(new URL(file, folder), "utf8").split(";").map((statement) => ({ file, statement })));
  const overLimit = statements.filter(({ statement }) =>
    1 + (statement.match(/\b(UNION|INTERSECT|EXCEPT)\b/gi)?.length ?? 0) > 5 || Buffer.byteLength(statement) > 100_000);
  expect(overLimit).toEqual([]);
});

test("migration 0002 gives each machine an ID from the name the dashboard showed, and keys every row", async () => {
  const db = await legacyDatabase();
  const machines = db.query("SELECT key, id FROM machines ORDER BY key").all() as { key: string; id: string }[];
  expect(machines.slice(0, 2)).toEqual([{ key: "legacy:alex", id: "panda" }, { key: "legacy:mini", id: "mac-mini" }]);
  // `old box` is not an ID, and `panda` is now alex's, so both get a numbered one.
  expect(machines.slice(2).map((m) => m.key)).toEqual(["legacy:old box", "legacy:panda"]);
  for (const machine of machines.slice(2)) expect(machine.id).toMatch(/^machine-\d+$/);
  expect(new Set(keyedRows(db).filter((row) => row.tab !== "device_tokens").map((row) => row.key))).toEqual(new Set(["legacy:alex"]));
  expect(db.query("SELECT client_id, workflow FROM mcp_client_workflows").all()).toEqual([{ client_id: "c1", workflow: "pr-watch" }]);
  expect(db.query("SELECT name FROM pragma_table_info('mcp_clients') WHERE name = 'bindings'").all()).toEqual([]);
});

test("a daemon with its old token moves every row to its real key, and keeps its ID", async () => {
  const db = await legacyDatabase();
  const env = envOf(db);
  const mac = machineKey();
  const register = (key: string, signature: string) =>
    registerMachineKey(post("/cli/machine-key", { key, signature }, { authorization: `Bearer ${TOKEN}` }), env);

  const forged = machineKey();
  expect((await register(mac.key, forged.sign(machineKeyMessage(TOKEN)))).status).toBe(400);
  expect(keyedRows(db).every((row) => row.key.startsWith("legacy:"))).toBe(true);

  const adopted = await register(mac.key, mac.sign(machineKeyMessage(TOKEN)));
  expect(await adopted.json()).toEqual({ id: "panda" });
  const rows = keyedRows(db).filter((row) => row.tab !== "device_tokens" || row.key === mac.key);
  expect(rows).toHaveLength(8);
  expect(rows.every((row) => row.key === mac.key)).toBe(true);

  expect(await (await register(mac.key, mac.sign(machineKeyMessage(TOKEN)))).json()).toEqual({ id: "panda" });
  expect((await register(forged.key, forged.sign(machineKeyMessage(TOKEN)))).status).toBe(403);
});

test("a key that already signed in cannot also take a legacy machine", async () => {
  const db = await legacyDatabase();
  const mac = machineKey();
  db.query("INSERT INTO machines (key, id, created_at) VALUES (?, 'studio', 0)").run(mac.key);
  const response = await registerMachineKey(
    post("/cli/machine-key", { key: mac.key, signature: mac.sign(machineKeyMessage(TOKEN)) }, { authorization: `Bearer ${TOKEN}` }), envOf(db));
  expect(response.status).toBe(409);
  expect(db.query("SELECT id FROM machines WHERE key = 'legacy:alex'").get()).toEqual({ id: "panda" });
});

test("only the key's own signature verifies", async () => {
  const mac = machineKey();
  const other = machineKey();
  expect(await verifyMachineSignature({ key: mac.key, message: "m", signature: mac.sign("m") })).toBe(true);
  expect(await verifyMachineSignature({ key: mac.key, message: "n", signature: mac.sign("m") })).toBe(false);
  expect(await verifyMachineSignature({ key: mac.key, message: "m", signature: other.sign("m") })).toBe(false);
  expect(await verifyMachineSignature({ key: "legacy:alex", message: "m", signature: mac.sign("m") })).toBe(false);
  expect(await verifyMachineSignature({ key: mac.key, message: "m", signature: "not a signature" })).toBe(false);
});

test("the database keeps every ID unique and valid", () => {
  const db = migratedDatabase();
  db.run("INSERT INTO machines (key, id, created_at) VALUES ('k1', 'panda', 0)");
  expect(() => db.run("INSERT INTO machines (key, id, created_at) VALUES ('k2', 'panda', 0)")).toThrow("UNIQUE");
  for (const id of ["Panda", "my mac", "mac.mini", "-mac", "mac-", "mac--mini", "", "a".repeat(64)]) {
    expect(() => db.query("INSERT INTO machines (key, id, created_at) VALUES ('k3', ?, 0)").run(id)).toThrow("CHECK");
  }
  db.run("INSERT INTO machines (key, id, created_at) VALUES ('k3', 'mac-mini-2', 0)");
});

test("a rename to a taken or invalid ID is refused, and a rename keeps every row the machine has", async () => {
  const db = migratedDatabase();
  const env = envOf(db);
  db.run("INSERT INTO machines (key, id, created_at) VALUES ('K-panda', 'panda', 0), ('K-mini', 'mini', 0)");
  db.run("INSERT INTO folders (machine_key, path, enabled, detected_at) VALUES ('K-panda', '/skills', 1, 0)");
  db.run("INSERT INTO device_tokens (token_hash, machine_key, created_at) VALUES ('h', 'K-panda', 0)");

  expect(await renameMachine(env, { key: "K-panda", id: "mini" })).toEqual({ refused: 'another machine is already called "mini"' });
  expect((await renameMachine(env, { key: "K-panda", id: "My Mac" })).refused).toStartWith('"My Mac" is not a machine ID');
  expect(await renameMachine(env, { key: "K-nobody", id: "studio" })).toEqual({ refused: "no such machine" });
  expect(await machineKeyOf(env, "panda")).toBe("K-panda");

  expect(await renameMachine(env, { key: "K-panda", id: "studio" })).toEqual({});
  expect(await machineKeyOf(env, "studio")).toBe("K-panda");
  expect(await machineKeyOf(env, "panda")).toBeUndefined();
  expect(db.query("SELECT machine_key FROM folders").all()).toEqual([{ machine_key: "K-panda" }]);
  expect(db.query("SELECT machine_key FROM device_tokens").all()).toEqual([{ machine_key: "K-panda" }]);
});

test("a request names its machine by key; a daemon without one is told to upgrade", async () => {
  const db = await legacyDatabase();
  const env = envOf(db);
  const mac = machineKey();
  const call = (headers: Record<string, string>) => authorizeMachine(new Request("https://skill-sync.test/skills", { headers }), env);
  const bearer = { authorization: `Bearer ${TOKEN}` };

  expect(await call({})).toEqual({ kind: "unauthorized" });
  expect(await call(bearer)).toMatchObject({ kind: "refused", status: 426 });
  expect(await call({ ...bearer, "x-skill-sync-machine": "alex" })).toMatchObject({ kind: "refused", status: 426 });
  expect(await call({ ...bearer, [MACHINE_KEY_HEADER]: mac.key })).toMatchObject({ kind: "refused", status: 409 });

  await registerMachineKey(post("/cli/machine-key", { key: mac.key, signature: mac.sign(machineKeyMessage(TOKEN)) }, bearer), env);
  expect(await call({ ...bearer, [MACHINE_KEY_HEADER]: mac.key })).toEqual({ kind: "machine", machineKey: mac.key });
  expect(await call({ ...bearer, [MACHINE_KEY_HEADER]: machineKey().key }))
    .toMatchObject({ kind: "anotherMachine", refusal: { tokenMachine: "panda" } });
  expect(await call({ authorization: "Bearer unknown", [MACHINE_KEY_HEADER]: mac.key })).toEqual({ kind: "unauthorized" });
});

test("signing in: an old daemon is told to upgrade, and the ID must be valid and free", async () => {
  const db = migratedDatabase();
  const env = envOf(db);
  const mac = machineKey();
  db.query("INSERT INTO machines (key, id, created_at) VALUES (?, 'panda', 0)").run(mac.key);
  const create = async (body: unknown) => {
    const response = await createSignInRequest(post("/cli/sign-in-requests", body), env);
    return { status: response.status, body: await response.json() as { url: string; claimSecret: string; error?: string } };
  };

  expect((await create({ machine: "alex" })).status).toBe(426);
  expect((await create({ key: "legacy:alex", id: "alex" })).status).toBe(400);
  expect((await create({ key: machineKey().key, id: "Alex's Mac" })).status).toBe(400);
  const taken = await create({ key: machineKey().key, id: "panda" });
  expect(taken.status).toBe(409);
  expect(taken.body.error).toContain("--id");

  // A machine the service knows keeps its ID, whatever it asks for.
  const known = await create({ key: mac.key, id: "studio" });
  expect(await openSignInRequest(env, new URL(known.body.url).searchParams.get("request")!)).toEqual({ machineId: "panda" });
});

test("a claim needs the key's signature, and hands the token out once", async () => {
  const db = migratedDatabase();
  const env = envOf(db);
  const mac = machineKey();
  const opened = await (await createSignInRequest(post("/cli/sign-in-requests", { key: mac.key, id: "panda" }), env)).json() as
    { url: string; claimSecret: string };
  const claim = async (body: unknown) => (await claimSignInRequest(post("/cli/sign-in-requests/claim", body), env)).json();
  const signed = { claimSecret: opened.claimSecret, signature: mac.sign(signInClaimMessage(opened.claimSecret)) };

  expect((await claimSignInRequest(post("/cli/sign-in-requests/claim", { claimSecret: opened.claimSecret }), env)).status).toBe(426);
  expect(await claim(signed)).toEqual({ state: "pending" });
  expect(await approveSignInRequest(env, new URL(opened.url).searchParams.get("request")!)).toBe("panda");
  expect(await claim({ ...signed, signature: machineKey().sign(signInClaimMessage(opened.claimSecret)) })).toMatchObject({ state: "refused" });

  const approved = await claim(signed) as { state: string; token: string; id: string };
  expect(approved).toMatchObject({ state: "approved", id: "panda" });
  expect(db.query("SELECT machine_key FROM device_tokens WHERE token_hash = ?").get(await sha256Hex(approved.token))).toEqual({ machine_key: mac.key });
  expect(await claim(signed)).toEqual({ state: "expired" });
});

test("two new machines waiting for the same ID: the second claim is refused, not merged", async () => {
  const db = migratedDatabase();
  const env = envOf(db);
  const claimFor = async () => {
    const mac = machineKey();
    const opened = await (await createSignInRequest(post("/cli/sign-in-requests", { key: mac.key, id: "newbie" }), env)).json() as
      { url: string; claimSecret: string };
    await approveSignInRequest(env, new URL(opened.url).searchParams.get("request")!);
    return () => claimSignInRequest(post("/cli/sign-in-requests/claim",
      { claimSecret: opened.claimSecret, signature: mac.sign(signInClaimMessage(opened.claimSecret)) }), env);
  };
  const first = await claimFor();
  const second = await claimFor();
  expect(await (await first()).json()).toMatchObject({ state: "approved", id: "newbie" });
  expect(await (await second()).json()).toMatchObject({ state: "refused" });
  expect(db.query("SELECT count(*) AS n FROM device_tokens").get()).toEqual({ n: 1 });
});
