/**
 * Changes to the skills bucket reaching the file list daemons pull, and the routes daemons already use, on local Wrangler
 * with its own state on port 8796. Local Wrangler sends no R2 notifications, so each test writes the local bucket through
 * Wrangler's local explorer and hands the notification R2 would send to the Queue consumer's code
 * (`POST /dev/bucket-changes`).
 *
 *   bun test ./test/bucket-changes.test.ts
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";

const service = join(import.meta.dir, "..");
const state = join(service, ".e2e/bucket-changes-state");
const home = join(service, ".test-home");
const port = 8796;
const endpoint = `http://localhost:${port}`;
const machineKey = "B" + "d".repeat(86);
const headers = { authorization: "Bearer devtok", "x-skill-sync-machine-key": machineKey, "content-type": "application/json" };
const objects = `${endpoint}/cdn-cgi/local/explorer/api/r2/buckets/jive-skills/objects`;

let wrangler: ReturnType<typeof Bun.spawn> | undefined;
let log = "";

beforeAll(async () => {
  rmSync(state, { recursive: true, force: true });
  mkdirSync(home, { recursive: true });
  const migrated = await Bun.spawn(["bunx", "wrangler", "d1", "migrations", "apply", "jive-skill-sync-db", "--local", "--persist-to", state],
    { cwd: service, env: { ...process.env, HOME: home }, stdout: "ignore", stderr: "inherit" }).exited;
  if (migrated !== 0) throw new Error(`the local migrations failed with exit code ${migrated}`);
  const spawned = Bun.spawn(["bunx", "wrangler", "dev", "--port", String(port), "--local", "--persist-to", state, "--var", "DEV_TOKEN:devtok"],
    { cwd: service, env: { ...process.env, HOME: home }, stdout: "pipe", stderr: "pipe" });
  wrangler = spawned;
  for (const stream of [spawned.stdout, spawned.stderr]) {
    void (async () => {
      for await (const chunk of stream as ReadableStream<Uint8Array>) log += new TextDecoder().decode(chunk);
    })();
  }
  const deadline = Date.now() + 60_000;
  while (!log.includes("Ready on")) {
    if (Date.now() > deadline) throw new Error(`wrangler did not start:\n${log}`);
    await Bun.sleep(200);
  }
}, 120_000);

afterAll(async () => {
  wrangler?.kill();
  await wrangler?.exited;
});

const hashOf = (text: string) => new Bun.CryptoHasher("sha256").update(text).digest("hex");
/** A skill name no other test uses. */
const newSkill = () => `t-${crypto.randomUUID()}`;

type FileChange = { readonly path: string; readonly hash: string | null; readonly editedAt: number; readonly updatedBy: string };

async function filesSince(since: number): Promise<{ readonly cursor: number; readonly files: ReadonlyArray<FileChange> }> {
  const response = await fetch(`${endpoint}/files?since=${since}`, { headers });
  expect(response.status).toBe(200);
  return await response.json() as { cursor: number; files: FileChange[] };
}

const cursorNow = async () => (await filesSince(0)).cursor;

/** Writes `text` at `key` in the local bucket, as the skill refinement workflow will through the object store. */
async function putObject(key: string, text: string): Promise<void> {
  const response = await fetch(`${objects}/${encodeURIComponent(key)}`, { method: "PUT", headers: { "content-type": "application/octet-stream" }, body: text });
  expect(response.status).toBe(200);
}

async function deleteObject(key: string): Promise<void> {
  const response = await fetch(`${objects}/${encodeURIComponent(key)}`, { method: "DELETE" });
  expect(response.status).toBe(200);
}

/** The notification R2 sends for `action` on `key` (https://developers.cloudflare.com/r2/buckets/event-notifications/#message-format). */
const notification = (key: string, action: "PutObject" | "DeleteObject") =>
  ({ account: "local", action, bucket: "jive-skills", object: { key }, eventTime: new Date().toISOString() });

async function deliver(...notifications: ReadonlyArray<object>): Promise<void> {
  const response = await fetch(`${endpoint}/dev/bucket-changes?token=devtok`, { method: "POST", body: JSON.stringify(notifications) });
  expect(await response.json()).toEqual({ ok: true });
}

/** A daemon's connection to the hub, with every message the hub has sent it. */
async function daemon(): Promise<{ readonly socket: WebSocket; readonly received: unknown[] }> {
  const socket = new WebSocket(`${endpoint.replace("http", "ws")}/daemon`, { headers } as never);
  const received: unknown[] = [];
  socket.onmessage = (event) => received.push(JSON.parse(event.data as string));
  await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = reject; });
  return { socket, received };
}

async function until(condition: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(50);
  }
}

const changedCount = (received: ReadonlyArray<unknown>) =>
  received.filter((message) => (message as { type?: unknown }).type === "changed").length;

// Runs first, while the bucket is empty, as it stays until the next ticket copies today's files into it.
test("with the bucket empty, the routes daemons use answer as before", async () => {
  const listing = await fetch(objects);
  expect(listing.status).toBe(200);
  expect(await listing.json()).toMatchObject({ success: true, result: [] });
  const skill = newSkill();
  const added = await fetch(`${endpoint}/skills/${skill}`, { method: "PUT", headers });
  expect({ status: added.status, body: await added.json() }).toEqual({ status: 200, body: { added: true } });
  const again = await fetch(`${endpoint}/skills/${skill}`, { method: "PUT", headers });
  expect(await again.json()).toEqual({ added: false });
  const invalid = await fetch(`${endpoint}/skills/Not%20A%20Name`, { method: "PUT", headers });
  expect(invalid.status).toBe(400);
  expect(await (await fetch(`${endpoint}/skills`, { headers })).json()).toEqual({ skills: [
    { name: skill, files: 0, words: null, editedAt: null, editedBy: null },
  ] });
  const missing = await fetch(`${endpoint}/content/${hashOf("never stored")}`, { headers });
  expect({ status: missing.status, body: await missing.json() }).toEqual({ status: 404, body: { error: "no such content" } });
  expect(await filesSince(0)).toEqual({ cursor: 0, files: [] });
  const unauthorized = await fetch(`${endpoint}/files?since=0`);
  expect(unauthorized.status).toBe(401);
  const folders = await fetch(`${endpoint}/folders`, { method: "POST", headers, body: JSON.stringify({ folders: [{ path: "/skills", skills: [] }] }) });
  expect(await folders.json()).toEqual({ folders: [] });
});

