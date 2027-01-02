import { expect, test } from "bun:test";
import type { Database, SQLQueryBindings } from "bun:sqlite";
import { Option, Schema } from "effect";
import { activity, groupedActivity } from "./client/activity-fixture";
import { encodeAttachment, type DaemonAttachment } from "../src/attachment";
import type { Env } from "../src/env";
import type { Hub } from "../src/hub";
import { WorkflowHub } from "../src/mcp";
import { renameMachine } from "../src/machines";
import { sha256Hex } from "../src/util";
import { d1, migratedDatabase, storageSql } from "./d1";

function unused(name: string): never {
  throw new Error(`Unexpected ${name} in test`);
}

const jsonOf = async (response: Response): Promise<unknown> => response.json();

function toBinding(value: unknown): SQLQueryBindings {
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean" || typeof value === "bigint") return value;
  if (value instanceof Uint8Array) return value;
  return JSON.parse("null");
}

function makeSqlStorage(db: Database): SqlStorage {
  const inner = storageSql(db);
  return {
    exec: (query: string, ...bindings: ReadonlyArray<unknown>) => {
      const cursor = inner.exec(query, ...bindings.map(toBinding));
      return {
        columnNames: cursor.columnNames,
        raw: () => {
          const iter = cursor.raw();
          const plain = {
            next: () => iter.next(),
            [Symbol.iterator]() {
              return plain;
            },
          };
          return Object.create(plain);
        },
        toArray: () => JSON.parse(JSON.stringify(cursor.toArray())),
        next: () => unused("SqlStorageCursor.next"),
        one: () => unused("SqlStorageCursor.one"),
        get rowsRead(): number {
          return 0;
        },
        get rowsWritten(): number {
          return 0;
        },
        close: () => {},
        [Symbol.dispose]: () => {},
        [Symbol.iterator]: () => unused("SqlStorageCursor[Symbol.iterator]"),
      };
    },
    get databaseSize(): number {
      return 0;
    },
    get Cursor(): typeof SqlStorageCursor {
      return unused("SqlStorage.Cursor");
    },
    get Statement(): typeof SqlStorageStatement {
      return unused("SqlStorage.Statement");
    },
  };
}

function makeStorage(sql: SqlStorage): DurableObjectStorage {
  return {
    get: () => unused("storage.get"),
    put: () => unused("storage.put"),
    delete: () => unused("storage.delete"),
    list: () => unused("storage.list"),
    deleteAll: () => unused("storage.deleteAll"),
    transaction: () => unused("storage.transaction"),
    getAlarm: () => unused("storage.getAlarm"),
    setAlarm: () => unused("storage.setAlarm"),
    deleteAlarm: () => unused("storage.deleteAlarm"),
    sync: () => unused("storage.sync"),
    sql,
    get kv(): SyncKvStorage {
      return unused("storage.kv");
    },
    transactionSync: () => unused("storage.transactionSync"),
    getCurrentBookmark: () => unused("storage.getCurrentBookmark"),
    getBookmarkForTime: () => unused("storage.getBookmarkForTime"),
    onNextSessionRestoreBookmark: () => unused("storage.onNextSessionRestoreBookmark"),
  };
}

function makeState(sql: SqlStorage, getWebSockets: (tag: string) => WebSocket[]): DurableObjectState {
  return {
    storage: makeStorage(sql),
    getWebSockets: (tag = "") => getWebSockets(tag),
    waitUntil: () => {},
    props: {},
    get id(): DurableObjectId {
      return unused("DurableObjectState.id");
    },
    get facets(): DurableObjectFacets {
      return unused("DurableObjectState.facets");
    },
    get exports(): Cloudflare.Exports {
      return unused("DurableObjectState.exports");
    },
    blockConcurrencyWhile: (callback) => callback(),
    acceptWebSocket: () => unused("DurableObjectState.acceptWebSocket"),
    setWebSocketAutoResponse: () => unused("DurableObjectState.setWebSocketAutoResponse"),
    getWebSocketAutoResponse: () => unused("DurableObjectState.getWebSocketAutoResponse"),
    getWebSocketAutoResponseTimestamp: () => unused("DurableObjectState.getWebSocketAutoResponseTimestamp"),
    setHibernatableWebSocketEventTimeout: () => unused("DurableObjectState.setHibernatableWebSocketEventTimeout"),
    getHibernatableWebSocketEventTimeout: () => unused("DurableObjectState.getHibernatableWebSocketEventTimeout"),
    getTags: () => unused("DurableObjectState.getTags"),
    abort: () => unused("DurableObjectState.abort"),
  };
}

