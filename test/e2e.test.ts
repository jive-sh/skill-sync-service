/**
 * End-to-end checks of this service against both the published and the candidate daemon and CLI binaries.
 *
 * Runs the real Worker fetch handler (`src/index.ts`) and `Hub` Durable Object (`src/hub.ts`) in-process over
 * `Bun.serve` with an in-memory migrated D1 database and a local bare git skills repository, while spawning two
 * isolated instances of the selected `skill-sync-daemon` and invoking the matching `skill-sync` CLI (`login`,
 * `add`, `list`, `logout`).
 */
import { afterAll, expect, mock, test } from "bun:test";
import { Database, type SQLQueryBindings } from "bun:sqlite";
import { Option, Predicate, Schema } from "effect";
import { generateKeyPairSync, sign } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import {
  DAEMON_VERSION_HEADER,
  jiveSignedMessage,
  MACHINE_KEY_HEADER,
  MACHINE_MISMATCH_STATUS,
  machineSessionMessage,
  UPGRADE_REQUIRED_STATUS,
} from "@jive-sh/skill-sync";
import type { Env } from "../src/env";
import type { Hub } from "../src/hub";
import { sha256Hex } from "../src/util";
import { d1, migratedDatabase, storageSql } from "./d1";

function unused(name: string): never {
  throw new Error(`Unexpected ${name} in e2e test`);
}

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

function toWsPayload(message: string | ArrayBuffer | ArrayBufferView): string | Uint8Array {
  if (typeof message === "string") return message;
  if (message instanceof ArrayBuffer) return new Uint8Array(message);
  return new Uint8Array(message.buffer, message.byteOffset, message.byteLength);
}

function toHubPayload(rawMessage: string | Buffer): string | ArrayBuffer {
  if (typeof rawMessage === "string") return rawMessage;
  return new Uint8Array(rawMessage).buffer;
}

interface WsBridgeData {
  readonly serverSocket: BridgedServerSocket;
}

class BridgedServerSocket extends EventTarget implements WebSocket {
  readonly CONNECTING = 0;
  readonly OPEN = 1;
  readonly CLOSING = 2;
  readonly CLOSED = 3;
  readonly url = "ws://127.0.0.1/hub";
  readonly URL = "ws://127.0.0.1/hub";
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

  private attachment: unknown = JSON.parse("null");
  private maybeBunWs: Option.Option<Bun.ServerWebSocket<WsBridgeData>> = Option.none();
  private readonly pendingOutbound: Array<string | Uint8Array> = [];
  private maybePendingClose: Option.Option<{ readonly code: number; readonly reason: string }> = Option.none();

  accept(): void {}

  serializeAttachment(value: unknown): void {
    this.attachment = structuredClone(value);
  }

  deserializeAttachment(): unknown {
    return structuredClone(this.attachment);
  }

  attach(bunWs: Bun.ServerWebSocket<WsBridgeData>): void {
    this.maybeBunWs = Option.some(bunWs);
    while (this.pendingOutbound.length > 0) {
      const maybeItem = Option.fromUndefinedOr(this.pendingOutbound.shift());
      if (Option.isSome(maybeItem)) bunWs.send(maybeItem.value);
    }
    if (Option.isSome(this.maybePendingClose)) {
      const pending = this.maybePendingClose.value;
      this.maybePendingClose = Option.none();
      bunWs.close(pending.code, pending.reason);
    }
  }

  markClosed(): void {
    this.readyState = 3;
    this.maybeBunWs = Option.none();
  }

  send(message: string | ArrayBuffer | ArrayBufferView): void {
    if (this.readyState !== 1) return;
    const payload = toWsPayload(message);
    if (Option.isSome(this.maybeBunWs)) {
      this.maybeBunWs.value.send(payload);
    } else {
      this.pendingOutbound.push(payload);
    }
  }

  close(code = 1000, reason = ""): void {
    this.readyState = 3;
    if (Option.isSome(this.maybeBunWs)) {
      this.maybeBunWs.value.close(code, reason);
    } else {
      this.maybePendingClose = Option.some({ code, reason });
    }
  }

  ping(): void {}
  pong(): void {}
  terminate(): void {
    this.close(1000, "");
  }
  pause(): boolean {
    return false;
  }
  resume(): boolean {
    return false;
  }
}

class BridgedClientEnd {
  readonly serverSocket: BridgedServerSocket;
  constructor(serverSocket: BridgedServerSocket) {
    this.serverSocket = serverSocket;
  }
}

class FakeWebSocketPair {
  readonly 0: BridgedClientEnd;
  readonly 1: BridgedServerSocket;
  constructor() {
    const server = new BridgedServerSocket();
    const client = new BridgedClientEnd(server);
    this[0] = client;
    this[1] = server;
  }
}

class FakeWebSocketRequestResponsePair {
  readonly request: string;
  readonly response: string;
  constructor(request: string, response: string) {
    this.request = request;
    this.response = response;
  }
}

class FakeDurableObject<E = unknown> {
  protected readonly ctx: DurableObjectState;
  protected readonly env: E;
  constructor(ctx: DurableObjectState, env: E) {
    this.ctx = ctx;
    this.env = env;
  }
  async fetch(_request: Request): Promise<Response> {
    return new Response("not implemented", { status: 501 });
  }
  async alarm(): Promise<void> {}
  async webSocketMessage(_ws: WebSocket, _message: string | ArrayBuffer): Promise<void> {}
  async webSocketClose(_ws: WebSocket, _code: number, _reason: string, _wasClean: boolean): Promise<void> {}
  async webSocketError(_ws: WebSocket, _error: unknown): Promise<void> {}
}

const upgradedSockets = new WeakMap<Response, BridgedServerSocket>();
const NativeResponse = globalThis.Response;
const PatchedResponse = new Proxy(NativeResponse, {
  construct(target, argArray, newTarget) {
    const maybeInit = Option.fromUndefinedOr(argArray[1]);
    if (
      Option.isSome(maybeInit) &&
      Predicate.isObject(maybeInit.value) &&
      "status" in maybeInit.value &&
      maybeInit.value["status"] === 101 &&
      "webSocket" in maybeInit.value &&
      maybeInit.value["webSocket"] instanceof BridgedClientEnd
    ) {
      const response = new target("", { status: 200 });
      upgradedSockets.set(response, maybeInit.value["webSocket"].serverSocket);
      return response;
    }
    return Reflect.construct(target, argArray, newTarget);
  },
});

Object.defineProperty(globalThis, "WebSocketPair", { value: FakeWebSocketPair, configurable: true, writable: true });
Object.defineProperty(globalThis, "WebSocketRequestResponsePair", { value: FakeWebSocketRequestResponsePair, configurable: true, writable: true });
Object.defineProperty(globalThis, "Response", { value: PatchedResponse, configurable: true, writable: true });

mock.module("cloudflare:workers", () => ({ DurableObject: FakeDurableObject }));

const workerModule = await import("../src/index");
const worker = workerModule.default;
const HubClass = workerModule.Hub;

afterAll(() => {
  Object.defineProperty(globalThis, "Response", { value: NativeResponse, configurable: true, writable: true });
});

const dynamicResult = (value: unknown) => Reflect.get({ value }, String("value"));

