import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { CfWorkerJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/cfworker";
import { SUPPORTED_PROTOCOL_VERSIONS } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import type { Env } from "./env";
import type { Attachment } from "./hub";
import { machineId } from "./machine-id";
import { hasSession, randomToken } from "./session";
import { sha256Hex } from "./util";

type Device = Extract<Attachment, { kind: "daemon" }>;
const id = z.string().min(1).max(256);
const workflow = z.string().min(1).max(512).regex(machineId);
const catalog = z.array(z.object({ id: workflow, name: id, description: z.string() })).max(256);
type Entry = z.infer<typeof catalog>[number];
const access = z.enum(["read", "approval", "direct"]);
const edit = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("revoke"), id: z.uuid() }),
  z.strictObject({ action: z.literal("issue"), name: z.string().trim().min(1).max(80), access,
    workflows: z.array(workflow).min(1).max(128) }),
]);
type Grant = { id: string; access: z.infer<typeof access>; bindings: string };
type Binding = { id: string; machine: string; deviceHash: string };
type Operation = "describe" | "listTasks" | "getTask" | "submitEvent";
const bytes = new TextEncoder();
const maxSize = 64 * 1024;
const envelope = <T>(value: T, status = 200) => Response.json(value, { status, headers: { "cache-control": "no-store" } });
const failed = (error: string) => ({ ok: false as const, error });
const success = (value: unknown) => ({ ok: true as const, value });
type Result = ReturnType<typeof success | typeof failed>;
const interrupted = "Workflow response not confirmed. For a submission, retry with the same requestId and unchanged fields.";
const unavailable = "Workflow unavailable or outside this client's access.";
const read = { readOnlyHint: true };
const asToolResult = (result: Result) => ({
  content: [{ type: "text" as const, text: result.ok ? JSON.stringify(result.value) : result.error }],
  isError: !result.ok,
});

/** One instance per Hub. A catalogue survives hibernation, but is usable only for its own open socket.
 * A pending HTTP request pins the object until the reply, disconnect, or deadline. Never replay a write here. */
export class WorkflowHub {
  private readonly pending = new Map<string, { connection: string; finish(result: Result): void }>();

  constructor(private readonly ctx: DurableObjectState, private readonly env: Env, private readonly timeout = 25000) {
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS workflow_catalogs (connection TEXT PRIMARY KEY, entries TEXT NOT NULL)");
  }