function makeEnv(DB: D1Database): Env {
  return {
    DB,
    get HUB(): DurableObjectNamespace<Hub> {
      return unused("HUB");
    },
    CF_VERSION_METADATA: { id: "", tag: "", timestamp: "" },
    get CONTENT(): R2Bucket {
      return unused("CONTENT");
    },
  };
}

class FakeDaemonSocket extends EventTarget implements WebSocket {
  readonly CONNECTING = 0;
  readonly OPEN = 1;
  readonly CLOSING = 2;
  readonly CLOSED = 3;
  readonly url = "wss://skill-sync.example/daemon";
  readonly URL = "wss://skill-sync.example/daemon";
  readonly bufferedAmount = 0;
  readonly extensions = "";
  readonly protocol = "";
  readonly isPaused = false;
  binaryType: "arraybuffer" | "blob" = "arraybuffer";
  readyState: 0 | 1 | 2 | 3 = 1;
  onopen: WebSocket["onopen"] = JSON.parse("null");
  onmessage: WebSocket["onmessage"] = JSON.parse("null");
  onerror: WebSocket["onerror"] = JSON.parse("null");
  onclose: WebSocket["onclose"] = JSON.parse("null");
  readonly owner: DaemonAttachment;
  readonly sent: unknown[] = [];
  private sentNext = Promise.withResolvers<void>();

  constructor(owner: DaemonAttachment) {
    super();
    this.owner = owner;
  }

  accept(): void {}
  serializeAttachment(): void {}
  deserializeAttachment(): unknown {
    return encodeAttachment(this.owner);
  }
  async waitForMessages(count: number): Promise<void> {
    while (this.sent.length < count) await this.sentNext.promise;
  }
  send(message: string | ArrayBuffer | ArrayBufferView): void {
    if (typeof message !== "string") return;
    this.sent.push(JSON.parse(message));
    this.sentNext.resolve();
    this.sentNext = Promise.withResolvers<void>();
  }
  close(): void {
    this.readyState = 3;
  }
  ping(): void {}
  pong(): void {}
  terminate(): void {
    this.readyState = 3;
  }
  pause(): boolean {
    return false;
  }
  resume(): boolean {
    return false;
  }
}

const SentHeaderSchema = Schema.Struct({ id: Schema.String, workflow: Schema.String });
const IssuedSchema = Schema.Struct({ token: Schema.String, id: Schema.String });
const AdminPageSchema = Schema.Struct({
  workflows: Schema.Array(Schema.Struct({ id: Schema.String })),
  clients: Schema.Array(Schema.Struct({ workflows: Schema.Array(Schema.String) })),
});
const ClientsOnlySchema = Schema.Struct({ clients: Schema.Array(Schema.Unknown) });
const ToolCallResponseSchema = Schema.Struct({
  result: Schema.Struct({
    content: Schema.Array(Schema.Struct({ type: Schema.String, text: Schema.String })),
    isError: Schema.OptionFromOptionalKey(Schema.Boolean),
  }),
});
type ToolCallResult = typeof ToolCallResponseSchema.Type.result;
const isToolError = (result: ToolCallResult): boolean => Option.contains(result.isError, true);
const firstTextOf = (result: ToolCallResult): string => Option.getOrThrow(Option.fromUndefinedOr(result.content[0])).text;
const sentHeader = (message: unknown) => Schema.decodeUnknownSync(SentHeaderSchema)(message);
const sentAt = (socket: FakeDaemonSocket, index: number) => sentHeader(Option.getOrThrow(Option.fromUndefinedOr(socket.sent.at(index))));

