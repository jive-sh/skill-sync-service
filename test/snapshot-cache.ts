/**
 * The hub's snapshot cache: which tables it reads from D1, taken from its `snapshot tables read from D1` log line.
 * Starts its own local Wrangler on port 8797 with a fresh state directory, and restarts it partway, which clears the
 * hub's memory as hibernation does in production.
 *
 *   bun test ./test/snapshot-cache.ts
 */
import { afterAll, expect, test } from "bun:test";
import { Option, Record as Rec, Schema } from "effect";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";

const service = join(import.meta.dir, "..");
const state = join(service, ".e2e/snapshot-cache-state");
const home = join(service, ".test-home");
const port = 8797;
const endpoint = `http://localhost:${port}`;
const headers = { authorization: "Bearer devtok", "x-skill-sync-machine-key": "c".repeat(43), "content-type": "application/json" };
const spawnEnv = { ...Rec.getSomes(Rec.map(process.env, Option.fromUndefinedOr)), HOME: home };

const nullIdentity = Schema.encodeSync(Schema.Struct({ identity: Schema.OptionFromNullOr(Schema.Never) }))({ identity: Option.none() });

const SnapshotSchema = Schema.fromJsonString(
  Schema.Struct({
    accounts: Schema.Array(Schema.Struct({ localTotal: Schema.Struct({ sessions: Schema.Number }) })),
  }),
);
type Snapshot = typeof SnapshotSchema.Type;

rmSync(state, { recursive: true, force: true });
mkdirSync(home, { recursive: true });
await Bun.spawn(["bunx", "wrangler", "d1", "migrations", "apply", "jive-skill-sync-db", "--local", "--persist-to", state], {
  cwd: service,
  env: spawnEnv,
  stdout: "ignore",
  stderr: "ignore",
}).exited;

/** Everything the running Wrangler has logged, appended as it arrives. */
let log = "";
let maybeWrangler: Option.Option<ReturnType<typeof Bun.spawn>> = Option.none();
let drainers: Promise<void>[] = [];

async function drain(stream: ReadableStream<Uint8Array>): Promise<void> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      log += decoder.decode(chunk.value, { stream: true });
    }
  } finally {
    reader.releaseLock();
  }
}

async function start(): Promise<void> {
  log = "";
  const spawned = Bun.spawn(["bunx", "wrangler", "dev", "--port", String(port), "--local", "--persist-to", state, "--var", "DEV_TOKEN:devtok"], {
    cwd: service,
    env: spawnEnv,
    stdout: "pipe",
    stderr: "pipe",
  });
  maybeWrangler = Option.some(spawned);
  drainers = [drain(spawned.stdout), drain(spawned.stderr)];
  const deadline = Date.now() + 60_000;
  while (!log.includes("Ready on")) {
    if (Date.now() > deadline) throw new Error(`wrangler did not start:\n${log}`);
    await Bun.sleep(200);
  }
}

async function stop(): Promise<void> {
  if (Option.isSome(maybeWrangler)) {
    const proc = maybeWrangler.value;
    proc.kill();
    await proc.exited;
    await Promise.allSettled(drainers);
    drainers = [];
    maybeWrangler = Option.none();
  }
}

afterAll(stop);

/** The tables named in each `snapshot tables read from D1` line logged after `from`. */
function tablesReadSince(from: number): string[][] {
  return [...log.slice(from).matchAll(/snapshot tables read from D1: (.*)/g)].map((match) =>
    Option.getOrElse(Option.fromUndefinedOr(match[1]), () => "")
      .split(", ")
      .map((entry) => Option.getOrElse(Option.fromUndefinedOr(entry.split(" ")[0]), () => "")),
  );
}

/** How many sessions each usage report logged after `from` sent to D1 as not recorded before. */
function newSessionsSince(from: number): number[] {
  return [...log.slice(from).matchAll(/(\d+) sessions not recorded before/g)].map((match) =>
    Number(Option.getOrElse(Option.fromUndefinedOr(match[1]), () => "0")),
  );
}

function openSocket(url: string, requestHeaders: Record<string, string>): WebSocket {
  return Reflect.construct(WebSocket, [url, { headers: requestHeaders }]);
}

async function dashboard(): Promise<{ readonly socket: WebSocket; readonly snapshots: Snapshot[] }> {
  const setCookie = Option.getOrThrow(
    Option.fromNullOr((await fetch(`${endpoint}/dev/session?token=devtok`, { redirect: "manual" })).headers.get("set-cookie")),
  );
  const cookie = Option.getOrThrow(Option.fromUndefinedOr(setCookie.split(";")[0]));
  const socket = openSocket(`${endpoint.replace("http", "ws")}/dashboard/live`, { cookie, origin: endpoint });
  const snapshots: Snapshot[] = [];
  socket.onmessage = (event) => {
    const data: unknown = event.data;
    if (typeof data !== "string") return;
    const maybeParsed = Schema.decodeUnknownOption(SnapshotSchema)(data);
    if (Option.isSome(maybeParsed)) snapshots.push(maybeParsed.value);
  };
  await new Promise((resolve, reject) => {
    socket.onopen = resolve;
    socket.onerror = reject;
  });
  return { socket, snapshots };
}

async function daemon(): Promise<WebSocket> {
  const socket = openSocket(`${endpoint.replace("http", "ws")}/daemon`, headers);
  await new Promise((resolve, reject) => {
    socket.onopen = resolve;
    socket.onerror = reject;
  });
  return socket;
}

/** A usage report with the sessions named, in the shape `accountsFrom` keeps. */
const usage = (sessionIds: ReadonlyArray<string>, amount: number) =>
  JSON.stringify({
    type: "usage",
    accounts: [
      {
        tool: "claude",
        home: "~/.claude",
        ...nullIdentity,
        limits: { state: "none", reason: "test" },
        local: { state: "tokens", periodDays: 30, sessions: sessionIds.map((id) => ({ id, amount, lastActiveAt: amount })) },
      },
    ],
  });

async function settled(): Promise<void> {
  await Bun.sleep(1_000);
}

await start();

test("an open dashboard's first snapshot reads every table, and a usage report then reads only what it changed", async () => {
  const page = await dashboard();
  await settled();
  expect(tablesReadSince(0).flat()).toContain("skills");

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
  const maybeLast = Option.fromUndefinedOr(page.snapshots.at(-1));
  const maybeFirstAccount = Option.flatMap(maybeLast, (snapshot) => Option.fromUndefinedOr(snapshot.accounts[0]));
  expect(Option.map(maybeFirstAccount, (account) => account.localTotal.sessions)).toEqual(Option.some(3));

  machine.close();
  page.socket.close();
  await settled();
}, 30_000);

test("a hub that lost its memory takes the tables no write changed from its storage, not from D1", async () => {
  // A usage report reads its table through the cache, with no dashboard open.
  const machine = await daemon();
  machine.send(usage(["s1", "s2", "s3"], 5));
  await settled();
  machine.close();

  await stop();
  await start();
  const from = log.length;
  const again = await daemon();
  again.send(usage(["s1", "s2", "s3"], 6));
  await settled();
  expect(tablesReadSince(from)).toEqual([]);
  expect(newSessionsSince(from)).toEqual([0]);
  again.close();
}, 120_000);