function makeHubStorage(sql: SqlStorage): DurableObjectStorage {
  const store = new Map<string, unknown>();
  const get: DurableObjectStorage["get"] = async (keyOrKeys: string | string[]) => {
    if (Array.isArray(keyOrKeys)) {
      const entries = new Map<string, unknown>();
      for (const key of keyOrKeys) {
        if (store.has(key)) entries.set(key, structuredClone(store.get(key)));
      }
      return dynamicResult(entries);
    }
    if (!store.has(keyOrKeys)) return;
    return dynamicResult(structuredClone(store.get(keyOrKeys)));
  };
  const put: DurableObjectStorage["put"] = async (...args: ReadonlyArray<unknown>) => {
    const first = args[0];
    if (typeof first === "string") {
      store.set(first, structuredClone(args[1]));
      return;
    }
    if (Predicate.isObject(first)) {
      for (const [key, value] of Object.entries(first)) {
        store.set(key, structuredClone(value));
      }
    }
  };
  const del: DurableObjectStorage["delete"] = async (keyOrKeys: string | string[]) => {
    if (Array.isArray(keyOrKeys)) {
      let deleted = 0;
      for (const key of keyOrKeys) {
        if (store.delete(key)) deleted += 1;
      }
      return dynamicResult(deleted);
    }
    return dynamicResult(store.delete(keyOrKeys));
  };
  return {
    get,
    put,
    delete: del,
    list: async () => new Map(),
    deleteAll: async () => {
      store.clear();
    },
    transaction: () => unused("storage.transaction"),
    getAlarm: async () => JSON.parse("null"),
    setAlarm: async () => {},
    deleteAlarm: async () => {},
    sync: async () => {},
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

function makeR2Bucket(): R2Bucket {
  const objects = new Map<string, Uint8Array>();
  const toBytes = async (value: unknown): Promise<Uint8Array> => {
    if (value instanceof Uint8Array) return new Uint8Array(value);
    if (value instanceof ArrayBuffer) return new Uint8Array(value);
    if (typeof value === "string") return new TextEncoder().encode(value);
    if (value instanceof Blob) return new Uint8Array(await value.arrayBuffer());
    return new Uint8Array(0);
  };
  const makeObject = (key: string, data: Uint8Array): R2Object => ({
    key,
    version: "1",
    size: data.byteLength,
    etag: "etag",
    httpEtag: '"etag"',
    checksums: { toJSON: () => ({}) },
    uploaded: new Date(0),
    storageClass: "Standard",
    writeHttpMetadata: () => {},
  });
  const makeObjectBody = (key: string, data: Uint8Array): R2ObjectBody => ({
    key,
    version: "1",
    size: data.byteLength,
    etag: "etag",
    httpEtag: '"etag"',
    checksums: { toJSON: () => ({}) },
    uploaded: new Date(0),
    storageClass: "Standard",
    writeHttpMetadata: () => {},
    body: new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(data);
        controller.close();
      },
    }),
    bodyUsed: false,
    arrayBuffer: async () => data.slice().buffer,
    bytes: async () => data.slice(),
    text: async () => new TextDecoder().decode(data),
    json: async () => JSON.parse(new TextDecoder().decode(data)),
    blob: async () => new Blob([data]),
  });
  return {
    head: async (key: string) => {
      const maybeData = Option.fromUndefinedOr(objects.get(key));
      return Option.isSome(maybeData) ? makeObject(key, maybeData.value) : JSON.parse("null");
    },
    get: async (key: string) => {
      const maybeData = Option.fromUndefinedOr(objects.get(key));
      return Option.isSome(maybeData) ? makeObjectBody(key, maybeData.value) : JSON.parse("null");
    },
    put: async (key: string, value: unknown) => {
      const data = await toBytes(value);
      objects.set(key, data);
      return makeObject(key, data);
    },
    delete: async (keys: string | ReadonlyArray<string>) => {
      if (Array.isArray(keys)) {
        for (const key of keys) objects.delete(key);
      } else {
        objects.delete(String(keys));
      }
    },
    list: async () => ({ objects: [], truncated: false, delimitedPrefixes: [] }),
    createMultipartUpload: () => unused("R2.createMultipartUpload"),
    resumeMultipartUpload: () => unused("R2.resumeMultipartUpload"),
  };
}

interface MigrationRace {
  readonly retiredMachines: Set<string>;
  readonly writes: { readonly machineKey: string; readonly competing: number; readonly upload: number }[];
}

type FileRoutes = "available" | "retired" | MigrationRace;
const racePath = "race/SKILL.md";
const winningEdit = "---\nname: race\ndescription: Migration race.\n---\n\nNewer service edit.\n";

interface RetiredRequest {
  readonly machineKey: string;
  readonly route: string;
  readonly status: number;
}

interface RunningService {
  readonly endpoint: string;
  readonly db: Database;
  readonly refuseNextRepositoryRead: Set<string>;
  readonly retiredRequests: ReadonlyArray<RetiredRequest>;
  readonly devToken: string;
  readonly stop: () => Promise<void>;
}

function startService(input: {
  readonly devToken: string;
  readonly skillsRepository: string;
  readonly skillsRepositoryOrganization: string;
  readonly fileRoutes: FileRoutes;
}): RunningService {
  const db = migratedDatabase();
  const hubSqlDb = new Database(":memory:");
  const activeSockets = new Map<WebSocket, ReadonlySet<string>>();
  const waitUntilPromises = new Set<Promise<unknown>>();
  let maybeAutoResponse: Option.Option<FakeWebSocketRequestResponsePair> = Option.none();
  let hubQueue: Promise<void> = Promise.resolve();
  const enqueue = (task: () => Promise<void>): void => {
    const next = hubQueue.then(task, task).catch(() => {});
    hubQueue = next;
  };

  const state: DurableObjectState = {
    storage: makeHubStorage(makeSqlStorage(hubSqlDb)),
    getWebSockets: (tag = "") => [...activeSockets.entries()].filter(([, tags]) => tag === "" || tags.has(tag)).map(([ws]) => ws),
    acceptWebSocket: (ws: WebSocket, tags: ReadonlyArray<string> = []) => {
      activeSockets.set(ws, new Set(tags));
    },
    setWebSocketAutoResponse: (pair: WebSocketRequestResponsePair) => {
      maybeAutoResponse = Option.some(new FakeWebSocketRequestResponsePair(pair.request, pair.response));
    },
    getWebSocketAutoResponse: () => (Option.isSome(maybeAutoResponse) ? maybeAutoResponse.value : JSON.parse("null")),
    getWebSocketAutoResponseTimestamp: () => JSON.parse("null"),
    waitUntil: (promise: Promise<unknown>) => {
      waitUntilPromises.add(promise);
      promise.finally(() => waitUntilPromises.delete(promise)).catch(() => {});
    },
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
    setHibernatableWebSocketEventTimeout: () => {},
    getHibernatableWebSocketEventTimeout: () => JSON.parse("null"),
    getTags: (ws: WebSocket) => [...Option.getOrElse(Option.fromUndefinedOr(activeSockets.get(ws)), () => new Set<string>())],
    abort: () => unused("DurableObjectState.abort"),
  };

  let maybeHub: Option.Option<Hub> = Option.none();
  const getHub = (): Hub => {
    if (Option.isSome(maybeHub)) return maybeHub.value;
    const created = new HubClass(state, env);
    maybeHub = Option.some(created);
    return created;
  };

  const hubStub: Pick<DurableObjectStub<Hub>, "fetch"> = {
    fetch: (requestOrUrl: RequestInfo | URL, init: RequestInit = {}) => {
      const request = requestOrUrl instanceof Request ? requestOrUrl : new Request(String(requestOrUrl), init);
      return getHub().fetch(request);
    },
  };

  const hubNamespace: Pick<DurableObjectNamespace<Hub>, "idFromName" | "get"> = {
    idFromName: (name: string) => {
      const id: DurableObjectId = {
        name,
        toString: () => name,
        equals: (other) => other.toString() === name,
      };
      return id;
    },
    get: () => Object.assign(Object.create(JSON.parse("null")), hubStub),
  };

  const env: Env & { readonly DEV_TOKEN: string; readonly SKILLS_REPOSITORY: string; readonly SKILLS_REPOSITORY_ORGANIZATION: string } = {
    DB: d1(db),
    HUB: Object.assign(Object.create(JSON.parse("null")), hubNamespace),
    CF_VERSION_METADATA: { id: "e2e-test-version", tag: "", timestamp: "" },
    CONTENT: makeR2Bucket(),
    DEV_TOKEN: input.devToken,
    SKILLS_REPOSITORY: input.skillsRepository,
    SKILLS_REPOSITORY_ORGANIZATION: input.skillsRepositoryOrganization,
  };

  const refuseNextRepositoryRead = new Set<string>();
  const retiredRequests: RetiredRequest[] = [];
  const bunServer = Bun.serve<WsBridgeData>({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request, server) {
      const url = new URL(request.url);
      const { pathname } = url;
      const fileRoute = pathname === "/files" || pathname === "/skills" || pathname.startsWith("/skills/") || pathname.startsWith("/content/");
      const routes = input.fileRoutes;
      const maybeKey = Option.fromNullOr(request.headers.get(MACHINE_KEY_HEADER));
      const retiredHere = typeof routes === "object" && Option.exists(maybeKey, (key) => routes.retiredMachines.has(key));
      if (fileRoute && (routes === "retired" || retiredHere)) {
        // Authenticate through the Worker, but never forward a legacy write to its file handlers.
        const isListing = request.method === "GET" && pathname === "/files";
        const listing = isListing ? request : new Request(new URL("/files?since=0", url).href, { headers: request.headers });
        const response = await worker.fetch(listing, env);
        if (response.status !== 200) return response;
        const machineKey = Option.getOrThrow(maybeKey);
        const error = `skill files sync through the GitHub repository ${input.skillsRepository}, not this service: run \`skill-sync upgrade\``;
        const retired = Response.json({ error }, { status: 410 });
        retiredRequests.push({ machineKey, route: `${request.method} ${pathname}${url.search}`, status: retired.status });
        return retired;
      }
      if (typeof routes === "object" && request.method === "PUT" && pathname === "/files" && routes.writes.length === 0) {
        // A already listed the files. Commit a newer edit through the real Worker before it receives A's upload.
        const machineKey = Option.getOrThrow(maybeKey);
        const edit = { path: racePath, hash: await sha256Hex(winningEdit), content: btoa(winningEdit), editedAt: Date.now() };
        const competing = await worker.fetch(
          new Request(request.url, {
            method: "PUT",
            headers: { authorization: `Bearer ${input.devToken}`, [MACHINE_KEY_HEADER]: machineKey, "content-type": "application/json" },
            body: JSON.stringify(edit),
          }),
          env,
        );
        const upload = await worker.fetch(request, env);
        routes.writes.push({ machineKey, competing: competing.status, upload: upload.status });
        return upload;
      }
      if (request.method === "GET" && pathname === "/skills-repository") {
        if (Option.isSome(maybeKey) && refuseNextRepositoryRead.delete(maybeKey.value)) return new Response("Unavailable", { status: 503 });
      }
      const response = await worker.fetch(request, env);
      const maybeServerSocket = Option.fromUndefinedOr(upgradedSockets.get(response));
      if (Option.isSome(maybeServerSocket)) {
        if (server.upgrade(request, { data: { serverSocket: maybeServerSocket.value } })) {
          return new Response("");
        }
        return new Response("WebSocket upgrade failed", { status: 500 });
      }
      return response;
    },
    websocket: {
      open(bunWs) {
        bunWs.data.serverSocket.attach(bunWs);
      },
      message(bunWs, rawMessage) {
        if (typeof rawMessage === "string" && Option.isSome(maybeAutoResponse) && rawMessage === maybeAutoResponse.value.request) {
          bunWs.send(maybeAutoResponse.value.response);
          return;
        }
        enqueue(() => getHub().webSocketMessage(bunWs.data.serverSocket, toHubPayload(rawMessage)));
      },
      close(bunWs, code, reason) {
        bunWs.data.serverSocket.markClosed();
        activeSockets.delete(bunWs.data.serverSocket);
        enqueue(() => getHub().webSocketClose(bunWs.data.serverSocket, code, reason));
      },
    },
  });

  const port = Option.getOrThrow(Option.fromUndefinedOr(bunServer.port));
  const endpoint = `http://127.0.0.1:${port}`;
  return {
    endpoint,
    db,
    refuseNextRepositoryRead,
    retiredRequests,
    devToken: input.devToken,
    stop: async () => {
      for (const ws of [...activeSockets.keys()]) {
        ws.close(1000, "test shutdown");
      }
      activeSockets.clear();
      await bunServer.stop(true);
      await hubQueue;
      await Promise.allSettled([...waitUntilPromises]);
      db.close();
      hubSqlDb.close();
    },
  };
}

