import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { CfWorkerJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/cfworker";
import { SUPPORTED_PROTOCOL_VERSIONS } from "@modelcontextprotocol/sdk/types.js";
import { Option, Predicate, Schema } from "effect";
import { z } from "zod";
import { formatWorkflowId, isWorkflowSlug, parseWorkflowId, slugOf } from "@jive-sh/skill-sync";
import { Query } from "effect-qb";
import { batch, deviceTokens, firstRow, machines, mcpClients, mcpClientWorkflows, rows, storageRows, workflowCatalogs, workflowDiagrams } from "./database";
import { decodeActivity } from "./workflow-activity";
import { decodeWorkflowGraphs, WorkflowGraphs } from "./workflow-graphs";
import type { Env } from "./env";
import { decodeAttachment, type Attachment } from "./attachment";
import { hasSession, randomToken } from "./session";
import { sha256Hex } from "./util";

type Device = Extract<Attachment, { kind: "daemon" }>;
const Catalog = Schema.Array(
  Schema.Struct({
    workflow: Schema.String.check(Schema.makeFilter((value) => isWorkflowSlug(value))),
    name: Schema.NonEmptyString.check(Schema.isMaxLength(256)),
    description: Schema.String,
  }),
).check(Schema.isMaxLength(256));
const decodeCatalog = Schema.decodeUnknownOption(Catalog);
const decodeStoredEntries = Schema.decodeUnknownOption(Schema.fromJsonString(Catalog));
const Access = Schema.Literals(["read", "direct"]);
const isAccess = Schema.is(Access);
type Grant = { readonly id: string; readonly access: typeof Access.Type };
const isWorkflowId = (value: string) => Option.isSome(Option.fromUndefinedOr(parseWorkflowId(value)));
const WorkflowId = Schema.String.check(Schema.isBetweenLength(3, 200), Schema.makeFilter(isWorkflowId));
// The previous decoder admitted the maximum UUID only in lowercase.
const maximumUuid = "ffffffff-ffff-ffff-ffff-ffffffffffff";
const ClientEdit = Schema.Union([
  Schema.Struct({
    action: Schema.Literal("revoke"),
    id: Schema.String.check(
      Schema.isUUID(),
      Schema.makeFilter((value) => value.toLowerCase() !== maximumUuid || value === maximumUuid),
    ),
  }),
  Schema.Struct({
    action: Schema.Literal("issue"),
    name: Schema.Trim.check(Schema.isBetweenLength(1, 80)),
    access: Access,
    workflows: Schema.Array(WorkflowId).check(Schema.isBetweenLength(1, 128)),
  }),
]);
const decodeClientEdit = Schema.decodeUnknownOption(ClientEdit, { onExcessProperty: "error" });
/** A client's workflow, stored by machine key: a rename of the machine changes the ID shown, never the binding. */
type Binding = { readonly machine_key: string; readonly workflow: string; readonly device_hash: string };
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

const emptyGraphsJson = Schema.encodeSync(Schema.Struct({ graphs: Schema.OptionFromNullOr(Schema.Never) }))({ graphs: Option.none() });
const nullEnvelopeBody = () => JSON.parse("null");
const encodeStoredGraphsNull = () => "null";

// Envelope metadata can evolve independently of the strict graph declarations.
const StoredCatalog = Schema.fromJsonString(
  Schema.OptionFromNullOr(
    Schema.Union([
      WorkflowGraphs,
      Schema.StructWithRest(Schema.Struct({ graphs: WorkflowGraphs, workflowActivity: Schema.Literal(true) }), [Schema.Record(Schema.String, Schema.Unknown)]),
    ]),
  ),
);
const decodeStoredCatalog = Schema.decodeUnknownOption(StoredCatalog, { onExcessProperty: "error" });

interface PendingRequest {
  readonly connection: string;
  readonly maybeActivity: Option.Option<string>;
  readonly finish: (result: Result) => void;
}

/** One instance per Hub. A catalogue survives hibernation, but is usable only for its own open socket.
 * A pending HTTP request pins the object until the reply, disconnect, or deadline. Never replay a write here. */
export class WorkflowHub {
  private readonly pending = new Map<string, PendingRequest>();

  constructor(
    private readonly ctx: DurableObjectState,
    private readonly env: Env,
    private readonly timeout = 25000,
  ) {
    storageRows(ctx.storage.sql, Query.createTable(workflowCatalogs, { ifNotExists: true }));
    storageRows(ctx.storage.sql, Query.createTable(workflowDiagrams, { ifNotExists: true }));
  }

  receive(device: Device, message: unknown): boolean {
    if (!Predicate.isObject(message) || !("type" in message)) return false;
    if (message.type === "workflowCatalog") {
      const withinSize = bytes.encode(JSON.stringify(message)).length <= maxSize;
      const maybeEntries = withinSize && "workflows" in message ? decodeCatalog(message.workflows) : Option.none();
      const entries = Option.getOrElse(maybeEntries, () => []);
      const maybeGraphs = Option.isSome(maybeEntries) && "graphs" in message ? decodeWorkflowGraphs(message.graphs) : Option.none();
      // Even an older or invalid report replaces the last one. Never show obsolete steps after a reload.
      const serializedGraphs = Option.match(maybeGraphs, {
        onNone: encodeStoredGraphsNull,
        onSome: (graphs) => JSON.stringify("workflowActivity" in message && message.workflowActivity === true ? { graphs, workflowActivity: true } : graphs),
      });
      storageRows(
        this.ctx.storage.sql,
        Query.upsert(workflowDiagrams, { connection: device.connection, graphs: serializedGraphs }, ["connection"], {
          graphs: Query.excluded(workflowDiagrams.graphs),
        }),
      );
      const valid = new Set(entries.map((e) => e.workflow)).size === entries.length && entries.every((e) => e.workflow === slugOf(e.name));
      storageRows(
        this.ctx.storage.sql,
        Query.upsert(workflowCatalogs, { connection: device.connection, entries: valid ? JSON.stringify(entries) : "[]" }, ["connection"], {
          entries: Query.excluded(workflowCatalogs.entries),
        }),
      );
      return true;
    }
    const activity = message.type === "workflowActivity" || message.type === "workflowActivityUnavailable";
    if ((!activity && message.type !== "workflowResult") || !("id" in message) || typeof message.id !== "string") return false;
    const maybeWaiting = Option.fromUndefinedOr(this.pending.get(message.id));
    if (Option.isNone(maybeWaiting)) return true;
    const waiting = maybeWaiting.value;
    if (waiting.connection !== device.connection || activity !== Option.isSome(waiting.maybeActivity)) return true;
    if (bytes.encode(JSON.stringify(message)).length > maxSize) {
      waiting.finish(failed(interrupted));
      return true;
    }
    if (activity) {
      const maybeReply =
        message.type === "workflowActivity" && "workflow" in message && "runtime" in message
          ? decodeActivity({ workflow: message.workflow, runtime: message.runtime })
          : Option.none();
      waiting.finish(
        Option.isSome(maybeReply) && Option.contains(waiting.maybeActivity, maybeReply.value.workflow.id) ? success(maybeReply.value) : failed(unavailable),
      );
      return true;
    }
    if ("ok" in message && message.ok === true && "value" in message) waiting.finish(success(message.value));
    else waiting.finish(failed("error" in message && typeof message.error === "string" ? message.error : interrupted));
    return true;
  }

  disconnected(device: Device): void {
    storageRows(this.ctx.storage.sql, Query.delete(workflowDiagrams).pipe(Query.where(Query.eq(workflowDiagrams.connection, device.connection))));
    storageRows(this.ctx.storage.sql, Query.delete(workflowCatalogs).pipe(Query.where(Query.eq(workflowCatalogs.connection, device.connection))));
    for (const item of this.pending.values()) if (item.connection === device.connection) item.finish(failed(interrupted));
  }

  private connected(): Array<{ readonly socket: WebSocket; readonly device: Device }> {
    const byMachine = new Map<string, Array<{ readonly socket: WebSocket; readonly device: Device }>>();
    for (const socket of this.ctx.getWebSockets("daemon")) {
      if (socket.readyState !== 1) continue;
      const maybeAttachment = decodeAttachment(socket.deserializeAttachment());
      if (Option.isNone(maybeAttachment) || maybeAttachment.value.kind !== "daemon") continue;
      const device = maybeAttachment.value;
      const list = Option.getOrElse(
        Option.fromUndefinedOr(byMachine.get(device.machineKey)),
        (): Array<{ readonly socket: WebSocket; readonly device: Device }> => [],
      );
      list.push({ socket, device });
      byMachine.set(device.machineKey, list);
    }
    return [...byMachine.values()].flatMap((sockets) => {
      if (sockets.length !== 1) return [];
      const maybeOnly = Option.fromUndefinedOr(sockets[0]);
      return Option.isSome(maybeOnly) ? [maybeOnly.value] : [];
    });
  }

  private online() {
    return this.connected().flatMap(({ socket, device }) => {
      const maybeRow = Option.fromUndefinedOr(
        storageRows(
          this.ctx.storage.sql,
          Query.select({ entries: workflowCatalogs.entries }).pipe(
            Query.from(workflowCatalogs),
            Query.where(Query.eq(workflowCatalogs.connection, device.connection)),
          ),
        )[0],
      );
      const entries = Option.getOrElse(
        Option.flatMap(maybeRow, (row) => decodeStoredEntries(row.entries)),
        () => [],
      );
      return entries.map((entry) => ({ socket, device, entry }));
    });
  }

  /** Recheck device sign-ins even for authenticated WebSockets, which can outlive logout. */
  private async routes(maybeGrant: Option.Option<Grant>) {
    // Check the grant here too: a client may have been revoked while its HTTP body was arriving.
    const signedIn = Query.select({ machine_key: deviceTokens.machine_key, token_hash: deviceTokens.token_hash, machine_id: machines.id }).pipe(
      Query.from(deviceTokens),
      Query.innerJoin(machines, Query.eq(machines.key, deviceTokens.machine_key)),
    );
    const [tokens, maybeBindings]: [
      ReadonlyArray<{ readonly machine_key: string; readonly token_hash: string; readonly machine_id: string }>,
      Option.Option<ReadonlyArray<Binding>>,
    ] = Option.isNone(maybeGrant)
      ? [await rows(this.env.DB, signedIn), Option.none()]
      : await Promise.all([
          rows(
            this.env.DB,
            signedIn.pipe(
              Query.where(
                Query.exists(Query.select({ id: mcpClients.id }).pipe(Query.from(mcpClients), Query.where(Query.eq(mcpClients.id, maybeGrant.value.id)))),
              ),
            ),
          ),
          rows(
            this.env.DB,
            Query.select({
              machine_key: mcpClientWorkflows.machine_key,
              workflow: mcpClientWorkflows.workflow,
              device_hash: mcpClientWorkflows.device_hash,
            }).pipe(Query.from(mcpClientWorkflows), Query.where(Query.eq(mcpClientWorkflows.client_id, maybeGrant.value.id))),
          ).then(Option.some),
        ]);
    // A machine has one connection here (`online`) and a catalogue names each workflow once, so the key and slug pick one
    // daemon; the ID shown is the machine's ID now, looked up by key, so a rename never moves a request elsewhere.
    return this.online().flatMap(({ socket, device, entry }) => {
      const maybeToken = Option.fromUndefinedOr(tokens.find((d) => d.machine_key === device.machineKey && d.token_hash === device.deviceHash));
      if (Option.isNone(maybeToken)) return [];
      if (
        Option.isSome(maybeBindings) &&
        !maybeBindings.value.some((b) => b.machine_key === device.machineKey && b.workflow === entry.workflow && b.device_hash === device.deviceHash)
      ) {
        return [];
      }
      const view = {
        id: formatWorkflowId({ machineId: maybeToken.value.machine_id, workflow: entry.workflow }),
        name: entry.name,
        description: entry.description,
      };
      return [{ socket, device, entry, view }];
    });
  }

  private async diagramSource(machine: string) {
    const tokens = await rows(
      this.env.DB,
      Query.select({ key: machines.key, hash: deviceTokens.token_hash }).pipe(
        Query.from(machines),
        Query.innerJoin(deviceTokens, Query.eq(machines.key, deviceTokens.machine_key)),
        Query.where(Query.and(Query.eq(machines.id, machine), Query.eq(machines.needs_id, 0))),
      ),
    );
    const maybeCurrent = Option.fromUndefinedOr(
      this.connected().find(({ device }) => tokens.some((t) => t.key === device.machineKey && t.hash === device.deviceHash)),
    );
    if (Option.isNone(maybeCurrent)) return Option.none();
    const maybeRow = Option.fromUndefinedOr(
      storageRows(
        this.ctx.storage.sql,
        Query.select({ graphs: workflowDiagrams.graphs }).pipe(
          Query.from(workflowDiagrams),
          Query.where(Query.eq(workflowDiagrams.connection, maybeCurrent.value.device.connection)),
        ),
      )[0],
    );
    // Connections can survive a deployment with a plain array from the previous hub.
    const maybeStored = Option.flatMap(maybeRow, (row) => Option.flatten(decodeStoredCatalog(row.graphs)));
    const { catalog, activityGraphs } = Option.match(maybeStored, {
      onNone: () => ({ catalog: emptyGraphsJson, activityGraphs: Option.none() }),
      onSome: (stored) =>
        "graphs" in stored
          ? { catalog: { graphs: stored.graphs, workflowActivity: stored.workflowActivity }, activityGraphs: Option.some(stored.graphs) }
          : { catalog: { graphs: stored }, activityGraphs: Option.none() },
    });
    return Option.some({
      ...maybeCurrent.value,
      catalog,
      activityGraphs,
      maybeRevision: Option.map(maybeRow, (row) => row.graphs),
    });
  }

  async dashboard(request: Request): Promise<Response> {
    if (request.method !== "GET" && !Option.contains(Option.fromNullOr(request.headers.get("origin")), new URL(request.url).origin)) {
      return envelope({ error: "Invalid origin" }, 403);
    }
    if (!(await hasSession(request, this.env))) return envelope({ error: "Sign in again" }, 401);
    const db = this.env.DB;
    const url = new URL(request.url);
    if (url.pathname === "/dashboard/workflows") {
      if (request.method !== "GET") return envelope({ error: "Expected GET" }, 405);
      const maybeMachine = Option.filter(Option.fromNullOr(url.searchParams.get("machine")), (value) => value.length > 0);
      if (Option.isNone(maybeMachine)) return envelope({ error: "Choose a computer" }, 400);
      const maybeCurrent = await this.diagramSource(maybeMachine.value);
      const maybeName = Option.fromNullOr(url.searchParams.get("workflow"));
      if (Option.isNone(maybeName)) {
        return envelope(Option.match(maybeCurrent, { onNone: () => emptyGraphsJson, onSome: (current) => current.catalog }));
      }
      if (
        Option.isNone(maybeCurrent) ||
        Option.isNone(maybeCurrent.value.activityGraphs) ||
        !maybeCurrent.value.activityGraphs.value.some((graph) => graph.name === maybeName.value)
      ) {
        return envelope(nullEnvelopeBody(), 404);
      }
      const current = maybeCurrent.value;
      const requestId = crypto.randomUUID();
      const message = JSON.stringify({ type: "workflowActivityRequest", id: requestId, workflow: maybeName.value });
      const result = await this.exchange(current, requestId, message, Option.some(maybeName.value));
      if (!result.ok) return envelope(nullEnvelopeBody(), 503);
      // A logout, rename, reconnect or catalogue replacement can race the daemon's reply.
      const maybeSource = await this.diagramSource(maybeMachine.value);
      const sameRevision =
        Option.isSome(maybeSource) &&
        Option.isNone(maybeSource.value.maybeRevision) === Option.isNone(current.maybeRevision) &&
        Option.match(maybeSource.value.maybeRevision, {
          onNone: () => true,
          onSome: (rev) => Option.contains(current.maybeRevision, rev),
        });
      if (
        Option.isNone(maybeSource) ||
        maybeSource.value.device.connection !== current.device.connection ||
        !sameRevision ||
        !(await hasSession(request, this.env))
      ) {
        return envelope(nullEnvelopeBody(), 403);
      }
      return envelope(result.value);
    }
    if (request.method === "GET") {
      const [clients, bound] = await Promise.all([
        rows(
          db,
          Query.select({ id: mcpClients.id, name: mcpClients.name, access: mcpClients.access, created_at: mcpClients.created_at }).pipe(
            Query.from(mcpClients),
            Query.orderBy(mcpClients.created_at, "desc"),
          ),
        ),
        rows(
          db,
          Query.select({ client_id: mcpClientWorkflows.client_id, machine_id: machines.id, workflow: mcpClientWorkflows.workflow }).pipe(
            Query.from(mcpClientWorkflows),
            Query.innerJoin(machines, Query.eq(machines.key, mcpClientWorkflows.machine_key)),
            Query.where(Query.eq(machines.needs_id, 0)),
            Query.orderBy(machines.id),
            Query.orderBy(mcpClientWorkflows.workflow),
          ),
        ),
      ]);
      const workflowsOf = Map.groupBy(bound, (row) => row.client_id);
      return envelope({
        workflows: (await this.routes(Option.none())).map((r) => r.view),
        clients: clients.map((client) => ({
          ...client,
          workflows: Option.getOrElse(Option.fromUndefinedOr(workflowsOf.get(client.id)), () => []).map((row) =>
            formatWorkflowId({ machineId: row.machine_id, workflow: row.workflow }),
          ),
        })),
      });
    }
    const maybeContentType = Option.flatMap(Option.fromNullOr(request.headers.get("content-type")), (value) => Option.fromUndefinedOr(value.split(";")[0]));
    if (request.method !== "POST" || !Option.contains(maybeContentType, "application/json")) return envelope({ error: "Expected JSON" }, 400);
    if (Number(Option.getOrElse(Option.fromNullOr(request.headers.get("content-length")), () => "0")) > maxSize) {
      return envelope({ error: "Request too large" }, 413);
    }
    const rawAction: unknown = await request.json().catch(() => ({}));
    const maybeAction = decodeClientEdit(rawAction);
    if (Option.isNone(maybeAction)) return envelope({ error: "Choose a client name, access level and workflows" }, 400);
    const data = maybeAction.value;
    if (data.action === "revoke") {
      await rows(db, Query.delete(mcpClients).pipe(Query.where(Query.eq(mcpClients.id, data.id))));
      return envelope({ revoked: data.id });
    }
    const routes = await this.routes(Option.none());
    const bindings: Binding[] = [];
    for (const selected of new Set(data.workflows)) {
      // The ID a person picked names the machine by its ID; what is stored is the key it resolves to now.
      const maybeTarget = Option.fromUndefinedOr(routes.find((r) => r.view.id === selected));
      if (Option.isNone(maybeTarget)) return envelope({ error: "A selected workflow is unavailable. Refresh the page." }, 400);
      bindings.push({
        machine_key: maybeTarget.value.device.machineKey,
        workflow: maybeTarget.value.entry.workflow,
        device_hash: maybeTarget.value.device.deviceHash,
      });
    }
    const token = "ssmcp_" + randomToken();
    const clientId = crypto.randomUUID();
    await batch(db, [
      Query.insert(mcpClients, { id: clientId, token_hash: await sha256Hex(token), name: data.name, access: data.access, created_at: Date.now() }),
      ...bindings.map((b) =>
        Query.insert(mcpClientWorkflows, { client_id: clientId, machine_key: b.machine_key, workflow: b.workflow, device_hash: b.device_hash }),
      ),
    ]);
    return envelope({ id: clientId, token }, 201);
  }

  private async exchange(
    target: { readonly device: Device; readonly socket: WebSocket },
    request: string,
    message: string,
    maybeActivity: Option.Option<string>,
  ): Promise<Result> {
    if (bytes.encode(message).length > maxSize) return failed("Workflow request too large.");
    if (this.pending.size >= 128) return failed("Busy. Please retry later.");
    return new Promise<Result>((resolve) => {
      const finish = (reply: Result) => {
        clearTimeout(timer);
        this.pending.delete(request);
        resolve(reply);
      };
      const timer = setTimeout(() => finish(failed(interrupted)), this.timeout);
      this.pending.set(request, { connection: target.device.connection, maybeActivity, finish });
      try {
        target.socket.send(message);
      } catch {
        finish(failed(interrupted));
      }
    });
  }

  private async call(grant: Grant, operation: Operation, input: { workflow: string } & Record<string, unknown>): Promise<Result> {
    const { workflow: selectedWorkflow, ...args } = input;
    const maybeTarget = Option.fromUndefinedOr((await this.routes(Option.some(grant))).find((r) => r.view.id === selectedWorkflow));
    if (Option.isNone(maybeTarget)) return failed(unavailable);
    const target = maybeTarget.value;
    const direct = operation === "submitEvent" && grant.access === "direct";
    const request = crypto.randomUUID();
    // The daemon was chosen by its key; it is sent the slug alone.
    const message = JSON.stringify({
      type: "workflowRequest",
      id: request,
      workflow: target.entry.workflow,
      operation,
      args,
      clientId: grant.id,
      ...(direct ? { direct } : {}),
    });
    const connection = target.device.connection;
    const result = await this.exchange(target, request, message, Option.none());
    // Never release a pending response to a revoked client or from a retired device.
    if (!(await this.routes(Option.some(grant))).some((r) => r.device.connection === connection && r.entry.workflow === target.entry.workflow)) {
      return failed(interrupted);
    }
    return result;
  }

  async mcp(request: Request): Promise<Response> {
    const maybeOrigin = Option.fromNullOr(request.headers.get("origin"));
    if (Option.isSome(maybeOrigin) && maybeOrigin.value !== new URL(request.url).origin) return new Response("", { status: 403 });
    const authHeader = Option.getOrElse(Option.fromNullOr(request.headers.get("authorization")), () => "");
    const maybeBearerToken = Option.flatMap(Option.fromNullOr(/^Bearer (ssmcp_[0-9a-f]{64})$/i.exec(authHeader)), (match) => Option.fromUndefinedOr(match[1]));
    const maybeClient = Option.isSome(maybeBearerToken)
      ? await firstRow(
          this.env.DB,
          Query.select({ id: mcpClients.id, access: mcpClients.access }).pipe(
            Query.from(mcpClients),
            Query.where(Query.eq(mcpClients.token_hash, await sha256Hex(maybeBearerToken.value))),
          ),
        )
      : Option.none();
    // Stored only from a validated issue request, so any other level is a corrupt row, and refused.
    const maybeGrant: Option.Option<Grant> = Option.flatMap(maybeClient, (client) =>
      isAccess(client.access) ? Option.some({ id: client.id, access: client.access }) : Option.none(),
    );
    if (Option.isNone(maybeGrant)) return new Response("", { status: 401, headers: { "www-authenticate": 'Bearer realm="skill-sync"' } });
    const grant = maybeGrant.value;
    if (request.method !== "POST") return new Response("", { status: 405, headers: { allow: "POST" } });
    const maybeVersion = Option.fromNullOr(request.headers.get("mcp-protocol-version"));
    if (Option.isSome(maybeVersion) && !SUPPORTED_PROTOCOL_VERSIONS.includes(maybeVersion.value)) {
      return envelope({ error: "Unsupported MCP version" }, 400);
    }

    const server = new McpServer({ name: "skill-sync", version: "1.0.0" }, { jsonSchemaValidator: new CfWorkerJsonSchemaValidator() });
    const invoke = async (op: Operation, args: { workflow: string } & Record<string, unknown>) => {
      try {
        return asToolResult(await this.call(grant, op, args));
      } catch {
        return asToolResult(failed(interrupted));
      }
    };
    // The MCP SDK requires Zod schemas for registerTool input.
    const id = z.string().min(1).max(256);
    const workflow = z.string().min(3).max(200).refine(isWorkflowId, "Expected <machine ID>.<workflow>");
    server.registerTool(
      "workflows_list",
      {
        description: "List available workflows. Use each exact machine-qualified id as workflow.",
        annotations: read,
        inputSchema: z.strictObject({}),
      },
      async () => {
        try {
          return asToolResult(success((await this.routes(Option.some(grant))).map((r) => r.view)));
        } catch {
          return asToolResult(failed(unavailable));
        }
      },
    );
    server.registerTool(
      "workflows_describe",
      {
        description: "Read a workflow's description and event schemas.",
        annotations: read,
        inputSchema: z.strictObject({ workflow }),
      },
      (args) => invoke("describe", args),
    );
    server.registerTool(
      "workflows_list_tasks",
      {
        description: "List tasks of a workflow.",
        annotations: read,
        inputSchema: z.strictObject({ workflow, limit: z.int().min(1).max(100).optional() }),
      },
      (args) => invoke("listTasks", args),
    );
    server.registerTool(
      "workflows_get_task",
      {
        description: "Read a workflow task.",
        annotations: read,
        inputSchema: z.strictObject({ workflow, task: id }),
      },
      (args) => invoke("getTask", args),
    );
    if (grant.access === "direct") {
      server.registerTool(
        "workflows_submit_event",
        {
          description: "Submit a workflow event. Reuse requestId and identical fields when retrying.",
          inputSchema: z.strictObject({ workflow, event: id, fields: z.record(z.string(), z.unknown()), requestId: id }),
        },
        (args) => invoke("submitEvent", args),
      );
    }
    const transport = new WebStandardStreamableHTTPServerTransport({
      enableJsonResponse: true,
      maxRequestBodySize: maxSize,
    });
    await server.connect(transport);
    try {
      const response = await transport.handleRequest(request);
      response.headers.set("cache-control", "no-store");
      return response;
    } finally {
      await server.close();
    }
  }
}