const nullWorkflow = Schema.encodeSync(Schema.Struct({ workflow: Schema.OptionFromNullOr(Schema.Never) }))({ workflow: Option.none() });
const nullGraphs = Schema.encodeSync(Schema.Struct({ graphs: Schema.OptionFromNullOr(Schema.Never) }))({ graphs: Option.none() });

const host = "https://skill-sync.example";
const machine = "computer-1";
const workflow = "computer-1.inbox";
const other = "other.inbox";
const headers = { "content-type": "application/json", accept: "application/json, text/event-stream" };
const hello = { method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "fixture", version: "1" } } };

/** A machine key for an ID in these tests: any 43 base64url characters, derived from the ID so each machine has its own. */
const keyOf = (id: string) => (id.replace(/[^a-z0-9]/g, "") + "K".repeat(43)).slice(0, 43);

async function setup(input: Parameters<typeof migratedDatabase>[0] = { maybeBefore: Option.none() }) {
  const db = migratedDatabase(input);
  const DB = d1(db);
  const env = makeEnv(DB);
  const connections: FakeDaemonSocket[] = [];
  const ctx = makeState(makeSqlStorage(db), (tag) => connections.filter((s) => tag === "daemon" || tag === "machine:" + s.owner.machineKey));
  const hub = new WorkflowHub(ctx, env, 100);
  /** Signs in the machine `id` (once) and connects its daemon, which advertises `workflows` by name. */
  function connect(id: string, hash = id + "-hash", workflows = ["Inbox", "Hidden"]) {
    db.query("INSERT OR IGNORE INTO machines(key,id,created_at) VALUES(?,?,0)").run(keyOf(id), id);
    db.query("INSERT OR IGNORE INTO device_tokens(token_hash,machine_key,created_at) VALUES(?,?,0)").run(hash, keyOf(id));
    const s = new FakeDaemonSocket({
      kind: "daemon",
      machineKey: keyOf(id),
      deviceHash: hash,
      connection: crypto.randomUUID(),
      version: Option.none(),
      discordBot: Option.none(),
      slackBot: Option.none(),
    });
    connections.push(s);
    hub.receive(s.owner, {
      type: "workflowCatalog",
      workflows: workflows.map((w) => ({
        workflow: w.toLowerCase().replace(/[^a-z0-9]+/g, "-"),
        name: w,
        description: "private " + w,
      })),
    });
    return s;
  }
  const a = connect(machine);
  const b = connect("other");
  const session = "opaque";
  db.query("INSERT INTO sessions VALUES(?,0,?)").run(await sha256Hex(session), Date.now() + 60000);
  const admin = (maybeAction: Option.Option<object> = Option.none(), origin = host, cookie = session) =>
    hub.dashboard(
      new Request(
        host + "/dashboard/mcp",
        Option.match(maybeAction, {
          onNone: () => ({ method: "GET", headers: { ...headers, origin, cookie: "skill_sync_session=" + cookie } }),
          onSome: (action) => ({
            method: "POST",
            body: JSON.stringify(action),
            headers: { ...headers, origin, cookie: "skill_sync_session=" + cookie },
          }),
        }),
      ),
    );
  const issue = async (access = "read", workflows = [workflow]) => {
    const r = await admin(Option.some({ action: "issue", name: "demo", access, workflows }));
    expect(r.status).toBe(201);
    return Schema.decodeUnknownSync(IssuedSchema)(await r.json());
  };
  const post = (token: string, data: object, extra: Record<string, string> = {}) =>
    hub.mcp(
      new Request(host + "/mcp", {
        method: "POST",
        headers: { ...headers, authorization: "Bearer " + token, ...extra },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, ...data }),
      }),
    );
  const call = async (token: string, name: string, args: object = {}): Promise<ToolCallResult> =>
    Schema.decodeUnknownSync(ToolCallResponseSchema)(
      await (await post(token, { method: "tools/call", params: { name: "workflows_" + name, arguments: args } })).json(),
    ).result;
  return { hub, a, b, admin, issue, post, call, db, connect, env };
}

