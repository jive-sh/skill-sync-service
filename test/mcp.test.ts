import { expect, test } from "bun:test";
import { activity, groupedActivity } from "./activity-fixture";
import { WorkflowHub } from "../src/mcp";
import { renameMachine } from "../src/machines";
import { sha256Hex } from "../src/util";
import { d1, migratedDatabase, storageSql } from "./d1";

const host = "https://skill-sync.example";
const machine = "computer-1";
const workflow = "computer-1.inbox";
const other = "other.inbox";
const headers = { "content-type": "application/json", accept: "application/json, text/event-stream" };
const hello = { method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "fixture", version: "1" } } };

/** A machine key for an ID in these tests: any 43 base64url characters, derived from the ID so each machine has its own. */
const keyOf = (id: string) => (id.replace(/[^a-z0-9]/g, "") + "K".repeat(43)).slice(0, 43);

async function setup(input: Parameters<typeof migratedDatabase>[0] = {}) {
  const db = migratedDatabase(input);
  const DB = d1(db);
  const connections: ReturnType<typeof socket>[] = [];
  const ctx = {
    storage: { sql: storageSql(db) },
    getWebSockets: (tag: string) => connections.filter(s => tag === "daemon" || tag === "machine:" + s.owner.machineKey),
  };
  const hub = new WorkflowHub(ctx as never, { DB } as never, 100);
  function socket(machineKey: string, deviceHash: string) {
    const owner = { kind: "daemon" as const, machineKey, deviceHash, connection: crypto.randomUUID() };
    const sent: any[] = [];
    let sentNext = Promise.withResolvers<void>();
    const s = {
      owner, readyState: 1, sent,
      deserializeAttachment: () => owner,
      async waitForMessages(count: number) {
        while (sent.length < count) await sentNext.promise;
      },
      send: (message: string) => {
        sent.push(JSON.parse(message));
        sentNext.resolve();
        sentNext = Promise.withResolvers<void>();
      },
    };
    return s;
  }
  /** Signs in the machine `id` (once) and connects its daemon, which advertises `workflows` by name. */
  function connect(id: string, hash = id + "-hash", workflows = ["Inbox", "Hidden"]) {
    db.query("INSERT OR IGNORE INTO machines(key,id,created_at) VALUES(?,?,0)").run(keyOf(id), id);
    db.query("INSERT OR IGNORE INTO device_tokens(token_hash,machine_key,created_at) VALUES(?,?,0)").run(hash, keyOf(id));
    const s = socket(keyOf(id), hash);
    connections.push(s);
    hub.receive(s.owner, { type: "workflowCatalog", workflows: workflows.map(w => ({
      workflow: w.toLowerCase().replace(/[^a-z0-9]+/g, "-"), name: w, description: "private " + w,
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
  expect(db.query("SELECT COUNT(*) AS n FROM mcp_client_workflows").get()).toEqual({ n: 0 });
});

test("a client's workflows are stored by machine key and workflow, and shown by machine ID", async () => {
  const { admin, issue, db } = await setup();
  const { id } = await issue("read", [workflow, other]);
  expect(db.query("SELECT machine_key, workflow FROM mcp_client_workflows WHERE client_id=? ORDER BY workflow, machine_key").all(id))
    .toEqual([{ machine_key: keyOf(machine), workflow: "inbox" }, { machine_key: keyOf("other"), workflow: "inbox" }]);
  const page = await (await admin()).json() as { workflows: { id: string }[]; clients: { workflows: string[] }[] };
  expect(page.workflows.map(w => w.id).sort()).toEqual([workflow, "computer-1.hidden", other, "other.hidden"].sort());
  expect(page.clients[0]!.workflows).toEqual([workflow, other]);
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
  expect((await call(token, "describe", { workflow: "computer-1-inbox" })).isError).toBeTrue();
  expect((await call(token, "list_tasks", { workflow, limit: 101 })).isError).toBeTrue();
  expect((await call(token, "get_task", { workflow, task: "t", machine: "other" })).isError).toBeTrue();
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
  const sent = b.sent[0];
  expect(sent).toEqual({
    type: "workflowRequest", id: expect.any(String), clientId: id, workflow: "inbox", operation: "submitEvent",
    args: { event: submit.event, fields: submit.fields, requestId: submit.requestId }, direct: true,
  });
  const ack = { type: "workflowResult", id: sent.id, ok: true, value: "done" };
  hub.receive(a.owner, { ...ack, value: "wrong" });
  hub.receive({ ...b.owner, connection: "new" }, { ...ack, value: "stale" });
  hub.receive(b.owner, ack);
  expect(JSON.stringify(await pending)).toContain("done");
  const again = call(token, "submit_event", submit);
  await b.waitForMessages(2);
  hub.receive(b.owner, { ...ack, id: b.sent[1].id, ok: false, error: "declined" });
  expect((await again).isError).toBeTrue();
});

test("only a client with direct access submits, and no access level takes an approval", async () => {
  const { a, b, admin, issue, call } = await setup();
  expect((await admin({ action: "issue", name: "demo", access: "approval", workflows: [other] })).status).toBe(400);
  const reader = await issue("read", [other]);
  const direct = await issue("direct", [other]);
  for (const attempt of [
    { token: reader.token, args: submit },
    { token: reader.token, args: { ...submit, direct: true } },
    { token: direct.token, args: { ...submit, approval: "decision" } },
  ]) expect((await call(attempt.token, "submit_event", attempt.args)).isError).toBeTrue();
  expect(a.sent.concat(b.sent)).toEqual([]);
});

test("a client from when submissions took an approval still reads its workflows, and can no longer submit", async () => {
  const token = "ssmcp_" + "a".repeat(64);
  const { b, admin, post, call } = await setup({ before: { migration: "0004_remove_mcp_approval.sql", sql: `
    INSERT INTO machines(key,id,created_at) VALUES('${keyOf("other")}','other',0);
    INSERT INTO mcp_clients(id,token_hash,name,access,created_at) VALUES('old','${await sha256Hex(token)}','demo','approval',0);
    INSERT INTO mcp_client_workflows(client_id,machine_key,workflow,device_hash) VALUES('old','${keyOf("other")}','inbox','other-hash');
  ` } });
  expect((await (await admin()).json() as { clients: unknown[] }).clients).toEqual([{ id: "old", name: "demo", access: "read", created_at: 0, workflows: [other] }]);
  expect(JSON.stringify(await call(token, "list"))).toContain(other);
  expect(await (await post(token, { method: "tools/list" })).text()).not.toContain("workflows_submit_event");
  expect((await call(token, "submit_event", { ...submit, approval: "decision" })).isError).toBeTrue();
  expect(b.sent).toEqual([]);
});

test("hyphens in machine IDs and workflows cannot collide: each ID names one machine and one workflow", async () => {
  const { hub, connect, issue, call } = await setup();
  const alexPr = connect("alex-pr", undefined, ["Watch"]);
  const alex = connect("alex", undefined, ["PR Watch"]);
  const { token } = await issue("read", ["alex-pr.watch", "alex.pr-watch"]);
  const first = call(token, "describe", { workflow: "alex-pr.watch" });
  const second = call(token, "describe", { workflow: "alex.pr-watch" });
  await Promise.all([alexPr.waitForMessages(1), alex.waitForMessages(1)]);
  expect(alexPr.sent.map(m => m.workflow)).toEqual(["watch"]);
  expect(alex.sent.map(m => m.workflow)).toEqual(["pr-watch"]);
  hub.receive(alexPr.owner, { type: "workflowResult", id: alexPr.sent[0].id, ok: true, value: "a" });
  hub.receive(alex.owner, { type: "workflowResult", id: alex.sent[0].id, ok: true, value: "b" });
  expect((await first).content[0].text).toBe('"a"');
  expect((await second).content[0].text).toBe('"b"');
});

test("renaming a machine keeps every client's workflows, now under the new ID, and the old ID stops routing", async () => {
  const { a, issue, call, DB, db } = await setup();
  const { token, id } = await issue("read", [workflow]);
  expect(await renameMachine({ DB } as never, { key: keyOf(machine), id: "panda" })).toEqual({});
  expect(db.query("SELECT machine_key, workflow FROM mcp_client_workflows WHERE client_id=?").all(id))
    .toEqual([{ machine_key: keyOf(machine), workflow: "inbox" }]);
  expect(JSON.stringify(await call(token, "list"))).toContain("panda.inbox");
  expect((await call(token, "describe", { workflow })).isError).toBeTrue();
  expect(a.sent).toEqual([]);
  void call(token, "describe", { workflow: "panda.inbox" });
  await a.waitForMessages(1);
  expect(a.sent.map(m => m.workflow)).toEqual(["inbox"]);
});

test("refuses duplicate connections, lost replies, revoked credentials and catalogues whose slugs are not their names", async () => {
  const { hub, a, b, issue, call, connect, db } = await setup();
  const { token } = await issue("read", [workflow, other]);
  expect((await call(token, "describe", { workflow })).isError).toBeTrue();
  expect(a.sent.length).toBe(1);
  const pending = call(token, "get_task", { workflow, task: "t" });
  await a.waitForMessages(2);
  db.query("DELETE FROM device_tokens WHERE machine_key=?").run(keyOf(machine));
  hub.receive(a.owner, { type: "workflowResult", id: a.sent[1].id, ok: true, value: "should not reach user" });
  expect((await pending).isError).toBeTrue();
  expect((await call(token, "describe", { workflow })).isError).toBeTrue();
  expect(a.sent.length).toBe(2);
  hub.receive(b.owner, { type: "workflowCatalog", workflows: [{ workflow: "inbox", name: "Something else", description: "forged" }] });
  expect(JSON.stringify(await call(token, "list"))).not.toContain(other);
  connect("other");
  expect((await call(token, "describe", { workflow: other })).isError).toBeTrue();
  expect(b.sent).toEqual([]);
});

test("a disconnected request cannot complete on a replacement device or a revoked client", async () => {
  const { a, hub, issue, admin, connect, call } = await setup();
  const { id, token } = await issue();
  const pending = call(token, "describe", { workflow });
  await a.waitForMessages(1);
  await admin({ action: "revoke", id });
  hub.receive(a.owner, { type: "workflowResult", id: a.sent[0].id, ok: true, value: "private" });
  expect((await pending).isError).toBeTrue();
  const next = await issue();
  const disconnected = call(next.token, "describe", { workflow });
  await a.waitForMessages(2);
  a.readyState = 3;
  hub.disconnected(a.owner);
  expect((await disconnected).isError).toBeTrue();
  const replacement = connect(machine, "replacement");
  expect((await call(next.token, "describe", { workflow })).isError).toBeTrue();
  expect(replacement.sent).toHaveLength(0);
});

test("diagrams belong only to the signed-in dashboard and the computer's current connection", async () => {
  const { hub, a, admin, db, connect } = await setup();
  const graphs = [{ name: "Read mailbox", description: "Private diagram", steps: [
    { name: "Read", description: "Read the mailbox", kind: "code", workflow: null },
  ], edges: [{ from: "run starts", to: "Read", when: "on arrival" }] }];
  const report = { type: "workflowCatalog", workflows: [{ workflow: "inbox", name: "Inbox", description: "" }], graphs };
  const get = (id = machine, cookie = "opaque", method = "GET") => hub.dashboard(new Request(host + "/dashboard/workflows?machine=" + id, {
    method, headers: { cookie: "skill_sync_session=" + cookie, origin: host },
  }));
  hub.receive(a.owner, report);
  expect((await get(machine, "wrong")).status).toBe(401);
  expect((await get(machine, "opaque", "POST")).status).toBe(405);
  expect((await get("")).status).toBe(400);
  expect((await get()).headers.get("cache-control")).toBe("no-store");
  expect(await (await get()).json()).toEqual({ graphs });
  expect(await (await get("other")).json()).toEqual({ graphs: null });
  expect(await (await admin()).text()).not.toContain("Private diagram");
  hub.receive(a.owner, { ...report, graphs: [{ ...graphs[0], task: "not public" }] });
  expect(await (await get()).json()).toEqual({ graphs: null });
  expect(await (await admin()).text()).toContain(workflow);
  hub.receive(a.owner, report);
  hub.receive(a.owner, { type: "workflowCatalog", workflows: [] });
  expect(await (await get()).json()).toEqual({ graphs: null });
  hub.receive(a.owner, report);
  db.query("DELETE FROM device_tokens WHERE token_hash=?").run(a.owner.deviceHash);
  expect(await (await get()).json()).toEqual({ graphs: null });
  const replacement = connect(machine, "new");
  hub.receive(replacement.owner, report);
  expect(await (await get()).json()).toEqual({ graphs: null });
  a.readyState = 3;
  hub.disconnected(a.owner);
  expect(await (await get()).json()).toEqual({ graphs });
  hub.disconnected(replacement.owner);
  expect(await (await get()).json()).toEqual({ graphs: null });
});

const report = {
  type: "workflowCatalog", workflows: [], workflowActivity: true,
  graphs: [{ name: "Watch", description: "", steps: [{ name: "Find", kind: "code", description: "", workflow: null }], edges: [] }],
};
const inspect = (hub: WorkflowHub, name = "Watch") => hub.dashboard(new Request(
  host + "/dashboard/workflows?machine=" + machine + "&workflow=" + encodeURIComponent(name),
  { headers: { cookie: "skill_sync_session=opaque" } },
));

test.each([
  { version: "legacy", snapshot: activity }, { version: "grouped", snapshot: groupedActivity },
])("only the chosen connection can supply $version activity, never MCP or a different daemon", async ({ snapshot }) => {
  const { a, b, hub, db } = await setup();
  hub.receive(a.owner, { ...report, workflowActivity: undefined });
  expect((await inspect(hub)).status).toBe(404);
  hub.receive(a.owner, report);
  expect((await inspect(hub, "Hidden")).status).toBe(404);
  expect(a.sent).toHaveLength(0);
  const pending = inspect(hub);
  await a.waitForMessages(1);
  const { id } = a.sent[0];
  expect(a.sent[0]).toEqual({ type: "workflowActivityRequest", id, workflow: "Watch" });
  expect(b.sent).toHaveLength(0);
  hub.receive(a.owner, { type: "workflowResult", id, ok: true, value: "private" });
  hub.receive(b.owner, { type: "workflowActivityUnavailable", id });
  hub.receive(b.owner, { type: "workflowActivity", id, ...snapshot, workflow: { ...snapshot.workflow, title: "Other computer" } });
  hub.receive(a.owner, { type: "workflowActivity", id, ...snapshot });
  const response = await pending;
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(await response.json()).toEqual(snapshot);
  expect(db.serialize().includes(Buffer.from("Task 37"))).toBeFalse();
  expect(db.serialize().includes(Buffer.from("Studio"))).toBeFalse();
});

test("rejects unadvertised data, oversized UTF-8 responses, wrong workflows and unavailable activity", async () => {
  const { a, hub } = await setup();
  hub.receive(a.owner, report);
  for (const payload of [
    { ...groupedActivity, runtime: { ...groupedActivity.runtime, modelGroups: {
      writing: { active: 0, choices: groupedActivity.runtime.modelGroups.writing.choices.map(choice =>
        ({ ...choice, connectionId: "private" })) },
    } } },
    { ...activity, workflow: { ...activity.workflow, id: "Inbox" } },
    { ...activity, workflow: { ...activity.workflow, steps: [{ ...activity.workflow.steps[0], credential: "private" }] } },
    { ...activity, runtime: { ...activity.runtime, workflow: { ...activity.runtime.workflow, running: [
      { id: "1", title: "Task 1", since: 1, details: "private" },
    ] } } },
    { ...activity, workflow: { ...activity.workflow, steps: [{ ...activity.workflow.steps[0], description: "🦊".repeat(16384) }] } },
    { type: "workflowActivityUnavailable" },
  ]) {
    const pending = inspect(hub);
    await a.waitForMessages(a.sent.length + 1);
    hub.receive(a.owner, { type: "workflowActivity", id: a.sent.at(-1).id, ...payload });
    const response = await pending;
    expect(response.status).toBe(503);
    expect(await response.json()).toBeNull();
  }
});

test.each(["device", "session", "catalogue", "disconnected"])("activity cannot outlive its %s", async change => {
  const { a, hub, db } = await setup();
  hub.receive(a.owner, report);
  const pending = inspect(hub);
  await a.waitForMessages(1);
  if (change === "device") db.query("DELETE FROM device_tokens").run();
  if (change === "session") db.query("DELETE FROM sessions").run();
  if (change === "catalogue") hub.receive(a.owner, { ...report, graphs: [] });
  if (change === "disconnected") hub.disconnected(a.owner);
  hub.receive(a.owner, { type: "workflowActivity", id: a.sent[0].id, ...groupedActivity });
  const response = await pending;
  expect(response.ok).toBeFalse();
  expect(await response.json()).toBeNull();
});
