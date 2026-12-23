import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { CfWorkerJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/cfworker";
import { SUPPORTED_PROTOCOL_VERSIONS } from "@modelcontextprotocol/sdk/types.js";
import { Option, Schema } from "effect";
import { z } from "zod";
import { formatWorkflowId, isWorkflowSlug, parseWorkflowId, slugOf } from "@jive-sh/skill-sync";
import { Query } from "effect-qb";
import { batch, deviceTokens, firstRow, machines, mcpClients, mcpClientWorkflows, rows, storageRows, workflowCatalogs, workflowDiagrams } from "./database";
import { decodeActivity } from "./workflow-activity";
import { workflowGraphs, type WorkflowGraph } from "./workflow-graphs";
import type { Env } from "./env";
import type { Attachment } from "./hub";
import { hasSession, randomToken } from "./session";
import { sha256Hex } from "./util";

type Device = Extract<Attachment, { kind: "daemon" }>;
const id = z.string().min(1).max(256);
/** A workflow as clients name it: `<machine ID>.<workflow slug>` (`parseWorkflowId`). */
const workflow = z.string().min(3).max(200).refine((value) => parseWorkflowId(value) !== undefined, "Expected <machine ID>.<workflow>");
const catalog = z.array(z.object({ workflow: z.string().refine(isWorkflowSlug), name: id, description: z.string() })).max(256);
type Entry = z.infer<typeof catalog>[number];
const access = z.enum(["read", "direct"]);
const edit = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("revoke"), id: z.uuid() }),
  z.strictObject({ action: z.literal("issue"), name: z.string().trim().min(1).max(80), access,
    workflows: z.array(workflow).min(1).max(128) }),
]);
type Grant = { id: string; access: z.infer<typeof access> };
const isAccess = Schema.is(Schema.Literals(["read", "direct"]));
/** A client's workflow, stored by machine key: a rename of the machine changes the ID shown, never the binding. */
type Binding = { machine_key: string; workflow: string; device_hash: string };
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
  private readonly pending = new Map<string, { connection: string; activity?: string; finish(result: Result): void }>();

  constructor(private readonly ctx: DurableObjectState, private readonly env: Env, private readonly timeout = 25000) {
    storageRows(ctx.storage.sql, Query.createTable(workflowCatalogs, { ifNotExists: true }));
    storageRows(ctx.storage.sql, Query.createTable(workflowDiagrams, { ifNotExists: true }));
  }

  receive(device: Device, message: unknown) {
    if (!message || typeof message !== "object" || !("type" in message)) return false;
    if (message.type === "workflowCatalog") {
      const parsed = catalog.safeParse("workflows" in message && bytes.encode(JSON.stringify(message)).length <= maxSize ? message.workflows : undefined);
      const entries = parsed.success ? parsed.data : [];
      const diagrams = workflowGraphs.safeParse(parsed.success && "graphs" in message ? message.graphs : undefined);
      // Even an older or invalid report replaces the last one. Never show obsolete steps after a reload.
      storageRows(this.ctx.storage.sql, Query.upsert(workflowDiagrams,
        { connection: device.connection, graphs: JSON.stringify(!diagrams.success ? null
          : "workflowActivity" in message && message.workflowActivity === true
            ? { graphs: diagrams.data, workflowActivity: true } : diagrams.data) },
        ["connection"], { graphs: Query.excluded(workflowDiagrams.graphs) }));
      const valid = new Set(entries.map(e => e.workflow)).size === entries.length && entries.every(e => e.workflow === slugOf(e.name));
      storageRows(this.ctx.storage.sql, Query.upsert(workflowCatalogs, { connection: device.connection, entries: valid ? JSON.stringify(entries) : "[]" },
        ["connection"], { entries: Query.excluded(workflowCatalogs.entries) }));
      return true;
    }
    const activity = message.type === "workflowActivity" || message.type === "workflowActivityUnavailable";
    if ((!activity && message.type !== "workflowResult") || !("id" in message) || typeof message.id !== "string") return false;
    const waiting = this.pending.get(message.id);
    if (waiting?.connection !== device.connection || activity !== (waiting.activity !== undefined)) return true;
    if (bytes.encode(JSON.stringify(message)).length > maxSize) { waiting.finish(failed(interrupted)); return true; }
    if (activity) {
      const reply = message.type === "workflowActivity" && "workflow" in message && "runtime" in message
        ? decodeActivity({ workflow: message.workflow, runtime: message.runtime }) : Option.none();
      waiting.finish(Option.isSome(reply) && reply.value.workflow.id === waiting.activity ? success(reply.value) : failed(unavailable));
      return true;
    }
    if ("ok" in message && message.ok === true && "value" in message) waiting.finish(success(message.value));
    else waiting.finish(failed("error" in message && typeof message.error === "string" ? message.error : interrupted));
    return true;
  }

  disconnected(device: Device) {
    storageRows(this.ctx.storage.sql, Query.delete(workflowDiagrams).pipe(Query.where(Query.eq(workflowDiagrams.connection, device.connection))));
    storageRows(this.ctx.storage.sql, Query.delete(workflowCatalogs).pipe(Query.where(Query.eq(workflowCatalogs.connection, device.connection))));
    for (const item of this.pending.values()) if (item.connection === device.connection) item.finish(failed(interrupted));
  }

  private connected() {
    const machines = Map.groupBy(this.ctx.getWebSockets("daemon").filter(ws => ws.readyState === 1),
      ws => (ws.deserializeAttachment() as Device).machineKey);
    return [...machines.values()].flatMap(sockets => {
      if (sockets.length !== 1) return [];
      const socket = sockets[0]!;
      const device = socket.deserializeAttachment() as Device;
      return [{ socket, device }];
    });
  }

  private online() {
    return this.connected().flatMap(({ socket, device }) => {
      const row = storageRows(this.ctx.storage.sql, Query.select({ entries: workflowCatalogs.entries }).pipe(
        Query.from(workflowCatalogs), Query.where(Query.eq(workflowCatalogs.connection, device.connection))))[0];
      const entries: Entry[] = row ? JSON.parse(row.entries) : [];
      return entries.map(entry => ({ socket, device, entry }));
    });
  }

  /** Recheck device sign-ins even for authenticated WebSockets, which can outlive logout. */
  private async routes(grant?: Grant) {
    // Check the grant here too: a client may have been revoked while its HTTP body was arriving.
    const signedIn = Query.select({ machine_key: deviceTokens.machine_key, token_hash: deviceTokens.token_hash, machine_id: machines.id }).pipe(
      Query.from(deviceTokens), Query.innerJoin(machines, Query.eq(machines.key, deviceTokens.machine_key)));
    const [tokens, bindings]: [ReadonlyArray<{ machine_key: string; token_hash: string; machine_id: string }>, ReadonlyArray<Binding> | undefined] = grant === undefined
      ? [await rows(this.env.DB, signedIn), undefined]
      : await Promise.all([
        rows(this.env.DB, signedIn.pipe(Query.where(Query.exists(Query.select({ id: mcpClients.id }).pipe(
          Query.from(mcpClients), Query.where(Query.eq(mcpClients.id, grant.id))))))),
        rows(this.env.DB, Query.select({
          machine_key: mcpClientWorkflows.machine_key, workflow: mcpClientWorkflows.workflow, device_hash: mcpClientWorkflows.device_hash,
        }).pipe(Query.from(mcpClientWorkflows), Query.where(Query.eq(mcpClientWorkflows.client_id, grant.id))))]);
    // A machine has one connection here (`online`) and a catalogue names each workflow once, so the key and slug pick one
    // daemon; the ID shown is the machine's ID now, looked up by key, so a rename never moves a request elsewhere.
    return this.online().flatMap(({ socket, device, entry }) => {
      const token = tokens.find(d => d.machine_key === device.machineKey && d.token_hash === device.deviceHash);
      if (token === undefined) return [];
      if (bindings && !bindings.some(b => b.machine_key === device.machineKey && b.workflow === entry.workflow && b.device_hash === device.deviceHash)) return [];
      const view = { id: formatWorkflowId({ machineId: token.machine_id, workflow: entry.workflow }), name: entry.name, description: entry.description };
      return [{ socket, device, entry, view }];
    });
  }

  private async diagramSource(machine: string) {
    const tokens = await rows(this.env.DB, Query.select({ key: machines.key, hash: deviceTokens.token_hash }).pipe(
      Query.from(machines), Query.innerJoin(deviceTokens, Query.eq(machines.key, deviceTokens.machine_key)),
      Query.where(Query.and(Query.eq(machines.id, machine), Query.eq(machines.needs_id, 0)))));
    const current = this.connected().find(({ device }) =>
      tokens.some(t => t.key === device.machineKey && t.hash === device.deviceHash));
    if (!current) return;
    const row = storageRows(this.ctx.storage.sql, Query.select({ graphs: workflowDiagrams.graphs }).pipe(
      Query.from(workflowDiagrams), Query.where(Query.eq(workflowDiagrams.connection, current.device.connection))))[0];
    // Connections can survive a deployment with a plain array from the previous hub.
    const stored: WorkflowGraph[] | null | { graphs: WorkflowGraph[]; workflowActivity: true } = row ? JSON.parse(row.graphs) : null;
    const catalog = stored === null || Array.isArray(stored) ? { graphs: stored } : stored;
    return { ...current, catalog, revision: row?.graphs };
  }

  async dashboard(request: Request) {
    if (request.method !== "GET" && request.headers.get("origin") !== new URL(request.url).origin) return envelope({ error: "Invalid origin" }, 403);
    if (!(await hasSession(request, this.env))) return envelope({ error: "Sign in again" }, 401);
    const db = this.env.DB;
    const url = new URL(request.url);
    if (url.pathname === "/dashboard/workflows") {
      if (request.method !== "GET") return envelope({ error: "Expected GET" }, 405);
      const machine = url.searchParams.get("machine");
      if (!machine) return envelope({ error: "Choose a computer" }, 400);
      const current = await this.diagramSource(machine);
      const name = url.searchParams.get("workflow");
      if (name === null) return envelope(current?.catalog ?? { graphs: null });
      if (!current || !("workflowActivity" in current.catalog) || !current.catalog.graphs.some(graph => graph.name === name)) {
        return envelope(null, 404);
      }
      const id = crypto.randomUUID();
      const message = JSON.stringify({ type: "workflowActivityRequest", id, workflow: name });
      const result = await this.exchange(current, id, message, name);
      if (!result.ok) return envelope(null, 503);
      // A logout, rename, reconnect or catalogue replacement can race the daemon's reply.
      const source = await this.diagramSource(machine);
      if (source?.device.connection !== current.device.connection || source.revision !== current.revision || !(await hasSession(request, this.env))) {
        return envelope(null, 403);
      }
      return envelope(result.value);
    }
    if (request.method === "GET") {
      const [clients, bound] = await Promise.all([
        rows(db, Query.select({ id: mcpClients.id, name: mcpClients.name, access: mcpClients.access, created_at: mcpClients.created_at }).pipe(
          Query.from(mcpClients), Query.orderBy(mcpClients.created_at, "desc"))),
        rows(db, Query.select({ client_id: mcpClientWorkflows.client_id, machine_id: machines.id, workflow: mcpClientWorkflows.workflow }).pipe(
          Query.from(mcpClientWorkflows), Query.innerJoin(machines, Query.eq(machines.key, mcpClientWorkflows.machine_key)),
          Query.where(Query.eq(machines.needs_id, 0)), Query.orderBy(machines.id), Query.orderBy(mcpClientWorkflows.workflow))),
      ]);
      const workflowsOf = Map.groupBy(bound, row => row.client_id);
      return envelope({
        workflows: (await this.routes()).map(r => r.view),
        clients: clients.map(client => ({
          ...client, workflows: (workflowsOf.get(client.id) ?? []).map(row => formatWorkflowId({ machineId: row.machine_id, workflow: row.workflow })),
        })),
      });
    }
    if (request.method !== "POST" || request.headers.get("content-type")?.split(";")[0] !== "application/json") return envelope({ error: "Expected JSON" }, 400);
    if (Number(request.headers.get("content-length")) > maxSize) return envelope({ error: "Request too large" }, 413);
    const action = edit.safeParse(await request.json().catch(() => null));
    if (!action.success) return envelope({ error: "Choose a client name, access level and workflows" }, 400);
    const data = action.data;
    if (data.action === "revoke") {
      await rows(db, Query.delete(mcpClients).pipe(Query.where(Query.eq(mcpClients.id, data.id))));
      return envelope({ revoked: data.id });
    }
    const routes = await this.routes();
    const bindings: Binding[] = [];
    for (const selected of new Set(data.workflows)) {
      // The ID a person picked names the machine by its ID; what is stored is the key it resolves to now.
      const target = routes.find(r => r.view.id === selected);
      if (!target) return envelope({ error: "A selected workflow is unavailable. Refresh the page." }, 400);
      bindings.push({ machine_key: target.device.machineKey, workflow: target.entry.workflow, device_hash: target.device.deviceHash });
    }
    const token = "ssmcp_" + randomToken();
    const clientId = crypto.randomUUID();
    await batch(db, [
      Query.insert(mcpClients, { id: clientId, token_hash: await sha256Hex(token), name: data.name, access: data.access, created_at: Date.now() }),
      ...bindings.map(b => Query.insert(mcpClientWorkflows, { client_id: clientId, machine_key: b.machine_key, workflow: b.workflow, device_hash: b.device_hash })),
    ]);
    return envelope({ id: clientId, token }, 201);
  }

  private async exchange(target: { device: Device; socket: WebSocket }, request: string, message: string, activity?: string): Promise<Result> {
    if (bytes.encode(message).length > maxSize) return failed("Workflow request too large.");
    if (this.pending.size >= 128) return failed("Busy. Please retry later.");
    return new Promise<Result>(resolve => {
      const finish = (reply: Result) => {
        clearTimeout(timer);
        this.pending.delete(request);
        resolve(reply);
      };
      const timer = setTimeout(() => finish(failed(interrupted)), this.timeout);
      this.pending.set(request, { connection: target.device.connection, activity, finish });
      try { target.socket.send(message); } catch { finish(failed(interrupted)); }
    });
  }

  private async call(grant: Grant, operation: Operation, input: { workflow: string } & Record<string, unknown>): Promise<Result> {
    const { workflow, ...args } = input;
    const target = (await this.routes(grant)).find(r => r.view.id === workflow);
    if (!target) return failed(unavailable);
    const direct = operation === "submitEvent" && grant.access === "direct";
    const request = crypto.randomUUID();
    // The daemon was chosen by its key; it is sent the slug alone.
    const message = JSON.stringify({ type: "workflowRequest", id: request, workflow: target.entry.workflow, operation, args, clientId: grant.id, ...(direct && { direct }) });
    const connection = target.device.connection;
    const result = await this.exchange(target, request, message);
    // Never release a pending response to a revoked client or from a retired device.
    if (!(await this.routes(grant)).some(r => r.device.connection === connection && r.entry.workflow === target.entry.workflow)) {
      return failed(interrupted);
    }
    return result;
  }

  async mcp(request: Request) {
    const origin = request.headers.get("origin");
    if (origin !== null && origin !== new URL(request.url).origin) return new Response(null, { status: 403 });
    const bearer = /^Bearer (ssmcp_[0-9a-f]{64})$/i.exec(request.headers.get("authorization") ?? "");
    const client = bearer && await firstRow(this.env.DB, Query.select({ id: mcpClients.id, access: mcpClients.access }).pipe(
      Query.from(mcpClients), Query.where(Query.eq(mcpClients.token_hash, await sha256Hex(bearer[1]!)))));
    // Stored only from a validated issue request, so any other level is a corrupt row, and refused.
    const grant: Grant | undefined = client && isAccess(client.access) ? { id: client.id, access: client.access } : undefined;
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
      try { return asToolResult(success((await this.routes(grant)).map(r => r.view))); }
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
    if (grant.access === "direct") server.registerTool("workflows_submit_event", {
      description: "Submit a workflow event. Reuse requestId and identical fields when retrying.",
      inputSchema: z.strictObject({ workflow, event: id, fields: z.record(z.string(), z.unknown()), requestId: id }),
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