test("only dashboard sessions issue and revoke scoped tokens, which MCP cannot reuse as device tokens", async () => {
  const { admin, issue, post, db } = await setup();
  expect((await admin(Option.none(), host, "wrong")).status).toBe(401);
  expect((await admin(Option.some({ action: "issue" }), "https://bad.test")).status).toBe(403);
  expect((await admin(Option.some({ action: "issue", name: "a", access: "read", workflows: ["missing"] }))).status).toBe(400);
  const { token, id } = await issue();
  expect(Option.fromNullOr((await admin()).headers.get("cache-control"))).toEqual(Option.some("no-store"));
  expect(await (await admin()).text()).not.toContain(token);
  expect(new TextDecoder("latin1").decode(db.serialize()).includes(token)).toBe(false);
  expect((await post("opaque", hello)).status).toBe(401);
  expect((await post(token, hello, { origin: "https://bad.test" })).status).toBe(403);
  expect((await post(token, hello, { "mcp-protocol-version": "invalid" })).status).toBe(400);
  expect((await post(token, hello)).status).toBe(200);
  expect((await admin(Option.some({ action: "revoke", id }))).ok).toBeTrue();
  expect((await post(token, hello)).status).toBe(401);
  expect(db.query("SELECT COUNT(*) AS n FROM mcp_client_workflows").get()).toEqual({ n: 0 });
});

test("invalid client edits cannot grant or revoke access", async () => {
  const { admin, issue, post } = await setup();
  const { id, token } = await issue();
  const valid = { action: "issue", name: "demo", access: "read", workflows: [workflow] };
  for (const edit of [
    { ...valid, extra: true },
    { ...valid, name: "   " },
    { ...valid, name: "a".repeat(81) },
    { ...valid, workflows: [] },
    { ...valid, workflows: Array.from({ length: 129 }, () => workflow) },
    { action: "revoke", id, extra: true },
    { action: "revoke", id: "invalid" },
    { action: "revoke", id: "FFFFFFFF-FFFF-FFFF-FFFF-FFFFFFFFFFFF" },
  ]) {
    expect((await admin(Option.some(edit))).status).toBe(400);
  }
  expect((await post(token, hello)).status).toBe(200);
});

test("a client's workflows are stored by machine key and workflow, and shown by machine ID", async () => {
  const { admin, issue, db } = await setup();
  const { id } = await issue("read", [workflow, other]);
  expect(db.query("SELECT machine_key, workflow FROM mcp_client_workflows WHERE client_id=? ORDER BY workflow, machine_key").all(id)).toEqual([
    { machine_key: keyOf(machine), workflow: "inbox" },
    { machine_key: keyOf("other"), workflow: "inbox" },
  ]);
  const page = Schema.decodeUnknownSync(AdminPageSchema)(await (await admin()).json());
  expect(page.workflows.map((w) => w.id).sort()).toEqual([workflow, "computer-1.hidden", other, "other.hidden"].sort());
  expect(Option.getOrThrow(Option.fromUndefinedOr(page.clients[0])).workflows).toEqual([workflow, other]);
});

test("tool discovery hides writes and unrelated workflows, malformed and unauthorized calls never reach a device", async () => {
  const { a, b, issue, post, call } = await setup();
  const { token } = await issue();
  expect(await (await post(token, { method: "tools/list" })).text()).not.toContain("workflows_submit_event");
  const list = JSON.stringify(await call(token, "list"));
  expect(list).toContain(workflow);
  expect(list).not.toContain(other);
  expect(list).not.toContain("Hidden");
  expect(isToolError(await call(token, "describe", { workflow: other }))).toBeTrue();
  expect(isToolError(await call(token, "describe", { workflow: "computer-1-inbox" }))).toBeTrue();
  expect(isToolError(await call(token, "list_tasks", { workflow, limit: 101 }))).toBeTrue();
  expect(isToolError(await call(token, "get_task", { workflow, task: "t", machine: "other" }))).toBeTrue();
  expect(a.sent.concat(b.sent)).toEqual([]);
});

