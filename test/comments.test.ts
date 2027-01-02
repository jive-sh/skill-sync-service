import { expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { Database, type SQLQueryBindings } from "bun:sqlite";
import { Option, Predicate, Schema } from "effect";
import type { DaemonAttachment } from "../src/attachment";
import { encodeAttachment } from "../src/attachment";
import { DriveComments } from "../src/comments/drive";
import { DiscordGateway } from "../src/comments/gateway";
import { CommentDelivery, recipient } from "../src/comments/delivery";
import { routes, scope } from "../src/comments/events";
import { reconcile } from "../src/comments/reconcile";
import { MAX_WEBHOOK_BYTES, webhook } from "../src/comments/webhooks";
import type { Env } from "../src/env";
import type { Hub } from "../src/hub";
import { requestJson } from "../src/http";
import { FigmaSignIn } from "../src/oauth/figma";
import { sha256Hex } from "../src/util";
import { storageSql } from "./d1";

function unused(name: string): never {
  throw new Error(`Unexpected ${name} in test`);
}

function makeFetch(handler: (url: string, init: RequestInit) => Promise<Response>): typeof fetch {
  return Object.assign(
    (input: string | URL | Request, init: RequestInit = {}) => handler(typeof input === "string" ? input : input instanceof URL ? input.href : input.url, init),
    { preconnect: fetch.preconnect },
  );
}

test("provider requests keep the form, authorization and redirect policy without sending tracing headers", async () => {
  const asked: Array<{ readonly url: string; readonly init: RequestInit }> = [];
  const transport = makeFetch(async (url, init) => {
    asked.push({ url, init });
    return Response.json({ limited: true }, { status: 429, headers: { "retry-after": "7" } });
  });
  const target = "https://example.test/provider?path=a%2Fb";
  const form = new URLSearchParams({ code: "a+b & c" });
  const response = await requestJson(
    target,
    {
      method: "POST",
      redirect: "error",
      headers: { authorization: "Basic fixture", "content-type": "application/x-www-form-urlencoded" },
      body: form,
      signal: AbortSignal.timeout(8000),
      readErrorBody: true,
    },
    transport,
  );
  expect(asked).toHaveLength(1);
  const { url, init } = Option.getOrThrow(Option.fromUndefinedOr(asked[0]));
  expect(url).toBe(target);
  expect(Option.fromUndefinedOr(init.method)).toEqual(Option.some("POST"));
  expect(Option.fromUndefinedOr(init.redirect)).toEqual(Option.some("error"));
  const headers = new Request(url, { headers: Option.getOrThrow(Option.fromUndefinedOr(init.headers)) }).headers;
  expect(Object.fromEntries(headers)).toEqual({ authorization: "Basic fixture", "content-type": "application/x-www-form-urlencoded" });
  expect(String(Option.getOrThrow(Option.fromNullishOr(init.body)))).toBe("code=a%2Bb+%26+c");
  expect(response.status).toBe(429);
  expect(Option.fromNullOr(response.headers.get("retry-after"))).toEqual(Option.some("7"));
  expect(response.maybeBody).toEqual(Option.some({ limited: true }));
});

test("a deadline aborts an in-progress JSON body and preserves the received status", async () => {
  const deadline = new AbortController();
  const reading = Promise.withResolvers<AbortSignal>();
  const transport = makeFetch(async (_, init) => {
    const signal = Option.getOrThrow(Option.fromNullishOr(init.signal));
    const body = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          signal.addEventListener("abort", () => controller.error(new Error("cancelled")), { once: true });
          reading.resolve(signal);
        },
      },
      { highWaterMark: 0 },
    );
    return new Response(body, { status: 202 });
  });
  const pending = requestJson("https://example.test/slow", { redirect: "follow", signal: deadline.signal }, transport);
  const signal = await reading.promise;
  expect(signal.aborted).toBeFalse();
  deadline.abort();
  const response = await pending;
  expect(signal.aborted).toBeTrue();
  expect(response.status).toBe(202);
  expect(Option.isNone(response.maybeBody)).toBeTrue();
});

test("a public GET follows redirects and rejects an empty or malformed body without losing a valid JSON false", async () => {
  for (const body of ["", "broken", "false"]) {
    const transport = makeFetch(async (_, init) => {
      expect(Option.fromUndefinedOr(init.method)).toEqual(Option.some("GET"));
      expect(Option.fromUndefinedOr(init.redirect)).toEqual(Option.some("follow"));
      return new Response(body);
    });
    const reply = await requestJson("https://example.test/public", { redirect: "follow", signal: AbortSignal.timeout(3000) }, transport);
    expect(reply.maybeBody).toEqual(body === "false" ? Option.some(false) : Option.none());
  }
});

test("failed channel lookups preserve retry headers without reading an error body", async () => {
  let read = false;
  const transport = makeFetch(async () => {
    const body = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          read = true;
          controller.close();
        },
      },
      { highWaterMark: 0 },
    );
    return new Response(body, { status: 429, headers: { "retry-after": "15" } });
  });
  const response = await requestJson(
    "https://example.test/channel",
    { method: "GET", redirect: "error", headers: { authorization: "Bot fixture" }, signal: AbortSignal.timeout(5000) },
    transport,
  );
  expect(response.status).toBe(429);
  expect(Option.fromNullOr(response.headers.get("retry-after"))).toEqual(Option.some("15"));
  expect(read).toBeFalse();
});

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