  receive(device: Device, message: unknown) {
    if (!message || typeof message !== "object" || !("type" in message)) return false;
    if (message.type === "workflowCatalog") {
      const parsed = catalog.safeParse("workflows" in message && bytes.encode(JSON.stringify(message)).length <= maxSize ? message.workflows : undefined);
      const entries = parsed.success ? parsed.data : [];
      const valid = machineId.test(device.machine) && new Set(entries.map(e => e.id)).size === entries.length &&
        entries.every(e => e.id === device.machine + "-" + e.name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, ""));
      this.ctx.storage.sql.exec("INSERT OR REPLACE INTO workflow_catalogs VALUES(?,?)", device.connection,
        valid ? JSON.stringify(entries) : "[]");
      return true;
    }
    if (message.type !== "workflowResult" || !("id" in message) || typeof message.id !== "string") return false;
    const waiting = this.pending.get(message.id);
    if (waiting?.connection !== device.connection) return true;
    if (bytes.encode(JSON.stringify(message)).length > maxSize) { waiting.finish(failed(interrupted)); return true; }
    if ("ok" in message && message.ok === true && "value" in message) waiting.finish(success(message.value));
    else waiting.finish(failed("error" in message && typeof message.error === "string" ? message.error : interrupted));
    return true;
  }

  disconnected(device: Device) {
    this.ctx.storage.sql.exec("DELETE FROM workflow_catalogs WHERE connection=?", device.connection);
    for (const item of this.pending.values()) if (item.connection === device.connection) item.finish(failed(interrupted));
  }

  private online() {
    const machines = Map.groupBy(this.ctx.getWebSockets("daemon").filter(ws => ws.readyState === 1),
      ws => (ws.deserializeAttachment() as Device).machine);
    return [...machines.values()].flatMap(sockets => {
      if (sockets.length !== 1) return [];
      const socket = sockets[0]!;
      const device = socket.deserializeAttachment() as Device;
      const row = this.ctx.storage.sql.exec<{ entries: string }>("SELECT entries FROM workflow_catalogs WHERE connection=?", device.connection).toArray()[0];
      const entries: Entry[] = row ? JSON.parse(row.entries) : [];
      return entries.map(entry => ({ socket, device, entry }));
    });
  }

  /** Recheck device sign-ins even for authenticated WebSockets, which can outlive logout. */
  private async routes(grant?: Grant) {
    // Check the grant here too: a client may have been revoked while its HTTP body was arriving.
    const { results } = await this.env.DB.prepare(
      "SELECT machine, token_hash FROM device_tokens WHERE ?1 IS NULL OR EXISTS(SELECT 1 FROM mcp_clients WHERE id=?1)",
    ).bind(grant?.id ?? null).all<{ machine: string; token_hash: string }>();
    const bindings: Binding[] | undefined = grant && JSON.parse(grant.bindings);
    const live = this.online().filter(({ device }) =>
      results.some(d => d.machine === device.machine && d.token_hash === device.deviceHash));
    // "one-two" / "three" and "one" / "two-three" would both advertise "one-two-three".
    // Only an exact, unique catalogue binding can receive a request. Never split an id to reconstruct its owner.
    return [...Map.groupBy(live, r => r.entry.id).values()].flatMap(routes => routes.length === 1 ? routes : [])
      .filter(({ device, entry }) => !bindings ||
        bindings.some(b => b.id === entry.id && b.machine === device.machine && b.deviceHash === device.deviceHash));
  }

  async dashboard(request: Request) {
    if (request.method !== "GET" && request.headers.get("origin") !== new URL(request.url).origin) return envelope({ error: "Invalid origin" }, 403);
    if (!(await hasSession(request, this.env))) return envelope({ error: "Sign in again" }, 401);
    const db = this.env.DB;
    if (request.method === "GET") {
      const { results } = await db.prepare("SELECT id,name,access,bindings,created_at FROM mcp_clients ORDER BY created_at DESC").bind().all<Grant & { name: string; created_at: number }>();
      return envelope({
        workflows: (await this.routes()).map(r => r.entry),
        clients: results.map(({ bindings, ...client }) => ({ ...client, workflows: (JSON.parse(bindings) as Binding[]).map(b => b.id) })),
      });
    }
    if (request.method !== "POST" || request.headers.get("content-type")?.split(";")[0] !== "application/json") return envelope({ error: "Expected JSON" }, 400);
    if (Number(request.headers.get("content-length")) > maxSize) return envelope({ error: "Request too large" }, 413);
    const action = edit.safeParse(await request.json().catch(() => null));
    if (!action.success) return envelope({ error: "Choose a client name, access level and workflows" }, 400);
    const data = action.data;
    if (data.action === "revoke") {
      await db.prepare("DELETE FROM mcp_clients WHERE id=?").bind(data.id).run();
      return envelope({ revoked: data.id });
    }
    const routes = await this.routes();
    const bindings: Binding[] = [];
    for (const selected of new Set(data.workflows)) {
      const target = routes.find(r => r.entry.id === selected);
      if (!target) return envelope({ error: "A selected workflow is unavailable. Refresh the page." }, 400);
      bindings.push({ id: selected, machine: target.device.machine, deviceHash: target.device.deviceHash });
    }
    const token = "ssmcp_" + randomToken();
    const clientId = crypto.randomUUID();
    await db.prepare("INSERT INTO mcp_clients(id,token_hash,name,access,bindings,created_at) VALUES(?,?,?,?,?,?)")
      .bind(clientId, await sha256Hex(token), data.name, data.access, JSON.stringify(bindings), Date.now()).run();
    return envelope({ id: clientId, token }, 201);
  }

  private async call(grant: Grant, operation: Operation, input: { workflow: string } & Record<string, unknown>): Promise<Result> {
    const { workflow, ...args } = input;
    const target = (await this.routes(grant)).find(r => r.entry.id === workflow);
    if (!target) return failed(unavailable);
    const direct = operation === "submitEvent" && grant.access === "direct";
    if (operation === "submitEvent" && !direct && (grant.access !== "approval" || !args.approval)) return failed("Approval required.");
    const request = crypto.randomUUID();
    const message = JSON.stringify({ type: "workflowRequest", id: request, workflow, operation, args, clientId: grant.id, ...(direct && { direct }) });
    if (bytes.encode(message).length > maxSize) return failed("Workflow request too large.");
    if (this.pending.size >= 128) return failed("Busy. Please retry later.");
    const connection = target.device.connection;
    const result = await new Promise<Result>(resolve => {
      const finish = (reply: Result) => {
        clearTimeout(timer);
        this.pending.delete(request);
        resolve(reply);
      };
      const timer = setTimeout(() => finish(failed(interrupted)), this.timeout);
      this.pending.set(request, { connection, finish });
      try { target.socket.send(message); } catch { finish(failed(interrupted)); }
    });
    // Never release a pending response to a revoked client or from a retired device.
    if (!(await this.routes(grant)).some(r => r.device.connection === connection && r.entry.id === workflow)) {
      return failed(interrupted);
    }
    return result;
  }

  async mcp(request: Request) {
    const origin = request.headers.get("origin");
    if (origin !== null && origin !== new URL(request.url).origin) return new Response(null, { status: 403 });
    const bearer = /^Bearer (ssmcp_[0-9a-f]{64})$/i.exec(request.headers.get("authorization") ?? "");
    const grant = bearer && await this.env.DB.prepare("SELECT id,access,bindings FROM mcp_clients WHERE token_hash=?")
      .bind(await sha256Hex(bearer[1]!)).first<Grant>();
    if (!grant) return new Response(null, { status: 401, headers: { "www-authenticate": 'Bearer realm="skill-sync"' } });
    if (request.method !== "POST") return new Response(null, { status: 405, headers: { allow: "POST" } });
    const version = request.headers.get("mcp-protocol-version");
    if (version !== null && !SUPPORTED_PROTOCOL_VERSIONS.includes(version)) return envelope({ error: "Unsupported MCP version" }, 400);

    const server = new McpServer({ name: "skill-sync", version: "1.0.0" }, { jsonSchemaValidator: new CfWorkerJsonSchemaValidator() });
    const invoke = async (op: Operation, args: { workflow: string } & Record<string, unknown>) => {
      try { return asToolResult(await this.call(grant, op, args)); }
      catch { return asToolResult(failed(interrupted)); }
    };
    server.registerTool("workflows_list", {
      description: "List available workflows. Use each exact machine-qualified id as workflow.", annotations: read, inputSchema: z.strictObject({}),
    }, async () => {
      try { return asToolResult(success((await this.routes(grant)).map(r => r.entry))); }
      catch { return asToolResult(failed(unavailable)); }
    });
    server.registerTool("workflows_describe", {
      description: "Read a workflow's description and event schemas.", annotations: read, inputSchema: z.strictObject({ workflow }),
    }, args => invoke("describe", args));
    server.registerTool("workflows_list_tasks", {
      description: "List tasks of a workflow.", annotations: read, inputSchema: z.strictObject({ workflow, limit: z.int().min(1).max(100).optional() }),
    }, args => invoke("listTasks", args));
    server.registerTool("workflows_get_task", {
      description: "Read a workflow task.", annotations: read, inputSchema: z.strictObject({ workflow, task: id }),
    }, args => invoke("getTask", args));
    if (grant.access !== "read") server.registerTool("workflows_submit_event", {
      description: "Submit a workflow event. Reuse requestId and identical fields when retrying. Use the approval supplied for this action.",
      inputSchema: z.strictObject({ workflow, event: id, fields: z.record(z.string(), z.unknown()), requestId: id,
        approval: grant.access === "direct" ? id.optional() : id }),
    }, args => invoke("submitEvent", args));
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined, enableJsonResponse: true, maxRequestBodySize: maxSize,
    });
    await server.connect(transport);
    try {
      const response = await transport.handleRequest(request);
      response.headers.set("cache-control", "no-store");
      return response;
    } finally { await server.close(); }
  }
}
