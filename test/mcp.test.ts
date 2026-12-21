import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createSignInRequest } from "../src/sign-in-requests";
import { WorkflowHub } from "../src/mcp";
import { sha256Hex } from "../src/util";

const host = "https://skill-sync.example";
const machine = "computer-1";
const workflow = "computer-1-inbox";
const other = "other-inbox";
const headers = { "content-type": "application/json", accept: "application/json, text/event-stream" };
const hello = { method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "fixture", version: "1" } } };

async function setup() {
  const db = new Database(":memory:");
  db.exec(await Bun.file(new URL("../src/schema.sql", import.meta.url)).text());
  const DB = {
    prepare: (sql: string) => ({
      bind: (...args: string[]) => ({
        run: async () => db.query(sql).run(...args),
        first: async () => db.query(sql).get(...args),
        all: async () => ({ results: db.query(sql).all(...args) }),
      }),
    }),
  };
  const connections: ReturnType<typeof socket>[] = [];
  const ctx = {
    storage: { sql: { exec: (sql: string, ...args: string[]) => { const rows = db.query(sql).all(...args); return { toArray: () => rows }; } } },
    getWebSockets: (tag: string) => connections.filter(s => tag === "daemon" || tag === "machine:" + s.owner.machine),
  };
  const hub = new WorkflowHub(ctx as never, { DB } as never, 100);
  function socket(name: string, deviceHash: string) {
    const owner = { kind: "daemon" as const, machine: name, deviceHash, connection: crypto.randomUUID() };
    const sent: any[] = [];
    const s = {
      owner, readyState: 1, sent,
      deserializeAttachment: () => owner,
      send: (message: string) => { sent.push(JSON.parse(message)); },
    };
    return s;
  }
  function connect(name: string, hash = name + "-hash") {
    db.query("INSERT OR IGNORE INTO device_tokens(token_hash,machine,created_at) VALUES(?,?,0)").run(hash, name);
    const s = socket(name, hash);
    connections.push(s);
    hub.receive(s.owner, { type: "workflowCatalog", workflows: ["Inbox", "Hidden"].map(w => ({
      id: name + "-" + w.toLowerCase(), name: w, description: "private " + w,
    })) });
    return s;
  }
  const a = connect(machine), b = connect("other");
  const session = "opaque";
  db.query("INSERT INTO sessions VALUES(?,0,?)").run(await sha256Hex(session), Date.now() + 60000);
  const admin = (action?: object, origin = host, cookie = session) => hub.dashboard(new Request(host + "/dashboard/mcp", {
    method: action ? "POST" : "GET", body: action ? JSON.stringify(action) : undefined,
    headers: { ...headers, origin, cookie: "skill_sync_session=" + cookie },
  }));
  const issue = async (access = "read", workflows = [workflow]) => {
    const r = await admin({ action: "issue", name: "demo", access, workflows });
    expect(r.status).toBe(201);
    return await r.json() as { token: string; id: string };
  };
  const post = (token: string, data: object, extra: Record<string, string> = {}) => hub.mcp(new Request(host + "/mcp", {
    method: "POST", headers: { ...headers, authorization: "Bearer " + token, ...extra }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, ...data }),
  }));
  const call = async (token: string, name: string, args: object = {}) =>
    (await (await post(token, { method: "tools/call", params: { name: "workflows_" + name, arguments: args } })).json() as any).result;
  return { hub, a, b, admin, issue, post, call, db, connect, DB };
}

test("only dashboard sessions issue and revoke scoped tokens, which MCP cannot reuse as device tokens", async () => {
  const { admin, issue, post, db } = await setup();
  expect((await admin(undefined, host, "wrong")).status).toBe(401);
  expect((await admin({ action: "issue" }, "https://bad.test")).status).toBe(403);
  expect((await admin({ action: "issue", name: "a", access: "read", workflows: ["missing"] })).status).toBe(400);
  const { token, id } = await issue();
  expect((await admin()).headers.get("cache-control")).toBe("no-store");
  expect(await (await admin()).text()).not.toContain(token);
  expect(db.serialize().includes(Buffer.from(token))).toBe(false);
  expect((await post("opaque", hello)).status).toBe(401);
  expect((await post(token, hello, { origin: "https://bad.test" })).status).toBe(403);
  expect((await post(token, hello, { "mcp-protocol-version": "invalid" })).status).toBe(400);
  expect((await post(token, hello)).status).toBe(200);
  expect((await admin({ action: "revoke", id })).ok).toBeTrue();
  expect((await post(token, hello)).status).toBe(401);
});

test("tool discovery hides writes and unrelated workflows, malformed and unauthorized calls never reach a device", async () => {
  const { a, b, issue, post, call } = await setup();
  const { token } = await issue();
  expect(await (await post(token, { method: "tools/list" })).text()).not.toContain("workflows_submit_event");
  const list = JSON.stringify(await call(token, "list"));
  expect(list).toContain(workflow);
  expect(list).not.toContain(other);
  expect(list).not.toContain("Hidden");
  expect((await call(token, "describe", { workflow: other })).isError).toBeTrue();
  expect((await call(token, "list_tasks", { workflow, limit: 101 })).isError).toBeTrue();
  expect((await call(token, "get_task", { workflow, task: "t", machine: "other" })).isError).toBeTrue();
  expect(a.sent.concat(b.sent)).toEqual([]);
});