/** A computer's Jive machine key, matching jive-daemon's P-256 r||s signing over `jiveSignedMessage(message)`. */
function jiveMachine() {
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const exported = publicKey.export({ format: "der", type: "spki" });
  const der: Uint8Array = typeof exported === "string" ? new TextEncoder().encode(exported) : exported;
  const point = der.subarray(-65);
  let binary = "";
  for (const byte of point) binary += String.fromCharCode(byte);
  const key = btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
  return {
    key,
    sign: (message: string) =>
      sign("sha256", new TextEncoder().encode(jiveSignedMessage(message)), { key: privateKey, dsaEncoding: "ieee-p1363" }).toString("base64url"),
  };
}

const JiveDaemonEnvelopeSchema = Schema.Struct({
  requestId: Schema.String,
  request: Schema.Struct({
    _tag: Schema.String,
    message: Schema.OptionFromOptionalKey(Schema.String),
  }),
});

/** Minimal jive-daemon socket serving `DescribeMachine` and `SignAsMachine` for one test machine. */
async function startFakeJiveDaemon(home: string, machine: ReturnType<typeof jiveMachine>): Promise<{ readonly stop: () => Promise<void> }> {
  const jiveDir = join(home, ".jive");
  mkdirSync(jiveDir, { recursive: true });
  const socketPath = join(jiveDir, "jive-daemon.sock");
  rmSync(socketPath, { force: true });
  const sockets = new Set<Socket>();
  const server: Server = createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    let buffer = "";
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => {
      buffer += chunk;
      const newline = buffer.indexOf("\n");
      if (newline < 0) return;
      const line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      const rawParsed: unknown = JSON.parse(line);
      const maybeReq = Schema.decodeUnknownOption(JiveDaemonEnvelopeSchema)(rawParsed);
      if (Option.isNone(maybeReq)) {
        socket.end(`${JSON.stringify({ requestId: "", response: { _tag: "Failed", message: "bad request" } })}\n`);
        return;
      }
      const { requestId, request } = maybeReq.value;
      if (request._tag === "DescribeMachine") {
        socket.end(`${JSON.stringify({ requestId, response: { _tag: "MachineDescribed", publicKey: machine.key } })}\n`);
        return;
      }
      if (request._tag === "SignAsMachine" && Option.isSome(request.message)) {
        socket.end(`${JSON.stringify({ requestId, response: { _tag: "MachineSigned", signature: machine.sign(request.message.value) } })}\n`);
        return;
      }
      socket.end(`${JSON.stringify({ requestId, response: { _tag: "Refused", reason: `unsupported ${request._tag}` } })}\n`);
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, () => resolve());
  });
  return {
    stop: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

const BaseManifestSchema = Schema.fromJsonString(
  Schema.Struct({
    version: Schema.String,
    optionalDependencies: Schema.Record(Schema.String, Schema.String),
  }),
);
const PlatformManifestSchema = Schema.fromJsonString(
  Schema.Struct({
    os: Schema.Array(Schema.String),
    cpu: Schema.Array(Schema.String),
  }),
);

/** Locates the published `@jive-sh/skill-sync` platform binary and prepares `skill-sync` & `skill-sync-daemon` executables without running postinstall. */
function preparePublishedBinaries(binDir: string): { readonly version: string; readonly cli: string; readonly daemon: string } {
  const req = createRequire(import.meta.url);
  const baseManifestPath = req.resolve("@jive-sh/skill-sync/package.json");
  const baseDir = dirname(baseManifestPath);
  const baseManifest = Schema.decodeUnknownSync(BaseManifestSchema)(readFileSync(baseManifestPath, "utf8"));
  const platformCandidates = Object.keys(baseManifest.optionalDependencies).flatMap((pkgName) => {
    try {
      const manifestPath = req.resolve(`${pkgName}/package.json`, { paths: [baseDir] });
      const manifest = Schema.decodeUnknownSync(PlatformManifestSchema)(readFileSync(manifestPath, "utf8"));
      const binaryName = manifest.os.includes("win32") ? "multi-call-binary.exe" : "multi-call-binary";
      const binaryPath = join(dirname(manifestPath), binaryName);
      if (!existsSync(binaryPath)) return [];
      return [{ os: manifest.os, cpu: manifest.cpu, binaryPath }];
    } catch {
      return [];
    }
  });
  const findPlatform = () => {
    if (platformCandidates.length === 1) return Option.fromUndefinedOr(platformCandidates[0]);
    return Option.fromUndefinedOr(platformCandidates.find((entry) => entry.os.includes(process.platform) && entry.cpu.includes(process.arch)));
  };
  const maybeMatched = findPlatform();
  if (Option.isNone(maybeMatched)) {
    throw new Error(`No published @jive-sh/skill-sync platform binary found for ${process.platform}-${process.arch}`);
  }
  return installBinaries({ binDir, sourceBinary: maybeMatched.value.binaryPath, version: baseManifest.version });
}

function prepareCandidateBinaries(binDir: string) {
  const source = join(Option.getOrThrow(Option.fromUndefinedOr(process.env["RUNNER_TEMP"])), "skill-sync");
  const manifest = Schema.fromJsonString(Schema.Struct({ name: Schema.Literal("@jive-sh/skill-sync"), version: Schema.NonEmptyString }));
  const { version } = Schema.decodeUnknownSync(manifest)(readFileSync(join(source, "package.json"), "utf8"));
  return installBinaries({ binDir, sourceBinary: join(source, "dist", "linux-x64", "multi-call-binary"), version });
}

function installBinaries({ binDir, sourceBinary, version }: { readonly binDir: string; readonly sourceBinary: string; readonly version: string }) {
  mkdirSync(binDir, { recursive: true });
  const installCommand = (name: string): string => {
    const target = join(binDir, name);
    rmSync(target, { force: true });
    try {
      linkSync(sourceBinary, target);
    } catch {
      copyFileSync(sourceBinary, target);
      chmodSync(target, 0o755);
    }
    return target;
  };
  return {
    version,
    cli: installCommand("skill-sync"),
    daemon: installCommand("skill-sync-daemon"),
  };
}

/** Creates a local bare git repository on `main` and a `jive` shim on PATH that routes `jive org <org> ssh` to it. */
function setupLocalSkillsGitRepo(root: string, organization: string, repository: string): { readonly bareRepo: string; readonly shimDir: string } {
  const bareRepo = join(root, "skills.git");
  const seedRepo = join(root, "seed");
  const shimDir = join(root, "shims");
  mkdirSync(shimDir, { recursive: true });

  const runGit = (args: ReadonlyArray<string>, cwd: string): void => {
    const result = Bun.spawnSync(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
    const maybeCode = Option.fromNullOr(result.exitCode);
    if (!Option.contains(maybeCode, 0)) {
      const codeLabel = Option.match(maybeCode, { onNone: () => "unknown", onSome: (code) => String(code) });
      throw new Error(`git ${args.join(" ")} failed (${codeLabel}): ${result.stderr.toString()}`);
    }
  };

  runGit(["init", "--bare", "-b", "main", bareRepo], root);
  mkdirSync(seedRepo, { recursive: true });
  runGit(["init", "-b", "main"], seedRepo);
  runGit(["config", "user.name", "e2e"], seedRepo);
  runGit(["config", "user.email", "e2e@skill-sync.invalid"], seedRepo);
  runGit(["commit", "--allow-empty", "-m", "initial"], seedRepo);
  runGit(["remote", "add", "origin", bareRepo], seedRepo);
  runGit(["push", "-u", "origin", "main"], seedRepo);
  rmSync(seedRepo, { recursive: true, force: true });

  const repoGit = `${repository}.git`;
  const jiveShim = join(shimDir, "jive");
  const jiveShimScript = [
    "#!/bin/sh",
    "set -eu",
    `if [ "$#" -lt 5 ] || [ "$1" != "org" ] || [ "$2" != "${organization}" ] || [ "$3" != "ssh" ]; then`,
    '  echo "unexpected jive invocation: $*" >&2',
    "  exit 1",
    "fi",
    "for cmd do :; done",
    'case "$cmd" in',
    `  git-upload-pack\\ *${repoGit}*)`,
    `    exec git-upload-pack '${bareRepo}'`,
    "    ;;",
    `  git-receive-pack\\ *${repoGit}*)`,
    `    exec git-receive-pack '${bareRepo}'`,
    "    ;;",
    "  *)",
    '    echo "unexpected ssh command: $cmd" >&2',
    "    exit 1",
    "    ;;",
    "esac",
    "",
  ].join("\n");
  writeFileSync(jiveShim, jiveShimScript);
  chmodSync(jiveShim, 0o755);

  for (const opener of ["xdg-open", "open"]) {
    const openerPath = join(shimDir, opener);
    writeFileSync(openerPath, "#!/bin/sh\nexit 0\n");
    chmodSync(openerPath, 0o755);
  }

  return { bareRepo, shimDir };
}

function openSocket(url: string, requestHeaders: Record<string, string>): WebSocket {
  return Reflect.construct(WebSocket, [url, { headers: requestHeaders }]);
}

async function waitFor<A>(input: {
  readonly check: () => Option.Option<A> | Promise<Option.Option<A>>;
  readonly label: string | (() => string);
  readonly timeoutMs: number;
}): Promise<A> {
  const deadline = Date.now() + input.timeoutMs;
  for (;;) {
    const maybeValue = await input.check();
    if (Option.isSome(maybeValue)) return maybeValue.value;
    if (Date.now() > deadline) {
      const label = typeof input.label === "function" ? input.label() : input.label;
      throw new Error(`Timed out after ${input.timeoutMs}ms waiting for: ${label}`);
    }
    await Bun.sleep(100);
  }
}

const DashboardSnapshotSchema = Schema.Struct({
  type: Schema.Literal("snapshot"),
  machines: Schema.Array(
    Schema.Struct({
      key: Schema.String,
      id: Schema.OptionFromNullOr(Schema.String),
      online: Schema.Boolean,
      daemonVersion: Schema.OptionFromNullOr(Schema.String),
      slackConnection: Schema.OptionFromOptionalKey(Schema.String),
      discordBot: Schema.OptionFromNullOr(
        Schema.Struct({
          state: Schema.String,
          name: Schema.OptionFromOptionalKey(Schema.String),
          applicationId: Schema.OptionFromOptionalKey(Schema.String),
        }),
      ),
      slackBot: Schema.OptionFromNullOr(
        Schema.Struct({
          state: Schema.String,
          name: Schema.OptionFromOptionalKey(Schema.String),
          teamId: Schema.OptionFromOptionalKey(Schema.String),
        }),
      ),
      folders: Schema.Array(
        Schema.Struct({
          path: Schema.String,
          enabled: Schema.Boolean,
          state: Schema.Literals(["idle", "attention"]),
          recovery: Schema.OptionFromOptionalKey(Schema.Literals(["automatic", "manual", "unknown"])),
          detail: Schema.OptionFromNullOr(Schema.String),
        }),
      ),
    }),
  ),
});
type DashboardSnapshot = typeof DashboardSnapshotSchema.Type;

const DashboardMessageTypeSchema = Schema.Struct({
  type: Schema.String,
  machineKey: Schema.OptionFromOptionalKey(Schema.String),
  reason: Schema.OptionFromOptionalKey(Schema.String),
});
type DashboardMessageEvent = typeof DashboardMessageTypeSchema.Type;

const SkillsRepositoryResponseSchema = Schema.Struct({
  repository: Schema.String,
  organization: Schema.String,
  head: Schema.OptionFromNullOr(Schema.Struct({ sha: Schema.String, reportedAt: Schema.Number })),
});

const ChallengeResponseSchema = Schema.Struct({ challenge: Schema.String });
const SessionResponseSchema = Schema.Struct({ id: Schema.String, sessionToken: Schema.String });
const MachineMismatchResponseSchema = Schema.Struct({ error: Schema.String, tokenMachine: Schema.String });
const HeadMovedResponseSchema = Schema.Struct({
  moved: Schema.Boolean,
  head: Schema.OptionFromNullOr(Schema.Struct({ sha: Schema.String, reportedAt: Schema.Number })),
});

function spawnEnvFor(home: string, shimDir: string): Record<string, string> {
  const currentPath = Option.getOrElse(Option.fromUndefinedOr(process.env["PATH"]), () => "/usr/bin:/bin");
  return {
    CI: "true",
    HOME: home,
    PATH: `${shimDir}${delimiter}${currentPath}`,
  };
}

interface DaemonHandle {
  readonly home: string;
  readonly skillsFolder: string;
  readonly machine: ReturnType<typeof jiveMachine>;
  readonly logs: () => string;
  readonly stop: () => Promise<void>;
}

async function startDaemon(input: {
  readonly home: string;
  readonly endpoint: string;
  readonly shimDir: string;
  readonly daemonBinary: string;
}): Promise<DaemonHandle> {
  const jiveDir = join(input.home, ".jive");
  const skillsFolder = join(input.home, ".claude", "skills");
  mkdirSync(jiveDir, { recursive: true });
  mkdirSync(skillsFolder, { recursive: true });
  writeFileSync(join(jiveDir, "skill-sync.jsonc"), `${JSON.stringify({ endpoint: input.endpoint })}\n`);

  const machine = jiveMachine();
  const fakeJive = await startFakeJiveDaemon(input.home, machine);

  let output = "";
  const drain = async (stream: ReadableStream<Uint8Array>): Promise<void> => {
    const reader = stream.getReader();
    const decoder = new TextDecoder();
    try {
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) break;
        output += decoder.decode(chunk.value, { stream: true });
      }
    } catch {
      // Stream closed during shutdown.
    } finally {
      reader.releaseLock();
    }
  };

  const child = Bun.spawn([input.daemonBinary], {
    cwd: input.home,
    env: spawnEnvFor(input.home, input.shimDir),
    stdout: "pipe",
    stderr: "pipe",
  });
  const drainers = [drain(child.stdout), drain(child.stderr)];
  const controlSocket = join(jiveDir, "skill-sync.sock");

  await waitFor({
    check: () => (existsSync(controlSocket) ? Option.some(true) : Option.none()),
    label: () => `daemon control socket at ${controlSocket}\n${output}`,
    timeoutMs: 15_000,
  });

  return {
    home: input.home,
    skillsFolder,
    machine,
    logs: () => output,
    stop: async () => {
      child.kill("SIGTERM");
      await child.exited;
      await Promise.allSettled(drainers);
      await fakeJive.stop();
    },
  };
}