function makeStorage(data: Map<string, unknown>, maybeSql: Option.Option<SqlStorage> = Option.none()): DurableObjectStorage {
  const get: DurableObjectStorage["get"] = async (keyOrKeys: string | string[]) => {
    if (Array.isArray(keyOrKeys)) return unused("storage.get(keys)");
    if (!data.has(keyOrKeys)) return;
    return JSON.parse(JSON.stringify(data.get(keyOrKeys)));
  };
  const put: DurableObjectStorage["put"] = async (...args: ReadonlyArray<unknown>) => {
    const maybeKey = Option.fromUndefinedOr(args[0]);
    if (Option.isSome(maybeKey) && typeof maybeKey.value === "string") {
      data.set(maybeKey.value, args[1]);
    }
  };
  const del: DurableObjectStorage["delete"] = async (keyOrKeys: string | string[]) => {
    if (Array.isArray(keyOrKeys)) return unused("storage.delete(keys)");
    return JSON.parse(JSON.stringify(data.delete(keyOrKeys)));
  };
  return {
    get,
    put,
    delete: del,
    list: () => unused("storage.list"),
    deleteAll: () => unused("storage.deleteAll"),
    transaction: () => unused("storage.transaction"),
    getAlarm: async () => 1,
    setAlarm: async () => {},
    deleteAlarm: async () => {},
    sync: async () => {},
    get sql(): SqlStorage {
      return Option.getOrElse(maybeSql, () => unused("storage.sql"));
    },
    get kv(): SyncKvStorage {
      return unused("storage.kv");
    },
    transactionSync: () => unused("storage.transactionSync"),
    getCurrentBookmark: () => unused("storage.getCurrentBookmark"),
    getBookmarkForTime: () => unused("storage.getBookmarkForTime"),
    onNextSessionRestoreBookmark: () => unused("storage.onNextSessionRestoreBookmark"),
  };
}

function makeState(storage: DurableObjectStorage, getWebSockets: (tag: string) => WebSocket[]): DurableObjectState {
  return {
    storage,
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

function makeAuthD1(check: (hash: string, machineKey: string) => boolean): D1Database {
  const meta: D1Meta & Record<string, unknown> = {
    duration: 0,
    size_after: 0,
    rows_read: 0,
    rows_written: 0,
    last_row_id: 0,
    changed_db: false,
    changes: 0,
  };
  const makeStatement = (values: ReadonlyArray<unknown>): D1PreparedStatement => ({
    bind: (...nextValues) => makeStatement(nextValues),
    all: async () => {
      const maybeHash = Option.fromUndefinedOr(values[0]);
      const maybeMachineKey = Option.fromUndefinedOr(values[1]);
      const results =
        Option.isSome(maybeHash) &&
        Option.isSome(maybeMachineKey) &&
        typeof maybeHash.value === "string" &&
        typeof maybeMachineKey.value === "string" &&
        check(maybeHash.value, maybeMachineKey.value)
          ? [{ token_hash: maybeHash.value }]
          : [];
      return JSON.parse(JSON.stringify({ results, success: true, meta }));
    },
    run: () => unused("D1PreparedStatement.run"),
    first: () => unused("D1PreparedStatement.first"),
    raw: () => unused("D1PreparedStatement.raw"),
  });
  return {
    prepare: () => makeStatement([]),
    batch: () => unused("D1Database.batch"),
    exec: () => unused("D1Database.exec"),
    dump: () => unused("D1Database.dump"),
    withSession: () => unused("D1Database.withSession"),
  };
}

class FakeSocket extends EventTarget implements WebSocket {
  readonly CONNECTING = 0;
  readonly OPEN = 1;
  readonly CLOSING = 2;
  readonly CLOSED = 3;
  readonly url = "wss://gateway.discord.gg";
  readonly URL = "wss://gateway.discord.gg";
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
  private attachment: unknown = {};
  private readonly onSend: (text: string) => void;

  constructor(onSend: (text: string) => void, getAttachment: () => unknown = () => ({})) {
    super();
    this.onSend = onSend;
    this.deserializeAttachment = getAttachment;
  }

  accept(): void {}
  serializeAttachment(value: unknown): void {
    this.attachment = value;
  }
  deserializeAttachment(): unknown {
    return this.attachment;
  }
  send(data: string | ArrayBuffer | ArrayBufferView): void {
    if (typeof data === "string") this.onSend(data);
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
  frame(value: object): void {
    this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(value) }));
  }
}

const nullSubmittedAt = Schema.encodeSync(Schema.Struct({ submittedAt: Schema.OptionFromNullOr(Schema.Never) }))({ submittedAt: Option.none() });
const nullData = Schema.encodeSync(Schema.Struct({ d: Schema.OptionFromNullOr(Schema.Never) }))({ d: Option.none() });
const ChannelWatchSchema = Schema.fromJsonString(Schema.Struct({ id: Schema.String, token: Schema.String }));
const OutboxEventSchema = Schema.fromJsonString(
  Schema.Struct({
    id: Schema.String,
    type: Schema.String,
    platform: Schema.String,
    createdAt: Schema.Number,
    fallback: Schema.Boolean,
  }),
);

const route = {
  id: "room",
  organization: "org",
  deviceHash: "a".repeat(64),
  platform: "slack",
  secret: "test signing key",
  appId: "APP",
  tenant: "TEAM",
  resource: "CHANNEL",
  botToken: "never-forward",
} as const;
const slack = {
  type: "event_callback",
  team_id: "TEAM",
  api_app_id: "APP",
  event_id: "event",
  event: { type: "message", channel: "CHANNEL", ts: "120.500", text: "private" },
};
const hmac = (body: string) => createHmac("sha256", route.secret).update(body).digest("hex");
const request = (data: unknown = slack, stamp = String(Math.floor(Date.now() / 1000))) => {
  const body = JSON.stringify(data);
  return new Request("https://example.test/comments/room", {
    method: "POST",
    body,
    headers: { "x-slack-request-timestamp": stamp, "x-slack-signature": "v0=" + hmac("v0:" + stamp + ":" + body) },
  });
};
const memory = () => {
  const data = new Map<string, unknown>();
  return { data, storage: makeStorage(data) };
};