const submit = { workflow: other, requestId: "same", event: "example", fields: { x: true } };
test("<machine ID>.<workflow> routes to that machine's daemon by key, which is sent the workflow alone", async () => {
  const { hub, a, b, issue, call } = await setup();
  const { token, id } = await issue("direct", [workflow, other]);
  const pending = call(token, "submit_event", submit);
  await b.waitForMessages(1);
  expect(a.sent).toEqual([]);
  expect(b.sent).toHaveLength(1);
  const firstSent = Option.getOrThrow(Option.fromUndefinedOr(b.sent[0]));
  expect(firstSent).toEqual({
    type: "workflowRequest",
    id: expect.any(String),
    clientId: id,
    workflow: "inbox",
    operation: "submitEvent",
    args: { event: submit.event, fields: submit.fields, requestId: submit.requestId },
    direct: true,
  });
  const ack = { type: "workflowResult", id: sentHeader(firstSent).id, ok: true, value: "done" };
  hub.receive(a.owner, { ...ack, value: "wrong" });
  hub.receive({ ...b.owner, connection: "new" }, { ...ack, value: "stale" });
  hub.receive(b.owner, ack);
  expect(JSON.stringify(await pending)).toContain("done");
  const again = call(token, "submit_event", submit);
  await b.waitForMessages(2);
  hub.receive(b.owner, { ...ack, id: sentAt(b, 1).id, ok: false, error: "declined" });
  expect(isToolError(await again)).toBeTrue();
});

test("only a client with direct access submits, and no access level takes an approval", async () => {
  const { a, b, admin, issue, call } = await setup();
  expect((await admin(Option.some({ action: "issue", name: "demo", access: "approval", workflows: [other] }))).status).toBe(400);
  const reader = await issue("read", [other]);
  const direct = await issue("direct", [other]);
  for (const attempt of [
    { token: reader.token, args: submit },
    { token: reader.token, args: { ...submit, direct: true } },
    { token: direct.token, args: { ...submit, approval: "decision" } },
  ]) {
    expect(isToolError(await call(attempt.token, "submit_event", attempt.args))).toBeTrue();
  }
  expect(a.sent.concat(b.sent)).toEqual([]);
});

test("a client from when submissions took an approval still reads its workflows, and can no longer submit", async () => {
  const token = "ssmcp_" + "a".repeat(64);
  const { b, admin, post, call } = await setup({
    maybeBefore: Option.some({
      migration: "0004_remove_mcp_approval.sql",
      sql: `
    INSERT INTO machines(key,id,created_at) VALUES('${keyOf("other")}','other',0);
    INSERT INTO mcp_clients(id,token_hash,name,access,created_at) VALUES('old','${await sha256Hex(token)}','demo','approval',0);
    INSERT INTO mcp_client_workflows(client_id,machine_key,workflow,device_hash) VALUES('old','${keyOf("other")}','inbox','other-hash');
  `,
    }),
  });
  expect(Schema.decodeUnknownSync(ClientsOnlySchema)(await (await admin()).json()).clients).toEqual([
    { id: "old", name: "demo", access: "read", created_at: 0, workflows: [other] },
  ]);
  expect(JSON.stringify(await call(token, "list"))).toContain(other);
  expect(await (await post(token, { method: "tools/list" })).text()).not.toContain("workflows_submit_event");
  expect(isToolError(await call(token, "submit_event", { ...submit, approval: "decision" }))).toBeTrue();
  expect(b.sent).toEqual([]);
});

test("hyphens in machine IDs and workflows cannot collide: each ID names one machine and one workflow", async () => {
  const { hub, connect, issue, call } = await setup();
  const alexPr = connect("alex-pr", "alex-pr-hash", ["Watch"]);
  const alex = connect("alex", "alex-hash", ["PR Watch"]);
  const { token } = await issue("read", ["alex-pr.watch", "alex.pr-watch"]);
  const first = call(token, "describe", { workflow: "alex-pr.watch" });
  const second = call(token, "describe", { workflow: "alex.pr-watch" });
  await Promise.all([alexPr.waitForMessages(1), alex.waitForMessages(1)]);
  expect(alexPr.sent.map((m) => sentHeader(m).workflow)).toEqual(["watch"]);
  expect(alex.sent.map((m) => sentHeader(m).workflow)).toEqual(["pr-watch"]);
  hub.receive(alexPr.owner, { type: "workflowResult", id: sentAt(alexPr, 0).id, ok: true, value: "a" });
  hub.receive(alex.owner, { type: "workflowResult", id: sentAt(alex, 0).id, ok: true, value: "b" });
  expect(firstTextOf(await first)).toBe('"a"');
  expect(firstTextOf(await second)).toBe('"b"');
});