async function runCliCommand(input: {
  readonly cliBinary: string;
  readonly args: ReadonlyArray<string>;
  readonly home: string;
  readonly shimDir: string;
}): Promise<{ readonly exitCode: number; readonly output: string }> {
  const proc = Bun.spawn([input.cliBinary, ...input.args], {
    cwd: input.home,
    env: spawnEnvFor(input.home, input.shimDir),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { exitCode, output: `${stdout}${stderr}` };
}

async function signInWithCli(input: {
  readonly cliBinary: string;
  readonly id: string;
  readonly home: string;
  readonly shimDir: string;
  readonly endpoint: string;
  readonly devToken: string;
}): Promise<string> {
  let output = "";
  const drain = async (stream: ReadableStream<Uint8Array>): Promise<void> => {
    const reader = stream.getReader();
    const decoder = new TextDecoder();
    try {
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) break;
        output += decoder.decode(chunk.value, { stream: true });
      }
    } finally {
      reader.releaseLock();
    }
  };
  const proc = Bun.spawn([input.cliBinary, "login", "--id", input.id], {
    cwd: input.home,
    env: spawnEnvFor(input.home, input.shimDir),
    stdout: "pipe",
    stderr: "pipe",
  });
  const drainers = [drain(proc.stdout), drain(proc.stderr)];
  try {
    const approveUrl = await waitFor({
      check: () => {
        const maybeMatch = Option.fromNullOr(/https?:\/\/\S+\/approve\?request=[A-Za-z0-9_-]+/.exec(output));
        return Option.map(maybeMatch, (match) => match[0]);
      },
      label: `login approve URL for ${input.id}`,
      timeoutMs: 15_000,
    });
    const requestId = Option.getOrThrow(Option.fromNullOr(new URL(approveUrl).searchParams.get("request")));
    const pageText = await (await fetch(`${input.endpoint}/approve?request=${encodeURIComponent(requestId)}`)).text();
    expect(pageText).toContain(`Signing in <strong>${input.id}</strong>`);

    const unauthApprove = await fetch(`${input.endpoint}/dev/approve?request=${encodeURIComponent(requestId)}`, { method: "POST" });
    expect(unauthApprove.status).toBe(401);

    const approved = await fetch(`${input.endpoint}/dev/approve?request=${encodeURIComponent(requestId)}&token=${encodeURIComponent(input.devToken)}`, {
      method: "POST",
    });
    expect(approved.status).toBe(200);

    const exitCode = await proc.exited;
    await Promise.allSettled(drainers);
    expect(exitCode).toBe(0);
    expect(output).toContain(`Signed in. ${input.id} is syncing`);
    return output;
  } catch (cause) {
    proc.kill("SIGTERM");
    await proc.exited;
    await Promise.allSettled(drainers);
    throw new Error(`signInWithCli(${input.id}) failed: ${cause instanceof Error ? cause.message : String(cause)}\nCLI output:\n${output}`, { cause });
  }
}