test("Drive verifies each channel before reading all changed comment pages and checkpoints only a complete read", async () => {
  const { storage, data } = memory();
  const r = { ...route, platform: "google-doc", clientId: "id", clientSecret: "secret", refreshToken: "refresh" } as const;
  let maybeChannel: Option.Option<{ readonly id: string; readonly token: string }> = Option.none();
  let pages = 0;
  const received: string[] = [];
  const time = new Date().toISOString();
  const fake = makeFetch(async (input, init) => {
    const url = new URL(input);
    if (url.origin === "https://oauth2.googleapis.com") return Response.json({ access_token: "fixture", expires_in: 3600 });
    expect(url.origin).toBe("https://www.googleapis.com");
    if (url.pathname.endsWith("/watch")) {
      const parsed = Schema.decodeUnknownSync(ChannelWatchSchema)(String(Option.getOrThrow(Option.fromNullishOr(init.body))));
      maybeChannel = Option.some(parsed);
      return Response.json({ id: parsed.id, resourceId: "file", expiration: String(Date.now() + 86400000) });
    }
    pages++;
    const post = { id: "root", createdTime: time, modifiedTime: time };
    if (!url.searchParams.has("pageToken")) return Response.json({ comments: [post], nextPageToken: "next" });
    if (pages === 2) return new Response("", { status: 503 });
    return Response.json({
      comments: [{ ...post, id: "second", createdTime: new Date(Date.now() - 3600000).toISOString(), replies: [{ ...post, id: "reply" }] }],
    });
  });
  const drive = new DriveComments(
    storage,
    async (_, event) => {
      received.push(event.post);
    },
    fake,
  );
  await drive.renew(r);
  const channel = Option.getOrThrow(maybeChannel);
  const headers = new Headers({
    "x-goog-channel-id": channel.id,
    "x-goog-channel-token": "wrong",
    "x-goog-resource-id": "file",
    "x-goog-resource-state": "update",
    "x-goog-message-number": "8",
  });
  expect(await drive.notify(r, headers)).toBe(false);
  expect(pages).toBe(0);
  headers.set("x-goog-channel-token", channel.token);
  await expect(drive.notify(r, headers)).rejects.toThrow();
  expect(data.has("drive:" + scope(r))).toBe(false);
  expect(await drive.notify(r, headers)).toBe(true);
  expect(received).toEqual(["root", "root", "reply", "second"]);
  expect(data.get("drive:" + scope(r))).toBe(Date.parse(time));
  expect(await drive.notify(r, headers)).toBe(true);
  expect(pages).toBe(4);
  expect(JSON.stringify([...data.values()])).not.toContain(channel.token);
});

test("Confluence rotates replies and keeps the time since each thread was checked", async () => {
  const { storage } = memory();
  const page = { ...route, platform: "confluence", tenant: "https://org.atlassian.net", resource: "3", issuer: "app", authorization: "test" } as const;
  const now = Date.now();
  const sent: string[] = [];
  const fake = makeFetch(async (url) => {
    const path = new URL(url).pathname;
    if (path.includes("footer-comments")) return Response.json({ results: [] });
    if (path.includes("/pages/")) return Response.json({ results: [{ id: "4" }, { id: "5" }, { id: "6" }] });
    return Response.json({ results: path.includes("/6/children") ? [{ id: "7", createdAt: new Date(now - 20000).toISOString() }] : [] });
  });
  const check = (since: number) =>
    reconcile(
      page,
      async (_, e) => {
        sent.push(e.post);
      },
      since,
      fake,
      Option.some(storage),
    );
  await check(now - 30000);
  expect(sent).toEqual([]);
  await check(now);
  expect(sent).toEqual(["7"]);
});

test("an offline Slack reaction change wakes just its message once without dating the reaction", async () => {
  const { storage } = memory();
  const sent: unknown[] = [];
  let count = 1;
  const fake = makeFetch(async (url, init) => {
    if (url.endsWith("/auth.test")) {
      expect(Option.fromUndefinedOr(init.method)).toEqual(Option.some("POST"));
      return Response.json({ ok: true, team_id: route.tenant });
    }
    return Response.json({ ok: true, messages: [{ ts: "2.500", bot_id: "BOT", reactions: [{ name: "+1", count }] }] });
  });
  const check = () =>
    reconcile(
      route,
      async (_, event) => {
        sent.push(event);
      },
      30000,
      fake,
      Option.some(storage),
    );
  await check();
  expect(sent).toEqual([]);
  count++;
  await check();
  await check();
  expect(sent).toEqual([{ kind: "reaction", conversation: "2.500", post: "2.500", fallback: true }]);
});

test("reconciliation refuses a mismatched installation before fetching any messages", async () => {
  const targets = [
    route,
    { ...route, platform: "discord", botId: "77" },
    { ...route, platform: "github", resource: "owner/repo", tenant: "42", token: "test" },
  ] as const;
  for (const target of targets) {
    const sent: unknown[] = [];
    let calls = 0;
    const fake = makeFetch(async () => {
      calls++;
      return Response.json({
        ok: true,
        team_id: "OTHER",
        id: "CHANNEL",
        guild_id: "OTHER",
        data: { repository: { databaseId: 43, nameWithOwner: "owner/repo", pullRequests: { nodes: [] } } },
      });
    });
    await expect(
      reconcile(
        target,
        async (_, event) => {
          sent.push(event);
        },
        0,
        fake,
      ),
    ).rejects.toThrow("does not match");
    expect(calls).toBe(1);
    expect(sent).toEqual([]);
  }
});

test("GitHub checks submitted reviews against the checkpoint and keeps creation time separate", async () => {
  const target = { ...route, platform: "github", tenant: "42", resource: "owner/repo", token: "test" } as const;
  const now = Date.now();
  const review = { id: "review", createdAt: new Date(now - 60000).toISOString(), submittedAt: new Date(now).toISOString() };
  const fake = makeFetch(async (url) =>
    url.endsWith("/graphql")
      ? Response.json({
          data: {
            repository: {
              databaseId: 42,
              nameWithOwner: target.resource,
              pullRequests: {
                nodes: [
                  {
                    number: 7,
                    reviews: { nodes: [review, { ...review, id: "draft", ...nullSubmittedAt }, { ...review, id: "old", submittedAt: review.createdAt }] },
                  },
                ],
              },
            },
          },
        })
      : Response.json([]),
  );
  const sent: unknown[] = [];
  await reconcile(
    target,
    async (_, event) => {
      sent.push(event);
    },
    now - 30000,
    fake,
  );
  expect(sent).toEqual([{ kind: "comment", conversation: "7", post: "review", createdAt: (now - 60000) / 1000, fallback: true }]);
});