test("renaming a machine keeps every client's workflows, now under the new ID, and the old ID stops routing", async () => {
  const { a, issue, call, env, db } = await setup();
  const { token, id } = await issue("read", [workflow]);
  expect(await renameMachine(env, { key: keyOf(machine), id: "panda" })).toEqual({ maybeRefused: Option.none() });
  expect(db.query("SELECT machine_key, workflow FROM mcp_client_workflows WHERE client_id=?").all(id)).toEqual([
    { machine_key: keyOf(machine), workflow: "inbox" },
  ]);
  expect(JSON.stringify(await call(token, "list"))).toContain("panda.inbox");
  expect(isToolError(await call(token, "describe", { workflow }))).toBeTrue();
  expect(a.sent).toEqual([]);
  const pending = call(token, "describe", { workflow: "panda.inbox" });
  await a.waitForMessages(1);
  expect(a.sent.map((m) => sentHeader(m).workflow)).toEqual(["inbox"]);
  await pending.catch(() => {});
});

test("refuses duplicate connections, lost replies, revoked credentials and catalogues whose slugs are not their names", async () => {
  const { hub, a, b, issue, call, connect, db } = await setup();
  const { token } = await issue("read", [workflow, other]);
  expect(isToolError(await call(token, "describe", { workflow }))).toBeTrue();
  expect(a.sent.length).toBe(1);
  const pending = call(token, "get_task", { workflow, task: "t" });
  await a.waitForMessages(2);
  db.query("DELETE FROM device_tokens WHERE machine_key=?").run(keyOf(machine));
  hub.receive(a.owner, { type: "workflowResult", id: sentAt(a, 1).id, ok: true, value: "should not reach user" });
  expect(isToolError(await pending)).toBeTrue();
  expect(isToolError(await call(token, "describe", { workflow }))).toBeTrue();
  expect(a.sent.length).toBe(2);
  hub.receive(b.owner, { type: "workflowCatalog", workflows: [{ workflow: "inbox", name: "Something else", description: "forged" }] });
  expect(JSON.stringify(await call(token, "list"))).not.toContain(other);
  connect("other");
  expect(isToolError(await call(token, "describe", { workflow: other }))).toBeTrue();
  expect(b.sent).toEqual([]);
});

test("a disconnected request cannot complete on a replacement device or a revoked client", async () => {
  const { a, hub, issue, admin, connect, call } = await setup();
  const { id, token } = await issue();
  const pending = call(token, "describe", { workflow });
  await a.waitForMessages(1);
  await admin(Option.some({ action: "revoke", id }));
  hub.receive(a.owner, { type: "workflowResult", id: sentAt(a, 0).id, ok: true, value: "private" });
  expect(isToolError(await pending)).toBeTrue();
  const next = await issue();
  const disconnected = call(next.token, "describe", { workflow });
  await a.waitForMessages(2);
  a.readyState = 3;
  hub.disconnected(a.owner);
  expect(isToolError(await disconnected)).toBeTrue();
  const replacement = connect(machine, "replacement");
  expect(isToolError(await call(next.token, "describe", { workflow }))).toBeTrue();
  expect(replacement.sent).toHaveLength(0);
});