interface DashboardClient {
  readonly socket: WebSocket;
  readonly snapshots: DashboardSnapshot[];
  readonly events: DashboardMessageEvent[];
  readonly rawMessages: string[];
}

async function connectDashboard(endpoint: string, cookie: string): Promise<DashboardClient> {
  const socket = openSocket(`${endpoint.replace("http", "ws")}/dashboard/live`, { cookie, origin: endpoint });
  const snapshots: DashboardSnapshot[] = [];
  const events: DashboardMessageEvent[] = [];
  const rawMessages: string[] = [];
  socket.onmessage = (event) => {
    const data: unknown = event.data;
    if (typeof data !== "string") return;
    rawMessages.push(data);
    const parsed: unknown = JSON.parse(data);
    const maybeSnap = Schema.decodeUnknownOption(DashboardSnapshotSchema)(parsed);
    if (Option.isSome(maybeSnap)) {
      snapshots.push(maybeSnap.value);
    } else {
      const maybeEvent = Schema.decodeUnknownOption(DashboardMessageTypeSchema)(parsed);
      if (Option.isSome(maybeEvent)) events.push(maybeEvent.value);
    }
  };
  await new Promise((resolve, reject) => {
    socket.onopen = resolve;
    socket.onerror = reject;
  });
  return { socket, snapshots, events, rawMessages };
}

test("published @jive-sh/skill-sync daemon and CLI sign in, sync skills across two machines via the repository, rename, and log out", async () => {
  await syncMachines({ source: "published", fileRoutes: "available" });
}, 60_000);

test("candidate daemons report automatic recovery and preserve a manual conflict during a service outage", async () => {
  await syncMachines({ source: "candidate", fileRoutes: "available" });
}, 120_000);

test("both candidate daemons receive 410 on their first file listing and sync through Git in both directions", async () => {
  await syncMachines({ source: "candidate", fileRoutes: "retired" });
}, 120_000);

test("a 409 during the last upload seeds Git with the newer service edit and a second daemon receives it after 410", async () => {
  await syncMachines({ source: "candidate", fileRoutes: { retiredMachines: new Set(), writes: [] } });
}, 60_000);

