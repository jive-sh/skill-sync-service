/**
 * The hub's snapshot cache: which tables it reads from D1, taken from its `snapshot tables read from D1` log line.
 * Starts its own local Wrangler on port 8797 with a fresh state directory, and restarts it partway, which clears the
 * hub's memory as hibernation does in production.
 *
 *   bun test ./test/snapshot-cache.ts
 */
import { afterAll, expect, test } from "bun:test";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";

const service = join(import.meta.dir, "..");
const state = join(service, ".e2e/snapshot-cache-state");
const home = join(service, ".test-home");
const port = 8797;
const endpoint = `http://localhost:${port}`;
const headers = { authorization: "Bearer devtok", "x-skill-sync-machine-key": "c".repeat(43), "content-type": "application/json" };

rmSync(state, { recursive: true, force: true });
mkdirSync(home, { recursive: true });
await Bun.spawn(["bunx", "wrangler", "d1", "migrations", "apply", "jive-skill-sync-db", "--local", "--persist-to", state],
  { cwd: service, env: { ...process.env, HOME: home }, stdout: "ignore", stderr: "ignore" }).exited;

/** Everything the running Wrangler has logged, appended as it arrives. */
let log = "";
let wrangler: ReturnType<typeof Bun.spawn> | undefined;

async function start(): Promise<void> {
  log = "";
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
}

async function stop(): Promise<void> {
  wrangler?.kill();
  await wrangler?.exited;
  wrangler = undefined;
}

afterAll(stop);

/** The tables named in each `snapshot tables read from D1` line logged after `from`. */
function tablesReadSince(from: number): string[][] {
  return [...log.slice(from).matchAll(/snapshot tables read from D1: (.*)/g)]
    .map((match) => match[1]!.split(", ").map((entry) => entry.split(" ")[0]!));
}

/** How many sessions each usage report logged after `from` sent to D1 as not recorded before. */
function newSessionsSince(from: number): number[] {
  return [...log.slice(from).matchAll(/(\d+) sessions not recorded before/g)].map((match) => Number(match[1]));
}

async function dashboard(): Promise<{ readonly socket: WebSocket; readonly snapshots: unknown[] }> {
  const cookie = (await fetch(`${endpoint}/dev/session?token=devtok`, { redirect: "manual" })).headers.get("set-cookie")!.split(";")[0]!;
  const socket = new WebSocket(`${endpoint.replace("http", "ws")}/dashboard/live`, { headers: { cookie, origin: endpoint } } as never);
  const snapshots: unknown[] = [];
  socket.onmessage = (event) => snapshots.push(JSON.parse(event.data as string));
  await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = reject; });
  return { socket, snapshots };
}

async function daemon(): Promise<WebSocket> {
  const socket = new WebSocket(`${endpoint.replace("http", "ws")}/daemon`, { headers } as never);
  await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = reject; });
  return socket;
}

/** A usage report with the sessions named, in the shape `accountsFrom` keeps. */
const usage = (sessionIds: ReadonlyArray<string>, amount: number) => JSON.stringify({
  type: "usage",
  accounts: [{
    tool: "claude",
    home: "~/.claude",
    identity: null,
    limits: { state: "none", reason: "test" },
    local: { state: "tokens", periodDays: 30, sessions: sessionIds.map((id) => ({ id, amount, lastActiveAt: amount })) },
  }],
});

async function settled(): Promise<void> {
  await Bun.sleep(1_000);
}

await start();

test("an open dashboard's first snapshot reads every table, and a usage report then reads only what it changed", async () => {
  const page = await dashboard();
  await settled();
  expect(tablesReadSince(0).flat()).toContain("files");

  const machine = await daemon();
  await settled();
  let from = log.length;
  machine.send(usage(["s1", "s2"], 1));
  await settled();
  expect(tablesReadSince(from)).toEqual([["account_readings", "session_first_reports"]]);
  expect(newSessionsSince(from)).toEqual([2]);

  // The same sessions again with a new figure: nothing new to record, so the sessions table is not read again.
  from = log.length;
  machine.send(usage(["s1", "s2"], 2));
  await settled();
  expect(tablesReadSince(from)).toEqual([["account_readings"]]);
  expect(newSessionsSince(from)).toEqual([0]);

  // One new session: recorded, so the sessions table is read once more.
  from = log.length;
  machine.send(usage(["s1", "s2", "s3"], 3));
  await settled();
  expect(tablesReadSince(from)).toEqual([["account_readings", "session_first_reports"]]);
  expect(newSessionsSince(from)).toEqual([1]);
  const accounts = (page.snapshots.at(-1) as { accounts: { localTotal: { sessions: number } }[] }).accounts;
  expect(accounts[0]?.localTotal.sessions).toBe(3);

  machine.close();
  page.socket.close();
  await settled();
}, 30_000);

test("skill-sync list is answered from the hub's cache, and a file write is seen at once", async () => {
  const list = async () => (await (await fetch(`${endpoint}/skills`, { headers })).json()) as { skills: { name: string; files: number; editedBy: string | null }[] };
  const added = await fetch(`${endpoint}/skills/cached-list`, { method: "PUT", headers });
  expect(added.status).toBe(200);
  expect((await list()).skills).toEqual([{ name: "cached-list", files: 0, editedAt: null, editedBy: null }] as never);

  const from = log.length;
  await list();
  expect(tablesReadSince(from)).toEqual([]);

  const text = "# cached";
  const hash = new Bun.CryptoHasher("sha256").update(text).digest("hex");
  const put = await fetch(`${endpoint}/files`, {
    method: "PUT", headers,
    body: JSON.stringify({ path: "cached-list/SKILL.md", hash, content: Buffer.from(text).toString("base64"), editedAt: 1_000 }),
  });
  expect(put.status).toBe(200);
  const after = (await list()).skills[0];
  expect(after).toEqual({ name: "cached-list", files: 1, editedAt: 1_000, editedBy: "dev-" + new Bun.CryptoHasher("sha256").update(headers["x-skill-sync-machine-key"]).digest("hex").slice(0, 12) } as never);
}, 30_000);

test("a hub that lost its memory takes the tables no write changed from its storage, not from D1", async () => {
  // `skill-sync list` and a usage report each read their tables through the cache, with no dashboard open.
  const list = async () => (await (await fetch(`${endpoint}/skills`, { headers })).json()) as { skills: { name: string; files: number }[] };
  const before = await list();
  const machine = await daemon();
  machine.send(usage(["s1", "s2", "s3"], 5));
  await settled();
  machine.close();

  await stop();
  await start();
  const from = log.length;
  expect(await list()).toEqual(before);
  const again = await daemon();
  again.send(usage(["s1", "s2", "s3"], 6));
  await settled();
  expect(tablesReadSince(from)).toEqual([]);
  expect(newSessionsSince(from)).toEqual([0]);

  // A write still drops what was stored: the list read after it comes from D1 and shows the write.
  const text = "# after restart";
  const hash = new Bun.CryptoHasher("sha256").update(text).digest("hex");
  await fetch(`${endpoint}/files`, {
    method: "PUT", headers,
    body: JSON.stringify({ path: "cached-list/notes.md", hash, content: Buffer.from(text).toString("base64"), editedAt: 2_000 }),
  });
  const afterWrite = log.length;
  expect((await list()).skills.find((skill) => skill.name === "cached-list")?.files).toBe(2);
  expect(tablesReadSince(afterWrite).flat()).toContain("files");
  again.close();
}, 120_000);