test("the 30-second Discord check finds missed replies only in the organization's own changed threads", async () => {
  const r = { ...route, platform: "discord", tenant: "123", botId: "77", resource: "12" } as const;
  const now = Date.now();
  const thread = { id: "34", guild_id: "123", owner_id: "77", parent_id: "12", last_message_id: String(BigInt(now - 1420070400000) << 22n) };
  const urls: string[] = [];
  const fake = makeFetch(async (url) => {
    const path = new URL(url).pathname;
    urls.push(path);
    if (path.endsWith("/channels/12")) return Response.json({ id: "12", guild_id: "123" });
    if (path.endsWith("/threads/active")) {
      return Response.json({
        threads: [
          thread,
          { ...thread, id: "56", parent_id: "99" },
          { ...thread, id: "67", owner_id: "99" },
          { ...thread, id: "78", last_message_id: "1" },
          { ...thread, id: "89", guild_id: "999" },
        ],
      });
    }
    const message = { id: "55", timestamp: new Date(now).toISOString(), channel_id: "34", author: {} };
    return Response.json([message, { ...message, author: { bot: true } }]);
  });
  const sent: unknown[] = [];
  await reconcile(
    r,
    async (_, event) => {
      sent.push(event);
    },
    now - 30000,
    fake,
  );
  expect(urls).toEqual(["/api/v10/channels/12", "/api/v10/channels/12/messages", "/api/v10/guilds/123/threads/active", "/api/v10/channels/34/messages"]);
  expect(sent).toEqual([{ kind: "comment", conversation: "34", post: "55", createdAt: now / 1000, fallback: true }]);
});

test("Discord resumes at the persisted sequence, skips other guilds and forwards reactions without a made-up time", async () => {
  const { storage, data } = memory();
  const r = { ...route, platform: "discord", tenant: "123", botId: "77", resource: "12" } as const;
  const frames: unknown[] = [];
  const notices: unknown[] = [];
  const makeWs = () => new FakeSocket((text) => frames.push(JSON.parse(text)));
  const first = makeWs();
  const gateway = (ws: FakeSocket) =>
    new DiscordGateway(
      [r],
      storage,
      async (_, event) => {
        notices.push(event);
      },
      () => ws,
    );
  await gateway(first).connect();
  const hello = { op: 10, d: { heartbeat_interval: 41000 } };
  first.frame(hello);
  expect(Option.getOrThrow(Option.fromUndefinedOr(frames[0]))).toMatchObject({ op: 2, d: { intents: 1 | 512 | 1024 } });
  first.frame({ op: 0, t: "READY", s: 1, d: { session_id: "session", resume_gateway_url: "wss://gateway-us-east1-b.discord.gg", user: { id: "77" } } });
  const reaction = { guild_id: "123", channel_id: "12", message_id: "34", user_id: "56" };
  first.frame({ op: 0, t: "MESSAGE_REACTION_ADD", s: 2, d: { ...reaction, guild_id: "999" } });
  first.frame({ op: 0, t: "MESSAGE_REACTION_ADD", s: 3, d: reaction });
  first.frame({
    op: 0,
    t: "GUILD_CREATE",
    s: 4,
    d: {
      id: "123",
      channels: [{ id: "12" }, { id: "900" }],
      threads: [
        { id: "800", parent_id: "12", owner_id: "77" },
        { id: "700", parent_id: "12", owner_id: "78" },
      ],
    },
  });
  const post = { guild_id: "123", id: "456", author: { id: "56" }, timestamp: "2026-01-01T00:00:00Z" };
  for (const [index, channel_id] of ["900", "700", "800"].entries()) {
    first.frame({ op: 0, t: "MESSAGE_CREATE", s: index + 5, d: { ...post, channel_id } });
  }
  await Bun.sleep(1);
  first.frame({ op: 7, ...nullData });
  expect(notices).toEqual([
    { kind: "reaction", conversation: "12", post: "34", fallback: false },
    { kind: "comment", conversation: "800", post: "456", fallback: false, createdAt: Date.parse(post.timestamp) / 1000 },
  ]);
  expect(JSON.stringify([...data.values()])).not.toContain(r.botToken);
  const second = makeWs();
  await gateway(second).connect();
  second.frame(hello);
  expect(Option.getOrThrow(Option.fromUndefinedOr(frames.at(-1)))).toMatchObject({ op: 6, d: { session_id: "session", seq: 7 } });
  second.frame({ op: 7, ...nullData });
});

test.each([429, 503])("Discord retries a failed thread lookup (%d) before checkpointing that dispatch", async (status) => {
  const { storage, data } = memory();
  const r = { ...route, platform: "discord", tenant: "123", botId: "77", resource: "12" } as const;
  const frames: unknown[] = [];
  const sent: unknown[] = [];
  let attempts = 0;
  const lookup = makeFetch(async () =>
    ++attempts === 1 ? new Response("", { status }) : Response.json({ id: "34", guild_id: "123", parent_id: "12", owner_id: "77" }),
  );
  const session = async () => {
    const ws = new FakeSocket((text) => frames.push(JSON.parse(text)));
    await new DiscordGateway(
      [r],
      storage,
      async (_, event) => {
        sent.push(event);
      },
      () => ws,
      lookup,
    ).connect();
    ws.frame({ op: 10, d: { heartbeat_interval: 41000 } });
    return ws;
  };
  const first = await session();
  first.frame({ op: 0, t: "READY", s: 1, d: { session_id: "session", resume_gateway_url: "wss://gateway.discord.gg", user: { id: "77" } } });
  const event = {
    op: 0,
    t: "MESSAGE_CREATE",
    s: 2,
    d: { guild_id: "123", channel_id: "34", id: "56", timestamp: "2026-01-01T00:00:00Z", author: { id: "89" } },
  };
  first.frame(event);
  first.frame({ op: 0, t: "IGNORED", s: 3, d: {} });
  await Bun.sleep(5);
  expect(first.readyState).toBe(3);
  expect(Option.getOrThrow(Option.fromUndefinedOr([...data.values()][0]))).toMatchObject({ sequence: 1 });
  expect(sent).toEqual([]);
  const second = await session();
  expect(Option.getOrThrow(Option.fromUndefinedOr(frames.at(-1)))).toMatchObject({ op: 6, d: { seq: 1 } });
  second.frame(event);
  await Bun.sleep(5);
  expect(Option.getOrThrow(Option.fromUndefinedOr([...data.values()][0]))).toMatchObject({ sequence: 2 });
  expect(sent).toEqual([expect.objectContaining({ post: "56", conversation: "34" })]);
  second.frame({ op: 7, ...nullData });
});