async function syncMachines({ source, fileRoutes }: { readonly source: "published" | "candidate"; readonly fileRoutes: FileRoutes }) {
  const root = mkdtempSync(join(tmpdir(), "ss-e2e-"));
  const organization = "test-org";
  const repository = `${organization}/skills`;
  const service = startService({ devToken: "devtok", skillsRepository: repository, skillsRepositoryOrganization: organization, fileRoutes });
  // The hub also looks up the latest release on npm. Its availability must not affect these snapshots.
  const originalFetch = globalThis.fetch;
  globalThis.fetch = new Proxy(originalFetch, {
    apply(target, _receiver, args: Parameters<typeof fetch>) {
      const [input] = args;
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.origin !== service.endpoint) return Promise.resolve(new Response("Offline", { status: 503 }));
      return target(...args);
    },
  });
  let maybeDaemonA: Option.Option<DaemonHandle> = Option.none();
  let maybeDaemonB: Option.Option<DaemonHandle> = Option.none();
  let maybeDashboard: Option.Option<WebSocket> = Option.none();

  try {
    const binDir = join(root, "bin");
    const binaries = source === "published" ? preparePublishedBinaries(binDir) : prepareCandidateBinaries(binDir);
    const { bareRepo, shimDir } = setupLocalSkillsGitRepo(root, organization, repository);

    const sessionResponse = await fetch(`${service.endpoint}/dev/session?token=${service.devToken}`, { redirect: "manual" });
    const setCookie = Option.getOrThrow(Option.fromNullOr(sessionResponse.headers.get("set-cookie")));
    const cookie = Option.getOrThrow(Option.fromUndefinedOr(setCookie.split(";")[0]));
    const dashboard = await connectDashboard(service.endpoint, cookie);
    maybeDashboard = Option.some(dashboard.socket);

    const daemonA = await startDaemon({
      home: join(root, "a"),
      endpoint: service.endpoint,
      shimDir,
      daemonBinary: binaries.daemon,
    });
    maybeDaemonA = Option.some(daemonA);

    const daemonB = await startDaemon({
      home: join(root, "b"),
      endpoint: service.endpoint,
      shimDir,
      daemonBinary: binaries.daemon,
    });
    maybeDaemonB = Option.some(daemonB);

    await signInWithCli({
      cliBinary: binaries.cli,
      id: "machine-a",
      home: daemonA.home,
      shimDir,
      endpoint: service.endpoint,
      devToken: service.devToken,
    });
    await signInWithCli({
      cliBinary: binaries.cli,
      id: "machine-b",
      home: daemonB.home,
      shimDir,
      endpoint: service.endpoint,
      devToken: service.devToken,
    });

    const machineInLatest = (key: string) =>
      Option.flatMap(Option.fromUndefinedOr(dashboard.snapshots.at(-1)), (snap) => Option.fromUndefinedOr(snap.machines.find((m) => m.key === key)));

    // Both real daemons connect, report their package version, and start with their folders unticked.
    await waitFor({
      check: () => {
        const maybeA = machineInLatest(daemonA.machine.key);
        const maybeB = machineInLatest(daemonB.machine.key);
        if (Option.isNone(maybeA) || Option.isNone(maybeB)) return Option.none();
        const a = maybeA.value;
        const b = maybeB.value;
        const hasAFolder = a.folders.some((f) => f.path === daemonA.skillsFolder && !f.enabled);
        const hasBFolder = b.folders.some((f) => f.path === daemonB.skillsFolder && !f.enabled);
        return a.online && b.online && hasAFolder && hasBFolder ? Option.some({ a, b }) : Option.none();
      },
      label: () => `both daemons online with unticked skills folders\nA logs:\n${daemonA.logs()}\nB logs:\n${daemonB.logs()}`,
      timeoutMs: 20_000,
    });

    expect(Option.getOrThrow(machineInLatest(daemonA.machine.key)).daemonVersion).toEqual(Option.some(binaries.version));
    expect(Option.getOrThrow(machineInLatest(daemonB.machine.key)).daemonVersion).toEqual(Option.some(binaries.version));

    if (typeof fileRoutes === "object") {
      fileRoutes.retiredMachines.add(daemonB.machine.key);
      const local = join(daemonA.skillsFolder, racePath);
      mkdirSync(dirname(local), { recursive: true });
      writeFileSync(local, "---\nname: race\ndescription: Migration race.\n---\n\nOlder edit on A.\n");
      const earlier = new Date(Date.now() - 60_000);
      utimesSync(local, earlier, earlier);
      const added = await fetch(`${service.endpoint}/skills/race`, {
        method: "PUT",
        headers: { authorization: `Bearer ${service.devToken}`, [MACHINE_KEY_HEADER]: daemonA.machine.key },
      });
      expect(added.status).toBe(200);
    }

    // Enable both folders from the dashboard.
    dashboard.socket.send(JSON.stringify({ type: "setFolder", machineKey: daemonA.machine.key, path: daemonA.skillsFolder, enabled: true }));
    dashboard.socket.send(JSON.stringify({ type: "setFolder", machineKey: daemonB.machine.key, path: daemonB.skillsFolder, enabled: true }));

    await waitFor({
      check: () => {
        const maybeA = machineInLatest(daemonA.machine.key);
        const maybeB = machineInLatest(daemonB.machine.key);
        if (Option.isNone(maybeA) || Option.isNone(maybeB)) return Option.none();
        const aEnabled = maybeA.value.folders.some((f) => f.path === daemonA.skillsFolder && f.enabled);
        const bEnabled = maybeB.value.folders.some((f) => f.path === daemonB.skillsFolder && f.enabled);
        return aEnabled && bEnabled ? Option.some(true) : Option.none();
      },
      label: "both folders enabled on dashboard",
      timeoutMs: 10_000,
    });

    if (typeof fileRoutes === "object") {
      const hasWinner = (daemon: DaemonHandle) => {
        const path = join(daemon.skillsFolder, racePath);
        return existsSync(path) && readFileSync(path, "utf8") === winningEdit;
      };
      await waitFor({
        check: () => (hasWinner(daemonA) && hasWinner(daemonB) ? Option.some(true) : Option.none()),
        label: () => `the newer service edit reaches both folders\nA logs:\n${daemonA.logs()}\nB logs:\n${daemonB.logs()}`,
        timeoutMs: 25_000,
      });
      expect(fileRoutes.writes).toEqual([{ machineKey: daemonA.machine.key, competing: 200, upload: 409 }]);
      expect(service.retiredRequests).toEqual([{ machineKey: daemonB.machine.key, route: "GET /files?since=0", status: 410 }]);
      const committed = Bun.spawnSync(["git", "show", `main:${racePath}`], { cwd: bareRepo, stdout: "pipe", stderr: "pipe" });
      expect(Option.fromNullOr(committed.exitCode)).toEqual(Option.some(0));
      expect(committed.stdout.toString()).toBe(winningEdit);
      return;
    }

    if (fileRoutes === "retired") {
      expect((await fetch(`${service.endpoint}/files?since=0`)).status).toBe(401);
      await waitFor({
        check: () => (service.retiredRequests.length >= 2 ? Option.some(true) : Option.none()),
        label: () => `both daemons attempt their final service sync\nA logs:\n${daemonA.logs()}\nB logs:\n${daemonB.logs()}`,
        timeoutMs: 15_000,
      });
      for (const machineKey of [daemonA.machine.key, daemonB.machine.key]) {
        const requests = service.retiredRequests.filter((item) => item.machineKey === machineKey);
        expect(requests).toEqual([{ machineKey, route: "GET /files?since=0", status: 410 }]);
      }
    }

    // Author a skill on machine A and add it via the matching CLI.
    const t0 = Date.now() - 60_000;
    const skillFileA = join(daemonA.skillsFolder, "foo", "SKILL.md");
    const skillFileB = join(daemonB.skillsFolder, "foo", "SKILL.md");
    mkdirSync(dirname(skillFileA), { recursive: true });
    const v1 = "---\nname: foo\ndescription: End-to-end test skill.\n---\n\n# Foo\n\nFirst version from machine A.\n";
    writeFileSync(skillFileA, v1);
    utimesSync(skillFileA, new Date(t0), new Date(t0));

    const added = await runCliCommand({ cliBinary: binaries.cli, args: ["add", "foo"], home: daemonA.home, shimDir });
    expect(added).toMatchObject({ exitCode: 0 });

    // Machine A reports the new repository head to the service, which tells machine B to pull `foo/SKILL.md`.
    await waitFor({
      check: () => (existsSync(skillFileB) && readFileSync(skillFileB, "utf8") === v1 ? Option.some(true) : Option.none()),
      label: () => `machine B pulls foo/SKILL.md\nA logs:\n${daemonA.logs()}\nB logs:\n${daemonB.logs()}`,
      timeoutMs: 25_000,
    });

    // Verify the service recorded the repository head commit.
    const repoStateResponse = await fetch(`${service.endpoint}/skills-repository`, {
      headers: { authorization: `Bearer ${service.devToken}`, [MACHINE_KEY_HEADER]: daemonA.machine.key },
    });
    expect(repoStateResponse.status).toBe(200);
    const repoState = Schema.decodeUnknownSync(SkillsRepositoryResponseSchema)(await repoStateResponse.json());
    expect(repoState.repository).toBe(repository);
    expect(repoState.organization).toBe(organization);
    expect(Option.isSome(repoState.head)).toBeTrue();
    const headAfterAdd = Option.getOrThrow(repoState.head).sha;

    // Verify `skill-sync list` on machine B lists the synced skill.
    const listed = await runCliCommand({ cliBinary: binaries.cli, args: ["list"], home: daemonB.home, shimDir });
    expect(listed).toMatchObject({ exitCode: 0 });
    expect(listed.output).toContain("foo");

    // Edit the skill on machine B with a strictly later modification time and verify machine A pulls it.
    const v2 = "---\nname: foo\ndescription: End-to-end test skill.\n---\n\n# Foo\n\nUpdated on machine B.\n";
    const folder = (daemon: DaemonHandle) =>
      Option.flatMap(machineInLatest(daemon.machine.key), (machine) =>
        Option.fromUndefinedOr(machine.folders.find((item) => item.path === daemon.skillsFolder && item.enabled)),
      );
    if (source === "candidate") {
      rmSync(skillFileA);
      mkdirSync(skillFileA);
      const conflict = await waitFor({
        check: () => Option.filter(folder(daemonA), (item) => item.state === "attention" && Option.contains(item.recovery, "manual")),
        label: "machine A reports the directory in place of foo/SKILL.md",
        timeoutMs: 15_000,
      });
      expect(Option.getOrThrow(conflict.detail)).toContain("A folder occupies the file path foo/SKILL.md.");
      service.refuseNextRepositoryRead.add(daemonA.machine.key);
      service.refuseNextRepositoryRead.add(daemonB.machine.key);
      writeFileSync(join(skillFileA, "notes.md"), "keep local");
    }
    const beforeOutage = dashboard.snapshots.length;
    writeFileSync(skillFileB, v2);
    utimesSync(skillFileB, new Date(t0 + 20_000), new Date(t0 + 20_000));

    if (source === "candidate") {
      const waiting = await waitFor({
        check: () =>
          Option.filter(
            folder(daemonB),
            (item) => service.refuseNextRepositoryRead.size === 0 && item.state === "attention" && Option.contains(item.recovery, "automatic"),
          ),
        label: "both daemons encounter a 503 and machine B reports automatic recovery",
        timeoutMs: 15_000,
      });
      expect(Option.getOrThrow(waiting.detail)).toContain("Syncing resumes automatically");
      expect(readFileSync(skillFileB, "utf8")).toBe(v2);
      await waitFor({
        check: () => Option.filter(folder(daemonB), (item) => item.state === "idle" && Option.isNone(item.recovery) && Option.isNone(item.detail)),
        label: "machine B retries without another edit and clears its warning",
        timeoutMs: 50_000,
      });
      // A later retry could re-report a conflict that disappeared during backoff. Check every intervening snapshot.
      for (const snapshot of dashboard.snapshots.slice(beforeOutage)) {
        const machine = Option.getOrThrow(Option.fromUndefinedOr(snapshot.machines.find((item) => item.key === daemonA.machine.key)));
        const maybeConflict = Option.fromUndefinedOr(machine.folders.find((item) => item.path === daemonA.skillsFolder));
        expect(Option.getOrThrow(maybeConflict)).toMatchObject({ enabled: true, state: "attention", recovery: Option.some("manual") });
      }
      expect(readFileSync(join(skillFileA, "notes.md"), "utf8")).toBe("keep local");
      rmSync(skillFileA, { recursive: true });
      writeFileSync(skillFileA, v1);
      utimesSync(skillFileA, new Date(t0), new Date(t0));
    }

    await waitFor({
      check: () => (existsSync(skillFileA) && readFileSync(skillFileA, "utf8") === v2 ? Option.some(true) : Option.none()),
      label: () => `machine A pulls updated foo/SKILL.md\nA logs:\n${daemonA.logs()}\nB logs:\n${daemonB.logs()}`,
      timeoutMs: 25_000,
    });

    if (source === "candidate") {
      await waitFor({
        check: () => Option.filter(folder(daemonA), (item) => item.state === "idle" && Option.isNone(item.recovery) && Option.isNone(item.detail)),
        label: "machine A clears its conflict after the file is restored",
        timeoutMs: 10_000,
      });
    }

    const repoAfterEditRes = await fetch(`${service.endpoint}/skills-repository`, {
      headers: { authorization: `Bearer ${service.devToken}`, [MACHINE_KEY_HEADER]: daemonA.machine.key },
    });
    const repoStateAfterEdit = Schema.decodeUnknownSync(SkillsRepositoryResponseSchema)(await repoAfterEditRes.json());
    expect(Option.getOrThrow(repoStateAfterEdit.head).sha).not.toBe(headAfterAdd);

    // Delete the skill on machine A and verify machine B removes its copy.
    rmSync(join(daemonA.skillsFolder, "foo"), { recursive: true, force: true });
    await waitFor({
      check: () => (!existsSync(join(daemonB.skillsFolder, "foo")) ? Option.some(true) : Option.none()),
      label: () => `machine B deletes foo\nA logs:\n${daemonA.logs()}\nB logs:\n${daemonB.logs()}`,
      timeoutMs: 25_000,
    });

    // Rename machine A on the dashboard, and verify a duplicate ID is refused.
    dashboard.socket.send(JSON.stringify({ type: "renameMachine", machineKey: daemonA.machine.key, id: "alpha" }));
    await waitFor({
      check: () =>
        Option.contains(
          Option.flatMap(machineInLatest(daemonA.machine.key), (m) => m.id),
          "alpha",
        )
          ? Option.some(true)
          : Option.none(),
      label: "machine A renamed to alpha",
      timeoutMs: 10_000,
    });

    const eventsBeforeRefusal = dashboard.events.length;
    dashboard.socket.send(JSON.stringify({ type: "renameMachine", machineKey: daemonA.machine.key, id: "machine-b" }));
    const keyA = daemonA.machine.key;
    const refused = await waitFor({
      check: () => {
        const recent = dashboard.events.slice(eventsBeforeRefusal);
        return Option.fromUndefinedOr(recent.find((event) => event.type === "machineRenameRefused" && Option.contains(event.machineKey, keyA)));
      },
      label: "duplicate machine rename refusal",
      timeoutMs: 10_000,
    });
    expect(Option.isSome(refused.reason)).toBeTrue();

    // Sign machine B out via the matching CLI and verify it goes offline.
    const loggedOut = await runCliCommand({ cliBinary: binaries.cli, args: ["logout"], home: daemonB.home, shimDir });
    expect(loggedOut).toMatchObject({ exitCode: 0 });
    expect(loggedOut.output).toContain("Signed out; the token is revoked.");

    await waitFor({
      check: () => (Option.exists(machineInLatest(daemonB.machine.key), (m) => !m.online) ? Option.some(true) : Option.none()),
      label: "machine B offline after logout",
      timeoutMs: 10_000,
    });
    if (fileRoutes === "retired") expect(service.retiredRequests).toHaveLength(2);
  } finally {
    globalThis.fetch = originalFetch;
    if (Option.isSome(maybeDashboard)) maybeDashboard.value.close();
    if (Option.isSome(maybeDaemonA)) await maybeDaemonA.value.stop();
    if (Option.isSome(maybeDaemonB)) await maybeDaemonB.value.stop();
    await service.stop();
    rmSync(root, { recursive: true, force: true });
  }
}

