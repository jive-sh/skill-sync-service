import { expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { generateKeyPairSync, sign } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import {
  jiveSignedMessage, MACHINE_ID_RULE, MACHINE_KEY_HEADER, MACHINE_MISMATCH_STATUS, MACHINE_NEEDS_ID_ERROR, machineSessionMessage,
  SESSION_ENDED_ERROR, signInClaimMessage,
} from "@jive-sh/skill-sync";
import {
  authorizeMachine, createSessionChallenge, machineIdOf, machineKeyOf, renameMachine, revokeDeviceToken, startMachineSession,
  verifyMachineSignature, verifyRetiredKeySignature,
} from "../src/machines";
import { approveSignInRequest, claimSignInRequest, createSignInRequest, openSignInRequest } from "../src/sign-in-requests";
import { sha256Hex } from "../src/util";
import { d1, migratedDatabase } from "./d1";

/**
 * A computer's Jive machine key as jive-daemon holds one: the raw P-256 public point in base64url, and a signer that
 * signs as jive-daemon's `SignAsMachine` does, over `jiveSignedMessage(message)`, as r‖s.
 */
function jiveMachine() {
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const key = (publicKey.export({ format: "der", type: "spki" }) as Buffer).subarray(-65).toString("base64url");
  return {
    key,
    sign: (message: string) => sign("sha256", Buffer.from(jiveSignedMessage(message)), { key: privateKey, dsaEncoding: "ieee-p1363" }).toString("base64url"),
  };
}

/** The Ed25519 key skill-sync 0.32 and 0.33 made, which signs the bare message. */
function retiredKey() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const key = publicKey.export({ format: "jwk" }).x!;
  return { key, sign: (message: string) => sign(null, Buffer.from(message), privateKey).toString("base64url") };
}