test("a bucket write reaches GET /files?since= with its hash, its content and a changed message; a delete reaches it as a deletion", async () => {
  const key = `${newSkill()}/notes.md`;
  const { socket, received } = await daemon();
  try {
    const before = await cursorNow();
    await putObject(key, "written by skill refinement");
    await deliver(notification(key, "PutObject"));
    const written = await filesSince(before);
    expect(written.files).toEqual([expect.objectContaining({ path: key, hash: hashOf("written by skill refinement"), updatedBy: "skill-refinement" })]);
    const content = await fetch(`${endpoint}/content/${hashOf("written by skill refinement")}`, { headers });
    expect(await content.text()).toBe("written by skill refinement");
    await until(() => changedCount(received) === 1, "the hub to send changed after the write");

    await deleteObject(key);
    await deliver(notification(key, "DeleteObject"));
    const deleted = await filesSince(written.cursor);
    expect(deleted.files).toEqual([expect.objectContaining({ path: key, hash: null, updatedBy: "skill-refinement" })]);
    await until(() => changedCount(received) === 2, "the hub to send changed after the delete");
  } finally {
    socket.close();
  }
});

test("the same notification delivered twice writes one row", async () => {
  const key = `${newSkill()}/notes.md`;
  const before = await cursorNow();
  await putObject(key, "once");
  await deliver(notification(key, "PutObject"));
  await deliver(notification(key, "PutObject"));
  const after = await filesSince(before);
  expect(after.files.map((file) => file.path)).toEqual([key]);
  expect(after.cursor).toBe(before + 1);
});

test("a notification handled after its object changed again records the newest state once", async () => {
  const key = `${newSkill()}/notes.md`;
  const before = await cursorNow();
  await putObject(key, "first");
  await putObject(key, "second");
  await deliver(notification(key, "PutObject"), notification(key, "PutObject"));
  const after = await filesSince(before);
  expect(after.files).toEqual([expect.objectContaining({ path: key, hash: hashOf("second") })]);
  expect(after.cursor).toBe(before + 1);
});

test("a new top-level folder with a SKILL.md goes on the synced list", async () => {
  const skill = newSkill();
  const listed = async () => (await (await fetch(`${endpoint}/skills`, { headers })).json() as { skills: { name: string; files: number }[] }).skills;
  expect((await listed()).map((entry) => entry.name)).not.toContain(skill);
  await putObject(`${skill}/SKILL.md`, "# A new skill");
  await deliver(notification(`${skill}/SKILL.md`, "PutObject"));
  expect(await listed()).toContainEqual(expect.objectContaining({ name: skill, files: 1 }));
});

/** A daemon's push, as `@jive-sh/skill-sync` sends it (`PutFileRequest`). */
const push = (body: { path: string; text: string | null; editedAt: number; ifHash?: string | null }) => fetch(`${endpoint}/files`, {
  method: "PUT", headers, body: JSON.stringify({
    path: body.path, editedAt: body.editedAt, hash: body.text === null ? null : hashOf(body.text),
    content: body.text === null ? null : Buffer.from(body.text).toString("base64"), ...(body.ifHash === undefined ? {} : { ifHash: body.ifHash }),
  }),
});

test("a daemon's push answers as before: written, unchanged, refused for an older edit, deleted, and conditional", async () => {
  const path = `${newSkill()}/SKILL.md`;
  const { socket, received } = await daemon();
  try {
    const before = await cursorNow();
    const answer = async (response: Response) => ({ status: response.status, body: await response.json() });
    expect(await answer(await push({ path, text: "pushed", editedAt: 100 }))).toEqual({ status: 200, body: { ok: true } });
    expect(await answer(await push({ path, text: "pushed", editedAt: 200 }))).toEqual({ status: 200, body: { ok: true, unchanged: true } });
    expect(await answer(await push({ path, text: "older", editedAt: 50 })))
      .toEqual({ status: 409, body: { error: "a later edit is held", currentHash: hashOf("pushed"), currentEditedAt: 100 } });
    expect(await answer(await push({ path, text: "stale", editedAt: 300, ifHash: hashOf("other") })))
      .toEqual({ status: 409, body: { error: "the file does not hold the version named", currentHash: hashOf("pushed"), currentEditedAt: 100 } });
    expect(await answer(await push({ path, text: null, editedAt: 400 }))).toEqual({ status: 200, body: { ok: true } });
    const pushed = await filesSince(before);
    expect(pushed.files).toEqual([{ path, hash: null, editedAt: 400, updatedBy: `dev-${hashOf(machineKey).slice(0, 12)}` }]);
    expect(pushed.cursor).toBe(before + 2);
    // One for the write and one for the deletion; the unchanged and refused pushes tell no daemon.
    await until(() => changedCount(received) === 2, "two changed messages");
    await Bun.sleep(300);
    expect(changedCount(received)).toBe(2);
  } finally {
    socket.close();
  }
});