const submit = { workflow: other, requestId: "same", event: "example", fields: { x: true } };
test("exact machine-qualified routing, result ownership, submission scopes and request correlation", async () => {
  const { hub, a, b, issue, call } = await setup();
  const { token, id } = await issue("approval", [workflow, other]);
  expect((await call(token, "submit_event", submit)).isError).toBeTrue();
  expect((await call(token, "submit_event", { ...submit, direct: true })).isError).toBeTrue();
  const pending = call(token, "submit_event", { ...submit, approval: "decision" });
  await Bun.sleep(10);
  expect(a.sent).toEqual([]);
  expect(b.sent).toHaveLength(1);
  const sent = b.sent[0];
  expect(sent).toEqual({
    type: "workflowRequest", id: expect.any(String), clientId: id, workflow: other, operation: "submitEvent",
    args: { event: submit.event, fields: submit.fields, requestId: submit.requestId, approval: "decision" },
  });
  const ack = { type: "workflowResult", id: sent.id, ok: true, value: "done" };
  hub.receive(a.owner, { ...ack, value: "wrong" });
  hub.receive({ ...b.owner, connection: "new" }, { ...ack, value: "stale" });
  hub.receive(b.owner, ack);
  expect(JSON.stringify(await pending)).toContain("done");
  const direct = await issue("direct", [other]);
  const again = call(direct.token, "submit_event", submit);
  await Bun.sleep(10);
  expect(b.sent[1].direct).toBeTrue();
  expect(b.sent[1].clientId).toBe(direct.id);
  hub.receive(b.owner, { ...ack, id: b.sent[1].id, ok: false, error: "declined" });
  expect((await again).isError).toBeTrue();
});

test("refuses duplicate connections, lost replies, revoked credentials and forged workflow advertisements", async () => {
  const { hub, a, b, issue, call, connect, db } = await setup();
  const { token } = await issue("read", [workflow, other]);
  expect((await call(token, "describe", { workflow })).isError).toBeTrue();
  expect(a.sent.length).toBe(1);
  const pending = call(token, "get_task", { workflow, task: "t" });
  await Bun.sleep(10);
  db.query("DELETE FROM device_tokens WHERE machine=?").run(machine);
  hub.receive(a.owner, { type: "workflowResult", id: a.sent[1].id, ok: true, value: "should not reach user" });
  expect((await pending).isError).toBeTrue();
  expect((await call(token, "describe", { workflow })).isError).toBeTrue();
  expect(a.sent.length).toBe(2);
  hub.receive(b.owner, { type: "workflowCatalog", workflows: [{ id: workflow, name: "Inbox", description: "forged" }] });
  expect(JSON.stringify(await call(token, "list"))).not.toContain("forged");
  connect("other");
  expect((await call(token, "describe", { workflow: other })).isError).toBeTrue();
  expect(b.sent).toEqual([]);
});

test("hyphenated names resolve solely through the catalog and collisions fail closed", async () => {
  const { hub, a, issue, call, connect } = await setup();
  const { token } = await issue();
  const overlapping = connect("computer");
  hub.receive(overlapping.owner, { type: "workflowCatalog", workflows: [
    { name: "1 Inbox", id: "computer-1-inbox", description: "ambiguous" },
  ] });
  expect((await call(token, "describe", { workflow })).isError).toBeTrue();
  expect(JSON.stringify(await call(token, "list"))).not.toContain(workflow);
  expect(a.sent.concat(overlapping.sent)).toEqual([]);
  hub.disconnected(overlapping.owner);
  expect(JSON.stringify(await call(token, "list"))).toContain(workflow);
});

test("rejects invalid new machine names but accepts earlier registered machines for sync only", async () => {
  const { DB, connect, admin } = await setup();
  const open = (machine: string) => createSignInRequest(new Request(host, { method: "POST", body: JSON.stringify({ machine }) }),
    { DB: { ...DB, batch: async () => [] } } as never);
  for (const name of ["A", "-two", "test--id", "test-", "one/two", "one two"]) expect((await open(name)).status).toBe(400);
  const old = connect("Legacy");
  expect((await open("Legacy")).status).toBe(200);
  expect((await open("m-2")).status).toBe(200);
  expect(await (await admin()).text()).not.toContain(old.owner.machine);
});

test("a disconnected request cannot complete on a replacement device or a revoked client", async () => {
  const { a, hub, issue, admin, connect, call } = await setup();
  const { id, token } = await issue();
  const pending = call(token, "describe", { workflow });
  await Bun.sleep(10);
  await admin({ action: "revoke", id });
  hub.receive(a.owner, { type: "workflowResult", id: a.sent[0].id, ok: true, value: "private" });
  expect((await pending).isError).toBeTrue();
  const next = await issue();
  const disconnected = call(next.token, "describe", { workflow });
  await Bun.sleep(10);
  a.readyState = 3;
  hub.disconnected(a.owner);
  expect((await disconnected).isError).toBeTrue();
  const replacement = connect(machine, "replacement");
  expect((await call(next.token, "describe", { workflow })).isError).toBeTrue();
  expect(replacement.sent).toHaveLength(0);
});