test("diagrams belong only to the signed-in dashboard and the computer's current connection", async () => {
  const { hub, a, admin, db, connect } = await setup();
  const graphs = [
    {
      name: "Read mailbox",
      description: "Private diagram",
      steps: [{ name: "Read", description: "Read the mailbox", kind: "code", ...nullWorkflow }],
      edges: [{ from: "run starts", to: "Read", when: "on arrival" }],
    },
  ];
  const report = { type: "workflowCatalog", workflows: [{ workflow: "inbox", name: "Inbox", description: "" }], graphs };
  const get = (id = machine, cookie = "opaque", method = "GET") =>
    hub.dashboard(
      new Request(host + "/dashboard/workflows?machine=" + id, {
        method,
        headers: { cookie: "skill_sync_session=" + cookie, origin: host },
      }),
    );
  hub.receive(a.owner, report);
  expect((await get(machine, "wrong")).status).toBe(401);
  expect((await get(machine, "opaque", "POST")).status).toBe(405);
  expect((await get("")).status).toBe(400);
  expect(Option.fromNullOr((await get()).headers.get("cache-control"))).toEqual(Option.some("no-store"));
  expect(await jsonOf(await get())).toEqual({ graphs });
  expect(await jsonOf(await get("other"))).toEqual(nullGraphs);
  expect(await (await admin()).text()).not.toContain("Private diagram");
  const firstGraph = Option.getOrThrow(Option.fromUndefinedOr(graphs[0]));
  hub.receive(a.owner, { ...report, graphs: [{ ...firstGraph, task: "not public" }] });
  expect(await jsonOf(await get())).toEqual(nullGraphs);
  expect(await (await admin()).text()).toContain(workflow);
  hub.receive(a.owner, report);
  hub.receive(a.owner, { type: "workflowCatalog", workflows: [] });
  expect(await jsonOf(await get())).toEqual(nullGraphs);
  hub.receive(a.owner, report);
  db.query("DELETE FROM device_tokens WHERE token_hash=?").run(a.owner.deviceHash);
  expect(await jsonOf(await get())).toEqual(nullGraphs);
  const replacement = connect(machine, "new");
  hub.receive(replacement.owner, report);
  expect(await jsonOf(await get())).toEqual(nullGraphs);
  a.readyState = 3;
  hub.disconnected(a.owner);
  expect(await jsonOf(await get())).toEqual({ graphs });
  hub.disconnected(replacement.owner);
  expect(await jsonOf(await get())).toEqual(nullGraphs);
});

const report = {
  type: "workflowCatalog",
  workflows: [],
  workflowActivity: true,
  graphs: [{ name: "Watch", description: "", steps: [{ name: "Find", kind: "code", description: "", ...nullWorkflow }], edges: [] }],
};
const inspect = (hub: WorkflowHub, name = "Watch") =>
  hub.dashboard(
    new Request(host + "/dashboard/workflows?machine=" + machine + "&workflow=" + encodeURIComponent(name), {
      headers: { cookie: "skill_sync_session=opaque" },
    }),
  );

test("the 64 KiB limit counts the entire UTF-8 catalogue and an oversized replacement clears activity", async () => {
  const { a, hub } = await setup();
  const get = () =>
    hub.dashboard(new Request(host + "/dashboard/workflows?machine=" + machine, { headers: { cookie: "skill_sync_session=opaque" } }));
  const withDescription = (description: string) => ({ ...report, graphs: [{ name: "Watch", description, steps: [], edges: [] }] });
  const remaining = 64 * 1024 - new TextEncoder().encode(JSON.stringify(withDescription("é"))).length;
  const description = "é" + "a".repeat(remaining);
  const full = withDescription(description);
  hub.receive(a.owner, full);
  expect(await jsonOf(await get())).toEqual({ graphs: full.graphs, workflowActivity: true });
  hub.receive(a.owner, withDescription(description + "a"));
  expect(await jsonOf(await get())).toEqual(nullGraphs);
  expect((await inspect(hub)).status).toBe(404);
  expect(a.sent).toHaveLength(0);
});

test("stored catalogue metadata stays private and invalid nested declarations cannot enable activity", async () => {
  const { a, hub, db } = await setup();
  const read = async (graphs: unknown) => {
    const stored = { graphs, workflowActivity: true, metadata: "private" };
    db.query("UPDATE workflow_diagrams SET graphs = ? WHERE connection = ?").run(JSON.stringify(stored), a.owner.connection);
    return jsonOf(await hub.dashboard(new Request(host + "/dashboard/workflows?machine=" + machine, { headers: { cookie: "skill_sync_session=opaque" } })));
  };
  expect(await read(report.graphs)).toEqual({ graphs: report.graphs, workflowActivity: true });
  const invalid = report.graphs.map((graph) => ({ ...graph, steps: graph.steps.map((step) => ({ ...step, args: {} })) }));
  expect(await read(invalid)).toEqual(nullGraphs);
  expect((await inspect(hub)).status).toBe(404);
  expect(a.sent).toHaveLength(0);
});