const device: DaemonAttachment = {
  kind: "daemon",
  machineKey: "K".repeat(43),
  deviceHash: route.deviceHash,
  connection: "first",
  version: Option.none(),
  discordBot: Option.none(),
  slackBot: Option.none(),
};

test("alternate names and tenant labels cannot give one resource a second recipient", () => {
  const github = { ...route, platform: "github", token: "fixture", tenant: "42", resource: "Owner/Repo" };
  const drive = { ...route, platform: "google-doc", clientId: "id", clientSecret: "secret", refreshToken: "refresh" };
  for (const [original, alias] of [
    [github, { ...github, resource: "owner/repo" }],
    [drive, { ...drive, tenant: "OTHER" }],
  ] as const) {
    expect(routes(Option.some(JSON.stringify([original, { ...alias, id: "other", organization: "other" }])))).toEqual([]);
  }
});

test("a route written before machine keys, with its machine name, still names its computer by deviceHash", () => {
  expect(routes(Option.some(JSON.stringify([{ ...route, machine: "alex" }])))).toEqual([route]);
});

function outbox(db: Database) {
  const sent: string[] = [];
  let current: DaemonAttachment = { ...device, connection: "first" };
  const socket = new FakeSocket(
    (event) => {
      sent.push(event);
    },
    () => encodeAttachment(current),
  );
  let valid = true;
  const storage = makeStorage(new Map(), Option.some(makeSqlStorage(db)));
  const authDb = makeAuthD1((hash, machineKey) => valid && hash === route.deviceHash && machineKey === device.machineKey);
  const env = Object.assign(makeEnv(authDb), { COMMENT_SOURCES: JSON.stringify([route]) });
  const hub = () =>
    new CommentDelivery(
      makeState(storage, () => [socket]),
      env,
    );
  return {
    hub,
    sent,
    socket,
    connect: (connection: string) => {
      current = { ...device, connection };
      return current;
    },
    authorize: (allow: boolean) => {
      valid = allow;
    },
  };
}

test("the first hundred missing posts cannot block later deliveries after a restart", async () => {
  const db = new Database(":memory:");
  try {
    const { hub, sent, socket } = outbox(db);
    const offline = hub();
    socket.readyState = 3;
    for (let i = 1; i <= 101; i++) {
      const result = await offline.receive(request({ ...slack, event: { ...slack.event, ts: i + ".500" } }));
      expect(result.status).toBe(204);
    }
    expect(sent).toHaveLength(0);
    socket.readyState = 1;
    await hub().start(device);
    expect(sent).toHaveLength(100);
    await hub().start(device);
    expect(new Set(sent).size).toBe(101);
  } finally {
    db.close();
  }
});

test("an outbox survives a restart, refuses stale or foreign acknowledgements, and redelivers only until confirmed", async () => {
  const db = new Database(":memory:");
  try {
    const { hub, sent, socket, connect, authorize } = outbox(db);
    const first = hub();
    expect((await first.receive(request())).status).toBe(204);
    await first.receive(request());
    expect(sent).toHaveLength(1);
    const firstSent = Option.getOrThrow(Option.fromUndefinedOr(sent[0]));
    const event = Schema.decodeUnknownSync(OutboxEventSchema)(firstSent);
    expect(event).toMatchObject({ type: "commentEvent", platform: "slack", createdAt: 120.5, fallback: false });
    expect(firstSent).not.toMatch(/private|never-forward|signing key/);
    const restarted = hub();
    const current = connect("second");
    authorize(false);
    await restarted.start(current);
    expect(sent).toHaveLength(1);
    authorize(true);
    await restarted.start(current);
    await restarted.acknowledge(device, event.id);
    await restarted.acknowledge({ ...current, deviceHash: "b".repeat(64) }, event.id);
    await restarted.start(current);
    expect(sent).toEqual([firstSent, firstSent, firstSent]);
    await restarted.acknowledge(current, event.id);
    await hub().start(current);
    await restarted.receive(request());
    expect(sent).toHaveLength(3);
    expect(Option.isNone(recipient(route, [socket, socket]))).toBeTrue();
    expect(Option.isNone(recipient({ ...route, deviceHash: "b".repeat(64) }, [socket]))).toBeTrue();
    expect(scope(route)).not.toBe(scope({ ...route, organization: "other" }));
    expect(routes(Option.some(JSON.stringify([route, { ...route, id: "other" }])))).toEqual([]);
  } finally {
    db.close();
  }
});