const envOf = (db: Database) => ({ DB: d1(db) }) as never;
const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
  new Request(`https://skill-sync.test${path}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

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

/** The machine migration 0005 adds, which changes made straight to the skills bucket are recorded under. */
const SKILLS_BUCKET_KEY = "bucket:jive-skills";

const TOKEN = "alex-token";
const BOX_TOKEN = "box-token";

/**
 * The database as production held it before keys: the Mac `alex`, shown as `Panda`, with a row in every table, and
 * `old box`, whose name is no ID, so migration 0002 numbered it and migration 0003 took the number away.
 */
async function legacyDatabase() {
  const hash = await sha256Hex(TOKEN);
  return migratedDatabase({ before: { migration: "0002_machine_keys.sql", sql: `
    INSERT INTO machines VALUES ('alex', 'Panda'), ('mini', 'Mac Mini');
    INSERT INTO device_tokens VALUES ('${hash}', 'alex', 0, NULL), ('h-panda', 'panda', 0, NULL),
      ('${await sha256Hex(BOX_TOKEN)}', 'old box', 0, NULL);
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

/** A session as the daemon starts one: a challenge for its device token, signed by its Jive key (and its retired key, if any). */
async function startSession(env: never, input: {
  readonly token: string; readonly machine: ReturnType<typeof jiveMachine>; readonly retired?: ReturnType<typeof retiredKey>;
}) {
  const challenge = await (await createSessionChallenge(post("/cli/session-challenges", {}, bearer(input.token)), env)).json() as { challenge: string };
  const message = machineSessionMessage(challenge.challenge);
  const response = await startMachineSession(post("/cli/sessions", {
    challenge: challenge.challenge, signature: input.machine.sign(message),
    ...(input.retired === undefined ? {} : { retiredKey: { key: input.retired.key, signature: input.retired.sign(message) } }),
  }, { ...bearer(input.token), [MACHINE_KEY_HEADER]: input.machine.key }), env);
  return { status: response.status, body: await response.json() as { id?: string; sessionToken?: string; error?: string } };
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

test("migration 0002 gives each machine an ID from the name the dashboard showed, and 0003 takes away the made-up ones", async () => {
  const db = await legacyDatabase();
  const machines = db.query(`SELECT key, id, needs_id FROM machines WHERE key <> '${SKILLS_BUCKET_KEY}' ORDER BY key`).all() as { key: string; id: string; needs_id: number }[];
  expect(machines.slice(0, 2)).toEqual([{ key: "legacy:alex", id: "panda", needs_id: 0 }, { key: "legacy:mini", id: "mac-mini", needs_id: 0 }]);
  // `old box` is not an ID, and `panda` is now alex's, so both got a numbered one, which nothing shows.
  expect(machines.slice(2).map((m) => ({ key: m.key, needs_id: m.needs_id })))
    .toEqual([{ key: "legacy:old box", needs_id: 1 }, { key: "legacy:panda", needs_id: 1 }]);
  for (const machine of machines.slice(2)) expect(machine.id).toMatch(/^machine-\d+$/);
  expect(await machineIdOf(envOf(db), "legacy:old box")).toBeUndefined();
  expect(new Set(keyedRows(db).filter((row) => row.tab !== "device_tokens").map((row) => row.key))).toEqual(new Set(["legacy:alex"]));
  expect(db.query("SELECT client_id, workflow FROM mcp_client_workflows").all()).toEqual([{ client_id: "c1", workflow: "pr-watch" }]);
  expect(db.query("SELECT name FROM pragma_table_info('mcp_clients') WHERE name = 'bindings'").all()).toEqual([]);
});

test("a daemon with a token from before machine keys moves every row to its Jive key, and keeps its ID", async () => {
  const db = await legacyDatabase();
  const env = envOf(db);
  const mac = jiveMachine();
  const first = await startSession(env, { token: TOKEN, machine: mac });
  expect(first).toMatchObject({ status: 200, body: { id: "panda" } });
  const rows = keyedRows(db).filter((row) => row.tab !== "device_tokens" || row.key === mac.key);
  expect(rows).toHaveLength(8);
  expect(rows.every((row) => row.key === mac.key)).toBe(true);
  expect(db.query("SELECT count(*) AS n FROM machines WHERE key = 'legacy:alex'").get()).toEqual({ n: 0 });

  // A second session ends the first; a request on the first is told so, and the daemon starts another.
  const second = await startSession(env, { token: TOKEN, machine: mac });
  expect(second).toMatchObject({ status: 200, body: { id: "panda" } });
  const call = (session: string) => authorizeMachine(new Request("https://skill-sync.test/skills",
    { headers: { ...bearer(session), [MACHINE_KEY_HEADER]: mac.key } }), env);
  expect(await call(first.body.sessionToken!)).toEqual({ kind: "refused", status: 401, error: SESSION_ENDED_ERROR });
  expect(await call(second.body.sessionToken!)).toEqual({ kind: "machine", machineKey: mac.key, deviceHash: await sha256Hex(TOKEN) });
});

test("a daemon of skill-sync 0.32 or 0.33 moves from its Ed25519 key only with that key's signature too", async () => {
  const db = migratedDatabase();
  const env = envOf(db);
  const retired = retiredKey();
  const mac = jiveMachine();
  db.query("INSERT INTO machines (key, id, created_at) VALUES (?, 'panda', 1)").run(retired.key);
  db.query("INSERT INTO device_tokens (token_hash, machine_key, created_at) VALUES (?, ?, 1)").run(await sha256Hex(TOKEN), retired.key);
  db.query("INSERT INTO folders (machine_key, path, enabled, detected_at) VALUES (?, '/skills', 1, 0)").run(retired.key);

  expect((await startSession(env, { token: TOKEN, machine: mac })).status).toBe(MACHINE_MISMATCH_STATUS);
  const forger = retiredKey();
  const forged = await startSession(env, { token: TOKEN, machine: mac, retired: { key: retired.key, sign: forger.sign } });
  expect(forged.status).toBe(MACHINE_MISMATCH_STATUS);
  expect(db.query("SELECT machine_key FROM folders").all()).toEqual([{ machine_key: retired.key }]);

  expect(await startSession(env, { token: TOKEN, machine: mac, retired })).toMatchObject({ status: 200, body: { id: "panda" } });
  expect(db.query("SELECT machine_key FROM folders").all()).toEqual([{ machine_key: mac.key }]);
  expect(db.query("SELECT machine_key FROM device_tokens").all()).toEqual([{ machine_key: mac.key }]);
  // Once moved, the retired key is no longer asked for.
  expect(await startSession(env, { token: TOKEN, machine: mac, retired })).toMatchObject({ status: 200, body: { id: "panda" } });
  expect(await startSession(env, { token: TOKEN, machine: mac })).toMatchObject({ status: 200, body: { id: "panda" } });
});

test("a Jive key another machine already holds cannot also take a machine's rows", async () => {
  const db = await legacyDatabase();
  const mac = jiveMachine();
  db.query("INSERT INTO machines (key, id, created_at) VALUES (?, 'studio', 1)").run(mac.key);
  const response = await startSession(envOf(db), { token: TOKEN, machine: mac });
  expect(response.status).toBe(409);
  expect(response.body.error).toContain('"studio"');
  expect(db.query("SELECT id FROM machines WHERE key = 'legacy:alex'").get()).toEqual({ id: "panda" });
});

test("a computer with no ID moves to its Jive key, starts no session, and signs in again with --id", async () => {
  const db = await legacyDatabase();
  const env = envOf(db);
  const box = jiveMachine();
  expect(await startSession(env, { token: BOX_TOKEN, machine: box })).toEqual({ status: 409, body: { error: MACHINE_NEEDS_ID_ERROR } });
  expect(db.query("SELECT needs_id FROM machines WHERE key = ?").get(box.key)).toEqual({ needs_id: 1 });

  const create = (body: unknown) => createSignInRequest(post("/cli/sign-in-requests", body), env);
  const missing = await create({ key: box.key });
  expect(missing.status).toBe(400);
  expect(await missing.json()).toEqual({ error: MACHINE_NEEDS_ID_ERROR });
  const opened = await (await create({ key: box.key, id: "box" })).json() as { url: string; claimSecret: string };
  expect(await approveSignInRequest(env, new URL(opened.url).searchParams.get("request")!)).toBe("box");
  const claimed = await (await claimSignInRequest(post("/cli/sign-in-requests/claim",
    { claimSecret: opened.claimSecret, signature: box.sign(signInClaimMessage(opened.claimSecret)) }), env)).json() as { state: string; token: string; id: string };
  expect(claimed).toMatchObject({ state: "approved", id: "box" });
  expect(await machineKeyOf(env, "box")).toBe(box.key);
  expect(await startSession(env, { token: claimed.token, machine: box })).toMatchObject({ status: 200, body: { id: "box" } });
});

test("a session needs an unused challenge of this device token, signed by the key the request names", async () => {
  const db = await legacyDatabase();
  const env = envOf(db);
  const mac = jiveMachine();
  const challengeFor = async (token: string) =>
    (await (await createSessionChallenge(post("/cli/session-challenges", {}, bearer(token)), env)).json() as { challenge: string }).challenge;
  const start = (input: { token: string; key: string; challenge: string; signature: string }) => startMachineSession(post("/cli/sessions",
    { challenge: input.challenge, signature: input.signature }, { ...bearer(input.token), [MACHINE_KEY_HEADER]: input.key }), env);
  const signed = (challenge: string) => mac.sign(machineSessionMessage(challenge));

  expect((await createSessionChallenge(post("/cli/session-challenges", {}), env)).status).toBe(401);
  expect((await createSessionChallenge(post("/cli/session-challenges", {}, bearer("unknown")), env)).status).toBe(401);

  const first = await challengeFor(TOKEN);
  expect((await start({ token: TOKEN, key: retiredKey().key, challenge: first, signature: signed(first) })).status).toBe(426);
  // A wrong signature spends the challenge.
  expect((await start({ token: TOKEN, key: mac.key, challenge: first, signature: jiveMachine().sign(machineSessionMessage(first)) })).status).toBe(400);
  expect((await start({ token: TOKEN, key: mac.key, challenge: first, signature: signed(first) })).status).toBe(400);

  // Another device token's challenge is not this one's.
  const second = await challengeFor(TOKEN);
  expect((await start({ token: BOX_TOKEN, key: mac.key, challenge: second, signature: signed(second) })).status).toBe(400);
  expect((await start({ token: TOKEN, key: mac.key, challenge: second, signature: signed(second) })).status).toBe(200);
  expect((await start({ token: TOKEN, key: mac.key, challenge: second, signature: signed(second) })).status).toBe(400);

  const stale = await challengeFor(TOKEN);
  db.query("UPDATE session_challenges SET expires_at = 0").run();
  expect((await start({ token: TOKEN, key: mac.key, challenge: stale, signature: signed(stale) })).status).toBe(400);
});

test("a request names its machine by its Jive key; a daemon without one is told to upgrade", async () => {
  const db = await legacyDatabase();
  const env = envOf(db);
  const mac = jiveMachine();
  const call = (headers: Record<string, string>) => authorizeMachine(new Request("https://skill-sync.test/skills", { headers }), env);
  const session = (await startSession(env, { token: TOKEN, machine: mac })).body.sessionToken!;

  expect(await call({})).toEqual({ kind: "unauthorized" });
  expect(await call(bearer(session))).toMatchObject({ kind: "refused", status: 426 });
  expect(await call({ ...bearer(session), "x-skill-sync-machine": "alex" })).toMatchObject({ kind: "refused", status: 426 });
  expect(await call({ ...bearer(session), [MACHINE_KEY_HEADER]: retiredKey().key })).toMatchObject({ kind: "refused", status: 426 });
  // The device token only starts sessions.
  expect(await call({ ...bearer(TOKEN), [MACHINE_KEY_HEADER]: mac.key })).toEqual({ kind: "unauthorized" });
  expect(await call({ ...bearer(session), [MACHINE_KEY_HEADER]: jiveMachine().key }))
    .toMatchObject({ kind: "anotherMachine", refusal: { tokenMachine: "panda" } });
  expect(await call({ ...bearer(session), [MACHINE_KEY_HEADER]: mac.key })).toEqual({ kind: "machine", machineKey: mac.key, deviceHash: await sha256Hex(TOKEN) });
});

test("revoking a device token ends its sessions", async () => {
  const db = await legacyDatabase();
  const env = envOf(db);
  const mac = jiveMachine();
  const session = (await startSession(env, { token: TOKEN, machine: mac })).body.sessionToken!;
  const revoke = (token: string) => revokeDeviceToken(new Request("https://skill-sync.test/cli/token", { method: "DELETE", headers: bearer(token) }), env);
  expect(await revoke("unknown")).toBe(false);
  expect(await revoke(TOKEN)).toBe(true);
  expect(await authorizeMachine(new Request("https://skill-sync.test/skills", { headers: { ...bearer(session), [MACHINE_KEY_HEADER]: mac.key } }), env))
    .toEqual({ kind: "unauthorized" });
  expect(db.query("SELECT count(*) AS n FROM machine_sessions").get()).toEqual({ n: 0 });
});

test("only the Jive key's own signature, made as jive-daemon makes it, verifies", async () => {
  const mac = jiveMachine();
  const other = jiveMachine();
  expect(await verifyMachineSignature({ key: mac.key, message: "m", signature: mac.sign("m") })).toBe(true);
  expect(await verifyMachineSignature({ key: mac.key, message: "n", signature: mac.sign("m") })).toBe(false);
  expect(await verifyMachineSignature({ key: mac.key, message: "m", signature: other.sign("m") })).toBe(false);
  expect(await verifyMachineSignature({ key: "legacy:alex", message: "m", signature: mac.sign("m") })).toBe(false);
  expect(await verifyMachineSignature({ key: mac.key, message: "m", signature: "not a signature" })).toBe(false);
  // The signature covers jive-daemon's prefix, so the prefixed message signed again is a different message.
  expect(await verifyMachineSignature({ key: mac.key, message: jiveSignedMessage("m"), signature: mac.sign("m") })).toBe(false);
  const retired = retiredKey();
  expect(await verifyRetiredKeySignature({ key: retired.key, message: "m", signature: retired.sign("m") })).toBe(true);
  expect(await verifyRetiredKeySignature({ key: retired.key, message: "m", signature: retiredKey().sign("m") })).toBe(false);
});

test("migration 0005 adds the skills bucket's machine, which no daemon can claim or start a session as", async () => {
  const db = migratedDatabase();
  expect(db.query(`SELECT id, needs_id FROM machines WHERE key = '${SKILLS_BUCKET_KEY}'`).all()).toEqual([{ id: "skill-refinement", needs_id: 0 }]);
  expect(db.query(`SELECT count(*) AS n FROM device_tokens WHERE machine_key = '${SKILLS_BUCKET_KEY}'`).get()).toEqual({ n: 0 });
  const refused = await createSignInRequest(post("/cli/sign-in-requests", { key: SKILLS_BUCKET_KEY }), envOf(db));
  expect({ status: refused.status, body: await refused.json() }).toEqual({ status: 400, body: { error: "key must be this computer's Jive machine key, from jive-daemon" } });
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

test("a rename to a taken or invalid ID is refused, a rename keeps every row, and it gives a computer with no ID its ID", async () => {
  const db = migratedDatabase();
  const env = envOf(db);
  db.run("INSERT INTO machines (key, id, created_at) VALUES ('K-panda', 'panda', 0), ('K-mini', 'mini', 0)");
  db.run("INSERT INTO machines (key, id, created_at, needs_id) VALUES ('K-box', 'machine-1', 0, 1)");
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

  expect(await machineKeyOf(env, "machine-1")).toBeUndefined();
  expect(await renameMachine(env, { key: "K-box", id: "box" })).toEqual({});
  expect(await machineIdOf(env, "K-box")).toBe("box");
});

test("signing in: an old daemon is told to upgrade, and a new computer must give a valid, free ID", async () => {
  const db = migratedDatabase();
  const env = envOf(db);
  const mac = jiveMachine();
  db.query("INSERT INTO machines (key, id, created_at) VALUES (?, 'panda', 0)").run(mac.key);
  const create = async (body: unknown) => {
    const response = await createSignInRequest(post("/cli/sign-in-requests", body), env);
    return { status: response.status, body: await response.json() as { url: string; claimSecret: string; error?: string } };
  };

  expect((await create({ machine: "alex" })).status).toBe(426);
  expect((await create({ key: retiredKey().key, id: "alex" })).status).toBe(426);
  expect((await create({ key: "legacy:alex", id: "alex" })).status).toBe(400);
  expect(await create({ key: jiveMachine().key })).toMatchObject({ status: 400, body: { error: MACHINE_NEEDS_ID_ERROR } });
  const invalid = await create({ key: jiveMachine().key, id: "Alex's Mac" });
  expect(invalid.status).toBe(400);
  expect(invalid.body.error).toContain(MACHINE_ID_RULE);
  const taken = await create({ key: jiveMachine().key, id: "panda" });
  expect(taken.status).toBe(409);
  expect(taken.body.error).toContain("--id");

  // A computer the service knows keeps its ID: asking for one, even its own, is refused, and it asks for none.
  for (const id of ["studio", "panda"]) {
    const asked = await create({ key: mac.key, id });
    expect(asked.status).toBe(409);
    expect(asked.body.error).toBe('this computer already has the ID "panda": sign in without --id, and rename it on the dashboard');
  }
  const bare = await create({ key: mac.key });
  expect(await openSignInRequest(env, new URL(bare.body.url).searchParams.get("request")!)).toEqual({ machineId: "panda" });
});

test("a claim needs the key's signature, and hands the token out once", async () => {
  const db = migratedDatabase();
  const env = envOf(db);
  const mac = jiveMachine();
  const opened = await (await createSignInRequest(post("/cli/sign-in-requests", { key: mac.key, id: "panda" }), env)).json() as
    { url: string; claimSecret: string };
  const claim = async (body: unknown) => (await claimSignInRequest(post("/cli/sign-in-requests/claim", body), env)).json();
  const signed = { claimSecret: opened.claimSecret, signature: mac.sign(signInClaimMessage(opened.claimSecret)) };

  expect((await claimSignInRequest(post("/cli/sign-in-requests/claim", { claimSecret: opened.claimSecret }), env)).status).toBe(426);
  expect(await claim(signed)).toEqual({ state: "pending" });
  expect(await approveSignInRequest(env, new URL(opened.url).searchParams.get("request")!)).toBe("panda");
  expect(await claim({ ...signed, signature: jiveMachine().sign(signInClaimMessage(opened.claimSecret)) })).toMatchObject({ state: "refused" });

  const approved = await claim(signed) as { state: string; token: string; id: string };
  expect(approved).toMatchObject({ state: "approved", id: "panda" });
  expect(db.query("SELECT machine_key FROM device_tokens WHERE token_hash = ?").get(await sha256Hex(approved.token))).toEqual({ machine_key: mac.key });
  expect(await claim(signed)).toEqual({ state: "expired" });
});

test("a known computer signs in again under its own ID", async () => {
  const db = migratedDatabase();
  const env = envOf(db);
  const mac = jiveMachine();
  db.query("INSERT INTO machines (key, id, created_at) VALUES (?, 'panda', 1)").run(mac.key);
  const opened = await (await createSignInRequest(post("/cli/sign-in-requests", { key: mac.key }), env)).json() as { url: string; claimSecret: string };
  await approveSignInRequest(env, new URL(opened.url).searchParams.get("request")!);
  const claimed = await (await claimSignInRequest(post("/cli/sign-in-requests/claim",
    { claimSecret: opened.claimSecret, signature: mac.sign(signInClaimMessage(opened.claimSecret)) }), env)).json();
  expect(claimed).toMatchObject({ state: "approved", id: "panda" });
  expect(db.query(`SELECT key, id, needs_id FROM machines WHERE key <> '${SKILLS_BUCKET_KEY}'`).all()).toEqual([{ key: mac.key, id: "panda", needs_id: 0 }]);
});

test("two new computers waiting for the same ID: the second claim is refused, not merged", async () => {
  const db = migratedDatabase();
  const env = envOf(db);
  const claimFor = async () => {
    const mac = jiveMachine();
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