test.each([
  { version: "legacy", snapshot: activity },
  { version: "grouped", snapshot: groupedActivity },
])("only the chosen connection can supply $version activity, never MCP or a different daemon", async ({ snapshot }) => {
  const { a, b, hub, db } = await setup();
  const { workflowActivity: _omitted, ...reportWithoutActivity } = report;
  hub.receive(a.owner, reportWithoutActivity);
  expect((await inspect(hub)).status).toBe(404);
  hub.receive(a.owner, report);
  expect((await inspect(hub, "Hidden")).status).toBe(404);
  expect(a.sent).toHaveLength(0);
  const pending = inspect(hub);
  await a.waitForMessages(1);
  const { id } = sentAt(a, 0);
  expect(Option.getOrThrow(Option.fromUndefinedOr(a.sent[0]))).toEqual({ type: "workflowActivityRequest", id, workflow: "Watch" });
  expect(b.sent).toHaveLength(0);
  hub.receive(a.owner, { type: "workflowResult", id, ok: true, value: "private" });
  hub.receive(b.owner, { type: "workflowActivityUnavailable", id });
  hub.receive(b.owner, { type: "workflowActivity", id, ...snapshot, workflow: { ...snapshot.workflow, title: "Other computer" } });
  hub.receive(a.owner, { type: "workflowActivity", id, ...snapshot });
  const response = await pending;
  expect(Option.fromNullOr(response.headers.get("cache-control"))).toEqual(Option.some("no-store"));
  expect(await jsonOf(response)).toEqual(snapshot);
  expect(new TextDecoder("latin1").decode(db.serialize()).includes("Task 37")).toBeFalse();
  expect(new TextDecoder("latin1").decode(db.serialize()).includes("Studio")).toBeFalse();
});

test("rejects unadvertised data, oversized UTF-8 responses, wrong workflows and unavailable activity", async () => {
  const { a, hub } = await setup();
  hub.receive(a.owner, report);
  for (const payload of [
    {
      ...groupedActivity,
      runtime: {
        ...groupedActivity.runtime,
        modelGroups: {
          writing: {
            active: 0,
            choices: groupedActivity.runtime.modelGroups.writing.choices.map((choice) => ({ ...choice, connectionId: "private" })),
          },
        },
      },
    },
    { ...activity, workflow: { ...activity.workflow, id: "Inbox" } },
    { ...activity, workflow: { ...activity.workflow, steps: [{ ...activity.workflow.steps[0], credential: "private" }] } },
    {
      ...activity,
      runtime: {
        ...activity.runtime,
        workflow: {
          ...activity.runtime.workflow,
          running: [{ id: "1", title: "Task 1", since: 1, details: "private" }],
        },
      },
    },
    { ...activity, workflow: { ...activity.workflow, steps: [{ ...activity.workflow.steps[0], description: "🦊".repeat(16384) }] } },
    { type: "workflowActivityUnavailable" },
  ]) {
    const pending = inspect(hub);
    await a.waitForMessages(a.sent.length + 1);
    hub.receive(a.owner, { type: "workflowActivity", id: sentAt(a, -1).id, ...payload });
    const response = await pending;
    expect(response.status).toBe(503);
    expect(await jsonOf(response)).toBeNull();
  }
});

test.each(["device", "session", "catalogue", "disconnected"])("activity cannot outlive its %s", async (change) => {
  const { a, hub, db } = await setup();
  hub.receive(a.owner, report);
  const pending = inspect(hub);
  await a.waitForMessages(1);
  if (change === "device") db.query("DELETE FROM device_tokens").run();
  if (change === "session") db.query("DELETE FROM sessions").run();
  if (change === "catalogue") hub.receive(a.owner, { ...report, graphs: [] });
  if (change === "disconnected") hub.disconnected(a.owner);
  hub.receive(a.owner, { type: "workflowActivity", id: sentAt(a, 0).id, ...groupedActivity });
  const response = await pending;
  expect(response.ok).toBeFalse();
  expect(await jsonOf(response)).toBeNull();
});