test("webhooks cap declared and streamed bytes before checking signatures or fetching Drive comments", async () => {
  const delivered: string[] = [];
  const receive = (req: Request, service: Parameters<typeof webhook>[0]["route"] = route) =>
    webhook({
      route: service,
      maybeRoutes: Option.none(),
      request: req,
      now: 1000,
      publish: async (_, event) => {
        delivered.push(event.post);
      },
      drive: async () => {
        delivered.push("Drive");
        return true;
      },
    });
  const declared = request(slack, "1000");
  declared.headers.set("content-length", String(MAX_WEBHOOK_BYTES + 1));
  expect((await receive(declared)).status).toBe(413);
  expect(declared.bodyUsed).toBe(false);
  const drive = { ...route, platform: "google-doc", clientId: "id", clientSecret: "secret", refreshToken: "refresh" } as const;
  for (const service of [route, drive]) {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(MAX_WEBHOOK_BYTES).fill(32));
        controller.enqueue(new Uint8Array([32]));
        controller.close();
      },
    });
    const req = new Request("https://example.test/comments/room", { method: "POST", body: stream });
    req.headers.delete("content-length");
    expect((await receive(req, service)).status).toBe(413);
  }
  expect(delivered).toEqual([]);
  const padding = MAX_WEBHOOK_BYTES - new TextEncoder().encode(JSON.stringify(slack)).byteLength;
  const exact = request({ ...slack, event: { ...slack.event, text: slack.event.text + " ".repeat(padding) } }, "1000");
  expect((await receive(exact)).status).toBe(204);
  expect(delivered).toEqual(["120.500"]);
});

test("Slack verifies the original bytes, freshness, team and application before routing reactions", async () => {
  const sent: unknown[] = [];
  const receive = (req: Request) =>
    webhook({
      route,
      maybeRoutes: Option.none(),
      request: req,
      now: 1000,
      publish: async (_, notice) => {
        sent.push(notice);
      },
      drive: async () => false,
    });
  const wrong = request(slack, "1000");
  wrong.headers.set("x-slack-signature", "v0=" + "0".repeat(64));
  for (const req of [wrong, request(slack, "699"), request({ ...slack, team_id: "OTHER" }, "1000"), request({ ...slack, api_app_id: "other" }, "1000")]) {
    expect((await receive(req)).status).toBe(403);
  }
  expect(sent).toEqual([]);
  await receive(request({ ...slack, event: { type: "reaction_added", item: { type: "message", channel: "CHANNEL", ts: "2.4" } } }, "1000"));
  expect(sent).toEqual([{ kind: "reaction", conversation: "2.4", post: "2.4", fallback: false }]);
});

test("a submitted review webhook never substitutes submission time for missing creation time", async () => {
  const github = { ...route, platform: "github", token: "fixture", tenant: "42", resource: "owner/repo" } as const;
  const body = JSON.stringify({
    action: "submitted",
    repository: { id: 42, full_name: github.resource },
    pull_request: { number: 7 },
    review: { node_id: "review", submitted_at: "2026-01-01T00:00:00Z" },
  });
  const sent: unknown[] = [];
  await webhook({
    route: github,
    maybeRoutes: Option.none(),
    now: 1000,
    drive: async () => false,
    publish: async (_, event) => {
      sent.push(event);
    },
    request: new Request("https://example.test/comments/room", {
      method: "POST",
      body,
      headers: { "x-hub-signature-256": "sha256=" + hmac(body), "x-github-event": "pull_request_review" },
    }),
  });
  expect(sent).toEqual([{ kind: "comment", conversation: "7", post: "review", fallback: false }]);
});

test("GitHub checks the signed repository ID and Confluence validates the tenant and canonical request hash", async () => {
  const sent: string[] = [];
  const run = (r: Parameters<typeof webhook>[0]["route"], body: string, headers: Record<string, string>) =>
    webhook({
      route: r,
      maybeRoutes: Option.none(),
      request: new Request("https://example.test/comments/room", { method: "POST", headers, body }),
      now: 1000,
      publish: async (_, notice) => {
        sent.push(notice.post);
      },
      drive: async () => false,
    });
  const github = { ...route, platform: "github", token: "fixture", tenant: "42", resource: "owner/project" } as const;
  const data = JSON.stringify({
    action: "created",
    repository: { id: 42, full_name: github.resource },
    issue: { number: 1, pull_request: {} },
    comment: { node_id: "node", created_at: "2026-01-01T00:00:00Z" },
  });
  const headers = { "x-hub-signature-256": "sha256=" + hmac(data), "x-github-event": "issue_comment" };
  expect((await run(github, data + " ", headers)).status).toBe(403);
  expect((await run({ ...github, tenant: "1" }, data, headers)).status).toBe(403);
  await run(github, data, headers);
  const confluence = {
    ...route,
    platform: "confluence",
    tenant: "https://test.atlassian.net",
    resource: "3",
    issuer: "installation",
    authorization: "fixture",
  } as const;
  const comment = JSON.stringify({ comment: { id: 5, parent: { id: 3, contentType: "page" }, creationDate: 999, contentType: "comment" } });
  const toBase64Url = (bytes: Uint8Array): string => {
    let binary = "";
    for (const byte of bytes) binary += String.fromCharCode(byte);
    return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
  };
  const fromHex = (hex: string): Uint8Array => {
    const out = new Uint8Array(hex.length / 2);
    for (let i = 0; i < out.length; i++) out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
    return out;
  };
  const jwt = (qsh: string) => {
    const encode = (value: object) => toBase64Url(new TextEncoder().encode(JSON.stringify(value)));
    const input = encode({ alg: "HS256" }) + "." + encode({ iss: "installation", iat: 999, exp: 1100, qsh });
    return { authorization: "JWT " + input + "." + toBase64Url(fromHex(hmac(input))) };
  };
  expect((await run(confluence, comment, jwt("context-qsh"))).status).toBe(403);
  await run(confluence, comment, jwt(await sha256Hex("POST&/comments/room&")));
  expect(sent).toEqual(["node", "5"]);
});

// Signing a daemon's comment watch in to Figma (`src/oauth/figma.ts`). Every secret starts with `private-`, so a test can
// tell none reached a page or a link.

const FIGMA_KEY = "B" + "k".repeat(86);
const OTHER_KEY = "B" + "o".repeat(86);
const FIGMA_STATE = `${FIGMA_KEY}.${"n".repeat(43)}`;
const FIGMA_CHALLENGE = "c".repeat(43);
const FIGMA_ORIGIN = "https://skill-sync.test";
const figmaApp = { FIGMA_CLIENT_ID: "figma-client", FIGMA_CLIENT_SECRET: "private-secret" };