test("enforces machine-bound tokens, CAS skills-repository heads, Discord bot validation, and Slack logout revocation end-to-end", async () => {
  const organization = "test-org";
  const repository = `${organization}/skills`;
  const service = startService({
    devToken: "devtok",
    skillsRepository: repository,
    skillsRepositoryOrganization: organization,
    fileRoutes: "available",
  });
  const socketsToClose: WebSocket[] = [];

  try {
    const machineA = jiveMachine();
    const machineB = jiveMachine();
    const deviceTokenA = "device-token-owned-by-a";
    service.db.run("INSERT INTO machines (key, id, created_at, needs_id) VALUES (?, ?, 0, 0)", [machineA.key, "alpha"]);
    service.db.run("INSERT INTO device_tokens (token_hash, machine_key, created_at) VALUES (?, ?, 0)", [await sha256Hex(deviceTokenA), machineA.key]);

    // Start a signed session as machine A.
    const challengeResp = await fetch(`${service.endpoint}/cli/session-challenges`, {
      method: "POST",
      headers: { authorization: `Bearer ${deviceTokenA}` },
    });
    expect(challengeResp.status).toBe(200);
    const { challenge } = Schema.decodeUnknownSync(ChallengeResponseSchema)(await challengeResp.json());
    const sessionResp = await fetch(`${service.endpoint}/cli/sessions`, {
      method: "POST",
      headers: { authorization: `Bearer ${deviceTokenA}`, [MACHINE_KEY_HEADER]: machineA.key, "content-type": "application/json" },
      body: JSON.stringify({ challenge, signature: machineA.sign(machineSessionMessage(challenge)) }),
    });
    expect(sessionResp.status).toBe(200);
    const { sessionToken } = Schema.decodeUnknownSync(SessionResponseSchema)(await sessionResp.json());

    const headersA = { authorization: `Bearer ${sessionToken}`, [MACHINE_KEY_HEADER]: machineA.key, "content-type": "application/json" };
    const headersB = { authorization: `Bearer ${sessionToken}`, [MACHINE_KEY_HEADER]: machineB.key, "content-type": "application/json" };

    // Session works for A, refuses B naming A (including new session attempts and /daemon), and refuses missing machine key with 426.
    expect((await fetch(`${service.endpoint}/skills-repository`, { headers: headersA })).status).toBe(200);
    const mismatched = await fetch(`${service.endpoint}/skills-repository`, { headers: headersB });
    expect(mismatched.status).toBe(MACHINE_MISMATCH_STATUS);
    expect(Schema.decodeUnknownSync(MachineMismatchResponseSchema)(await mismatched.json()).tokenMachine).toBe("alpha");
    const missingKeyRes = await fetch(`${service.endpoint}/skills-repository`, { headers: { authorization: `Bearer ${sessionToken}` } });
    expect(missingKeyRes.status).toBe(UPGRADE_REQUIRED_STATUS);
    const challengeForBRes = await fetch(`${service.endpoint}/cli/session-challenges`, {
      method: "POST",
      headers: { authorization: `Bearer ${deviceTokenA}` },
    });
    const challengeForB = Schema.decodeUnknownSync(ChallengeResponseSchema)(await challengeForBRes.json()).challenge;
    const sessionForB = await fetch(`${service.endpoint}/cli/sessions`, {
      method: "POST",
      headers: { authorization: `Bearer ${deviceTokenA}`, [MACHINE_KEY_HEADER]: machineB.key, "content-type": "application/json" },
      body: JSON.stringify({ challenge: challengeForB, signature: machineB.sign(machineSessionMessage(challengeForB)) }),
    });
    expect(sessionForB.status).toBe(MACHINE_MISMATCH_STATUS);
    expect(Schema.decodeUnknownSync(MachineMismatchResponseSchema)(await sessionForB.json()).tokenMachine).toBe("alpha");
    expect((await fetch(`${service.endpoint}/daemon`, { headers: { ...headersB, upgrade: "websocket" } })).status).toBe(MACHINE_MISMATCH_STATUS);

    // Connect daemon A and verify CAS head movement broadcasts `changed` to connected daemons.
    const daemonA = openSocket(`${service.endpoint.replace("http", "ws")}/daemon`, { ...headersA, [DAEMON_VERSION_HEADER]: "0.60.0" });
    socketsToClose.push(daemonA);
    const daemonMessages: string[] = [];
    daemonA.onmessage = (event) => {
      if (typeof event.data === "string") daemonMessages.push(event.data);
    };
    await new Promise((resolve, reject) => {
      daemonA.onopen = resolve;
      daemonA.onerror = reject;
    });

    const commit1 = "a".repeat(40);
    const commit2 = "b".repeat(40);
    const nullFrom = Schema.encodeSync(Schema.Struct({ from: Schema.OptionFromNullOr(Schema.String), to: Schema.String }))({
      from: Option.none(),
      to: commit1,
    });
    const moved1Res = await fetch(`${service.endpoint}/skills-repository/head`, {
      method: "PUT",
      headers: headersA,
      body: JSON.stringify(nullFrom),
    });
    const moved1 = Schema.decodeUnknownSync(HeadMovedResponseSchema)(await moved1Res.json());
    expect(moved1.moved).toBeTrue();
    expect(Option.map(moved1.head, (h) => h.sha)).toEqual(Option.some(commit1));

    await waitFor({
      check: () => (daemonMessages.some((msg) => msg === JSON.stringify({ type: "changed" })) ? Option.some(true) : Option.none()),
      label: "hub broadcasts changed on repository head update",
      timeoutMs: 5_000,
    });

    // Stale CAS update does not move head back.
    const staleRes = await fetch(`${service.endpoint}/skills-repository/head`, {
      method: "PUT",
      headers: headersA,
      body: JSON.stringify({ from: "c".repeat(40), to: commit2 }),
    });
    const stale = Schema.decodeUnknownSync(HeadMovedResponseSchema)(await staleRes.json());
    expect(stale.moved).toBeFalse();
    expect(Option.map(stale.head, (h) => h.sha)).toEqual(Option.some(commit1));

    // Seed a real browser session for Slack & Discord delivery checks.
    const devSessionRes = await fetch(`${service.endpoint}/dev/session?token=${service.devToken}`, { redirect: "manual" });
    const cookieName = Option.getOrThrow(Option.fromUndefinedOr(Option.getOrThrow(Option.fromNullOr(devSessionRes.headers.get("set-cookie"))).split("=")[0]));
    const slackSession = crypto.randomUUID();
    service.db.run("INSERT INTO sessions VALUES (?, 0, ?)", [await sha256Hex(slackSession), Date.now() + 60_000]);
    const sessionCookie = `${cookieName}=${slackSession}`;

    const page = await connectDashboard(service.endpoint, sessionCookie);
    socketsToClose.push(page.socket);

    // Discord bot token: refused before daemon reports bot capability, delivered once reported, invalid token refused.
    const discordToken = `not-a-real-bot-token.${"x".repeat(50)}`;
    page.socket.send(JSON.stringify({ type: "setDiscordBotToken", machineKey: machineA.key, token: discordToken }));
    const isOldDaemonDiscordRefusal = (event: DashboardMessageEvent): boolean =>
      event.type === "discordBotTokenNotDelivered" &&
      Option.contains(event.machineKey, machineA.key) &&
      Option.exists(event.reason, (reason) => reason.includes("before 0.25.0"));
    await waitFor({
      check: () => Option.fromUndefinedOr(page.events.find(isOldDaemonDiscordRefusal)),
      label: "refusal before daemon reports discordBot",
      timeoutMs: 5_000,
    });

    daemonA.send(JSON.stringify({ type: "discordBot", bot: { state: "none" } }));
    daemonA.send(JSON.stringify({ type: "slackBot", bot: { state: "none" } }));
    const slackConnection = await waitFor({
      check: () =>
        Option.flatMap(Option.fromUndefinedOr(page.snapshots.at(-1)), (snap) =>
          Option.flatMap(Option.fromUndefinedOr(snap.machines.find((m) => m.key === machineA.key)), (m) =>
            Option.exists(m.discordBot, (b) => b.state === "none") ? m.slackConnection : Option.none(),
          ),
        ),
      label: "machine A reports discordBot none and slackConnection",
      timeoutMs: 5_000,
    });

    page.socket.send(JSON.stringify({ type: "setDiscordBotToken", machineKey: machineA.key, token: discordToken }));
    const expectedDiscord = JSON.stringify({ type: "setDiscordBotToken", token: discordToken });
    await waitFor({
      check: () => (daemonMessages.includes(expectedDiscord) ? Option.some(true) : Option.none()),
      label: "Discord token forwarded to daemon A",
      timeoutMs: 5_000,
    });

    // Slack token pair delivered while signed in, refused after logout, and never leaked to dashboards.
    const slackTokens = { botToken: `xoxb-${"b".repeat(30)}`, userToken: `xoxp-${"p".repeat(30)}` };
    const setSlack = JSON.stringify({ type: "setSlackTokens", machineKey: machineA.key, slackConnection, ...slackTokens });
    const expectedSlack = JSON.stringify({ type: "setSlackTokens", ...slackTokens });
    page.socket.send(setSlack);
    await waitFor({
      check: () => (daemonMessages.includes(expectedSlack) ? Option.some(true) : Option.none()),
      label: "Slack tokens forwarded to daemon A",
      timeoutMs: 5_000,
    });

    await fetch(`${service.endpoint}/logout`, { method: "POST", headers: { cookie: sessionCookie }, redirect: "manual" });
    const slackDeliveriesBefore = daemonMessages.filter((msg) => msg.includes("setSlackTokens")).length;
    page.socket.send(setSlack);
    await waitFor({
      check: () => Option.fromUndefinedOr(page.events.find((event) => event.type === "slackTokensNotDelivered")),
      label: "Slack tokens refused after logout",
      timeoutMs: 5_000,
    });
    expect(daemonMessages.filter((msg) => msg.includes("setSlackTokens")).length).toBe(slackDeliveriesBefore);

    const allDashboardTraffic = page.rawMessages.join("\n");
    for (const secret of [discordToken, slackTokens.botToken, slackTokens.userToken, slackSession, deviceTokenA, sessionToken]) {
      expect(allDashboardTraffic).not.toContain(secret);
    }

    // Revoking the device token immediately invalidates the active session.
    const revokedRes = await fetch(`${service.endpoint}/cli/token`, { method: "DELETE", headers: { authorization: `Bearer ${deviceTokenA}` } });
    expect(revokedRes.status).toBe(200);
    expect((await fetch(`${service.endpoint}/skills-repository`, { headers: headersA })).status).toBe(401);
  } finally {
    for (const ws of socketsToClose) ws.close();
    await service.stop();
  }
}, 30_000);