const figmaDevice = (machineKey: string, connection: string): DaemonAttachment => ({
  kind: "daemon",
  machineKey,
  deviceHash: "device",
  connection,
  version: Option.none(),
  discordBot: Option.none(),
  slackBot: Option.none(),
});

/** The hub's Figma sign-in over daemons connected with these attachments, and the fetch that stands for Figma's token endpoints. */
function figmaWorld(devices: ReadonlyArray<DaemonAttachment>, options: { readonly app: boolean; readonly timeout: number } = { app: true, timeout: 25_000 }) {
  const daemons = devices.map((attachment) => {
    const sent: string[] = [];
    return {
      attachment,
      sent,
      socket: {
        readyState: Number(WebSocket.OPEN),
        deserializeAttachment: (): unknown => encodeAttachment(attachment),
        send: (message: string) => {
          sent.push(message);
        },
      },
    };
  });
  const asked: Array<{ readonly url: string; readonly init: RequestInit }> = [];
  const figma = {
    answer: (): Promise<Response> => Promise.resolve(Response.json({ access_token: "private-access", token_type: "bearer", expires_in: 7776000 })),
  };
  const env = Object.assign(makeEnv(makeAuthD1(() => false)), options.app ? figmaApp : {});
  const signIn = new FigmaSignIn(
    { getWebSockets: (tag) => daemons.filter((d) => tag === `machine:${d.attachment.machineKey}`).map((d) => d.socket) },
    env,
    makeFetch(async (url, init) => {
      asked.push({ url, init });
      return await figma.answer();
    }),
    options.timeout,
  );
  const get = (path: string) => signIn.fetch(new Request(FIGMA_ORIGIN + path));
  const callback = (params: Record<string, string>) => get("/figma/callback?" + new URLSearchParams(params).toString());
  const token = (body: unknown) => signIn.fetch(new Request(FIGMA_ORIGIN + "/figma/token", { method: "POST", body: JSON.stringify(body) }));
  return { daemons, asked, figma, signIn, get, callback, token };
}

const sentFigma = (sent: ReadonlyArray<string>) => sent.map((message) => JSON.parse(message));

test("the Figma link sends the browser to Figma with this service's app, the daemon's state and challenge, and the watch's scopes", async () => {
  const { get } = figmaWorld([]);
  const response = await get(`/figma/sign-in?state=${FIGMA_STATE}&code_challenge=${FIGMA_CHALLENGE}`);
  expect(response.status).toBe(302);
  const location = new URL(Option.getOrThrow(Option.fromNullOr(response.headers.get("location"))));
  expect(location.origin + location.pathname).toBe("https://www.figma.com/oauth");
  expect(Object.fromEntries(location.searchParams)).toEqual({
    client_id: "figma-client",
    redirect_uri: FIGMA_ORIGIN + "/figma/callback",
    scope: "current_user:read file_comments:read file_comments:write file_metadata:read",
    state: FIGMA_STATE,
    response_type: "code",
    code_challenge: FIGMA_CHALLENGE,
    code_challenge_method: "S256",
  });
  expect(Option.fromNullOr(response.headers.get("cache-control"))).toEqual(Option.some("no-store"));
});

test.each([
  { name: "has no challenge", query: `state=${FIGMA_STATE}`, status: 400 },
  { name: "names its state twice", query: `state=${FIGMA_STATE}&state=${FIGMA_STATE}&code_challenge=${FIGMA_CHALLENGE}`, status: 400 },
  { name: "has a state naming no machine key", query: `state=someone&code_challenge=${FIGMA_CHALLENGE}`, status: 400 },
])("a Figma link that $name sends the browser nowhere and says how to get a whole one", async ({ query, status }) => {
  const response = await figmaWorld([]).get(`/figma/sign-in?${query}`);
  expect([response.status, response.headers.has("location")]).toEqual([status, false]);
  expect(await response.text()).toContain("Run skill-sync figma-login and open the whole link it prints.");
});

test("without the Figma app's ID and secret, the link and the token route both say Figma sign-in is not set up, and ask Figma nothing", async () => {
  const { get, token, asked } = figmaWorld([], { app: false, timeout: 25_000 });
  const page = await get(`/figma/sign-in?state=${FIGMA_STATE}&code_challenge=${FIGMA_CHALLENGE}`);
  expect([page.status, page.headers.has("location")]).toEqual([503, false]);
  expect(await page.text()).toContain("Figma sign-in isn't set up");
  const refused = await token({ grantType: "refresh_token", refreshToken: "private-refresh" });
  expect([refused.status, await refused.json()]).toEqual([404, { error: "Figma sign-in is not set up on this service" }]);
  expect(asked).toEqual([]);
});

test("Figma's code goes to the one daemon its state names, and the page shows what that daemon kept, its words escaped", async () => {
  const { daemons, signIn, callback } = figmaWorld([figmaDevice(FIGMA_KEY, "first"), figmaDevice(OTHER_KEY, "other")]);
  const mine = Option.getOrThrow(Option.fromUndefinedOr(daemons[0]));
  const other = Option.getOrThrow(Option.fromUndefinedOr(daemons[1]));
  const pending = callback({ code: "private-code", state: FIGMA_STATE });
  expect(sentFigma(mine.sent)).toEqual([{ type: "figmaAuthorized", state: FIGMA_STATE, code: "private-code" }]);
  expect(other.sent).toEqual([]);
  const result = { type: "figmaSignInResult", state: FIGMA_STATE, result: { ok: true, account: "The <b>owner</b>" } };
  const forged = { type: "figmaSignInResult", state: FIGMA_STATE, result: { ok: false, reason: "said by another connection" } };
  // Another connection's answer, the other machine's or an earlier one of this machine, settles nothing.
  expect(signIn.receive(other.attachment, forged)).toBeTrue();
  expect(signIn.receive(figmaDevice(FIGMA_KEY, "earlier"), forged)).toBeTrue();
  expect(signIn.receive(mine.attachment, result)).toBeTrue();
  const page = await pending;
  const text = await page.text();
  expect(page.status).toBe(200);
  expect(text).toContain("Figma is connected");
  expect(text).not.toContain("another connection");
  expect(text).toContain("The &#60;b&#62;owner&#60;/b&#62;");
  expect(text).not.toContain("private-");
  expect(signIn.receive(mine.attachment, { type: "commentAck", id: "1" })).toBeFalse();
});

const rejectedFigmaCallbacks: ReadonlyArray<{
  readonly name: string;
  readonly devices: () => ReadonlyArray<DaemonAttachment>;
  readonly params: Record<string, string>;
  readonly status: number;
}> = [
  {
    name: "no daemon connected with its key",
    devices: () => [figmaDevice(OTHER_KEY, "other")],
    params: { code: "private-code", state: FIGMA_STATE },
    status: 409,
  },
  {
    name: "two daemons connected with its key",
    devices: () => [figmaDevice(FIGMA_KEY, "one"), figmaDevice(FIGMA_KEY, "two")],
    params: { code: "private-code", state: FIGMA_STATE },
    status: 409,
  },
  { name: "a state naming no machine key", devices: () => [figmaDevice(FIGMA_KEY, "one")], params: { code: "private-code", state: "someone" }, status: 400 },
  { name: "no code", devices: () => [figmaDevice(FIGMA_KEY, "one")], params: { state: FIGMA_STATE }, status: 400 },
];

test.each(rejectedFigmaCallbacks)("a callback with $name reaches no daemon and keeps nothing", async ({ devices, params, status }) => {
  const { daemons, callback } = figmaWorld(devices());
  const page = await callback(params);
  expect(page.status).toBe(status);
  expect(daemons.flatMap((d) => d.sent)).toEqual([]);
  expect(await page.text()).not.toContain("private-");
});

test("a state already on its way is refused a second time; a daemon's refusal, disconnection or silence each end the page with why", async () => {
  const { daemons, signIn, callback } = figmaWorld([figmaDevice(FIGMA_KEY, "first")]);
  const mine = Option.getOrThrow(Option.fromUndefinedOr(daemons[0]));
  const first = callback({ code: "private-code", state: FIGMA_STATE });
  const again = await callback({ code: "private-code-2", state: FIGMA_STATE });
  expect([again.status, mine.sent.length]).toEqual([409, 1]);
  expect(await again.text()).toContain("already being used");
  signIn.receive(mine.attachment, {
    type: "figmaSignInResult",
    state: FIGMA_STATE,
    result: { ok: false, reason: "This computer is not waiting for this Figma link." },
  });
  const refused = await first;
  expect([refused.status, await refused.text()]).toEqual([400, expect.stringContaining("This computer is not waiting for this Figma link.")]);
  const dropped = callback({ code: "private-code-3", state: FIGMA_STATE });
  signIn.disconnected(mine.attachment);
  expect((await dropped).status).toBe(409);
  const quiet = figmaWorld([figmaDevice(FIGMA_KEY, "first")], { app: true, timeout: 5 });
  const silent = await quiet.callback({ code: "private-code", state: FIGMA_STATE });
  expect([silent.status, await silent.text()]).toEqual([504, expect.stringContaining("skill-sync watching")]);
});

test("the token route adds the app's ID and secret as Figma asks, and gives back Figma's status and body inside a 200", async () => {
  const { token, asked, figma } = figmaWorld([]);
  const exchanged = await token({ grantType: "authorization_code", code: "private-code", codeVerifier: "private-verifier" });
  expect([exchanged.status, Option.fromNullOr(exchanged.headers.get("cache-control"))]).toEqual([200, Option.some("no-store")]);
  expect(await exchanged.json()).toEqual({ answered: true, status: 200, body: { access_token: "private-access", token_type: "bearer", expires_in: 7776000 } });
  await token({ grantType: "refresh_token", refreshToken: "private-refresh" });
  expect(
    asked.map(({ url, init }) => {
      const maybeAuthorization = Option.flatMap(Option.fromUndefinedOr(init.headers), (rawHeaders) => {
        if (rawHeaders instanceof Headers) return Option.fromNullOr(rawHeaders.get("authorization"));
        if (Predicate.isObject(rawHeaders) && "authorization" in rawHeaders && typeof rawHeaders["authorization"] === "string") {
          return Option.some(rawHeaders["authorization"]);
        }
        return Option.none();
      });
      const body = Option.getOrElse(Option.fromNullishOr(init.body), () => "");
      return {
        url,
        authorization: maybeAuthorization,
        form: Object.fromEntries(new URLSearchParams(String(body))),
      };
    }),
  ).toEqual([
    {
      url: "https://api.figma.com/v1/oauth/token",
      authorization: Option.some("Basic " + btoa("figma-client:private-secret")),
      form: { redirect_uri: FIGMA_ORIGIN + "/figma/callback", code: "private-code", grant_type: "authorization_code", code_verifier: "private-verifier" },
    },
    {
      url: "https://api.figma.com/v1/oauth/refresh",
      authorization: Option.some("Basic " + btoa("figma-client:private-secret")),
      form: { refresh_token: "private-refresh" },
    },
  ]);
  // Figma's limit or fault is Figma's, never the service's: a daemon would hold back all its requests for a 429 or 5xx.
  figma.answer = () => Promise.resolve(Response.json({ status: 429, err: "Rate limit exceeded" }, { status: 429 }));
  const limited = await token({ grantType: "refresh_token", refreshToken: "private-refresh" });
  expect([limited.status, await limited.json()]).toEqual([200, { answered: true, status: 429, body: { status: 429, err: "Rate limit exceeded" } }]);
  figma.answer = () => Promise.reject(new TypeError("fetch failed"));
  const unreached = await token({ grantType: "refresh_token", refreshToken: "private-refresh" });
  expect([unreached.status, await unreached.json()]).toEqual([200, { answered: false, reason: "Figma could not be reached within 8 seconds" }]);
  const malformed = await token({ grantType: "password", password: "private-password" });
  expect(malformed.status).toBe(400);
  expect(asked).toHaveLength(4);
});
