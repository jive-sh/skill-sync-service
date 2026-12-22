import { expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { Database } from "bun:sqlite";
import { DriveComments } from "../src/comments/drive";
import { DiscordGateway } from "../src/comments/gateway";
import { CommentDelivery, recipient } from "../src/comments/delivery";
import { routes, scope } from "../src/comments/events";
import { reconcile } from "../src/comments/reconcile";
import { MAX_WEBHOOK_BYTES, webhook } from "../src/comments/webhooks";
import { sha256Hex } from "../src/util";

const route = { id: "room", organization: "org", deviceHash: "a".repeat(64), platform: "slack",
  secret: "test signing key", appId: "APP", tenant: "TEAM", resource: "CHANNEL", botToken: "never-forward" } as const;
const slack = { type: "event_callback", team_id: "TEAM", api_app_id: "APP", event_id: "event",
  event: { type: "message", channel: "CHANNEL", ts: "120.500", text: "private" } };
const hmac = (body: string) => createHmac("sha256", route.secret).update(body).digest("hex");
const request = (data = slack, stamp = String(Math.floor(Date.now() / 1000))) => {
  const body = JSON.stringify(data);
  return new Request("https://example.test/comments/room", { method: "POST", body,
    headers: { "x-slack-request-timestamp": stamp, "x-slack-signature": "v0=" + hmac("v0:" + stamp + ":" + body) } });
};
const memory = () => {
  const data = new Map<string, unknown>();
  return { data, storage: {
    get: async (key: string) => data.get(key),
    put: async (key: string, value: unknown) => { data.set(key, value); },
    delete: async (key: string) => data.delete(key),
  } as never };
};

test("Drive verifies each channel before reading all changed comment pages and checkpoints only a complete read", async () => {
  const { storage, data } = memory();
  const r = { ...route, platform: "google-doc", clientId: "id", clientSecret: "secret", refreshToken: "refresh" } as const;
  let channel: { id: string; token: string };
  let pages = 0;
  const received: string[] = [];
  const time = new Date().toISOString();
  const fake = async (input: string, init: RequestInit) => {
    const url = new URL(input);
    if (url.origin === "https://oauth2.googleapis.com") return Response.json({ access_token: "fixture", expires_in: 3600 });
    expect(url.origin).toBe("https://www.googleapis.com");
    if (url.pathname.endsWith("/watch")) {
      channel = JSON.parse(String(init.body));
      return Response.json({ id: channel.id, resourceId: "file", expiration: String(Date.now() + 86400000) });
    }
    pages++;
    const post = { id: "root", createdTime: time, modifiedTime: time };
    if (!url.searchParams.has("pageToken")) return Response.json({ comments: [post], nextPageToken: "next" });
    if (pages === 2) return new Response(null, { status: 503 });
    return Response.json({ comments: [{ ...post, id: "second", createdTime: new Date(Date.now() - 3600000).toISOString(), replies: [{ ...post, id: "reply" }] }] });
  };
  const drive = new DriveComments(storage, async (_, event) => { received.push(event.post); }, fake as never);
  await drive.renew(r);
  const headers = new Headers({ "x-goog-channel-id": channel!.id, "x-goog-channel-token": "wrong", "x-goog-resource-id": "file",
    "x-goog-resource-state": "update", "x-goog-message-number": "8" });
  expect(await drive.notify(r, headers)).toBe(false);
  expect(pages).toBe(0);
  headers.set("x-goog-channel-token", channel!.token);
  await expect(drive.notify(r, headers)).rejects.toThrow();
  expect(data.has("drive:" + scope(r))).toBe(false);
  expect(await drive.notify(r, headers)).toBe(true);
  expect(received).toEqual(["root", "root", "reply", "second"]);
  expect(data.get("drive:" + scope(r))).toBe(Date.parse(time));
  expect(await drive.notify(r, headers)).toBe(true);
  expect(pages).toBe(4);
  expect(JSON.stringify([...data.values()])).not.toContain(channel!.token);
});

test("Confluence rotates replies and keeps the time since each thread was checked", async () => {
  const { storage } = memory();
  const page = { ...route, platform: "confluence", tenant: "https://org.atlassian.net", resource: "3", issuer: "app", authorization: "test" } as const;
  const now = Date.now();
  const sent: string[] = [];
  const fake = async (url: string) => {
    const path = new URL(url).pathname;
    if (path.includes("footer-comments")) return Response.json({ results: [] });
    if (path.includes("/pages/")) return Response.json({ results: [{ id: "4" }, { id: "5" }, { id: "6" }] });
    return Response.json({ results: path.includes("/6/children") ? [{ id: "7", createdAt: new Date(now - 20000).toISOString() }] : [] });
  };
  const check = (since: number) => reconcile(page, async (_, e) => { sent.push(e.post); }, since, fake as never, storage);
  await check(now - 30000);
  expect(sent).toEqual([]);
  await check(now);
  expect(sent).toEqual(["7"]);
});

test("an offline Slack reaction change wakes just its message once without dating the reaction", async () => {
  const { storage } = memory();
  const sent: unknown[] = [];
  let count = 1;
  const fake = async (url: string, init: RequestInit) => {
    if (url.endsWith("/auth.test")) {
      expect(init.method).toBe("POST");
      return Response.json({ ok: true, team_id: route.tenant });
    }
    return Response.json({ ok: true, messages: [{ ts: "2.500", bot_id: "BOT", reactions: [{ name: "+1", count }] }] });
  };
  const check = () => reconcile(route, async (_, event) => { sent.push(event); }, 30000, fake as never, storage);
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
    const fake = async () => {
      calls++;
      return Response.json({ ok: true, team_id: "OTHER", id: "CHANNEL", guild_id: "OTHER",
        data: { repository: { databaseId: 43, nameWithOwner: "owner/repo", pullRequests: { nodes: [] } } } });
    };
    await expect(reconcile(target, async (_, event) => { sent.push(event); }, 0, fake as never)).rejects.toThrow("does not match");
    expect(calls).toBe(1);
    expect(sent).toEqual([]);
  }
});

test("GitHub checks submitted reviews against the checkpoint and keeps creation time separate", async () => {
  const target = { ...route, platform: "github", tenant: "42", resource: "owner/repo", token: "test" } as const;
  const now = Date.now();
  const review = { id: "review", createdAt: new Date(now - 60000).toISOString(), submittedAt: new Date(now).toISOString() };
  const fake = async (url: string) => url.endsWith("/graphql") ? Response.json({
    data: { repository: { databaseId: 42, nameWithOwner: target.resource, pullRequests: { nodes: [
      { number: 7, reviews: { nodes: [review, { ...review, id: "draft", submittedAt: null }, { ...review, id: "old", submittedAt: review.createdAt }] } },
    ] } } },
  }) : Response.json([]);
  const sent: unknown[] = [];
  await reconcile(target, async (_, event) => { sent.push(event); }, now - 30000, fake as never);
  expect(sent).toEqual([{ kind: "comment", conversation: "7", post: "review", createdAt: (now - 60000) / 1000, fallback: true }]);
});

test("the 30-second Discord check finds missed replies only in the organization's own changed threads", async () => {
  const r = { ...route, platform: "discord", tenant: "123", botId: "77", resource: "12" } as const;
  const now = Date.now();
  const thread = { id: "34", guild_id: "123", owner_id: "77", parent_id: "12", last_message_id: String(BigInt(now - 1420070400000) << 22n) };
  const urls: string[] = [];
  const fake = async (url: string) => {
    const path = new URL(url).pathname;
    urls.push(path);
    if (path.endsWith("/channels/12")) return Response.json({ id: "12", guild_id: "123" });
    if (path.endsWith("/threads/active")) return Response.json({ threads: [thread, { ...thread, id: "56", parent_id: "99" },
      { ...thread, id: "67", owner_id: "99" }, { ...thread, id: "78", last_message_id: "1" }, { ...thread, id: "89", guild_id: "999" }] });
    const message = { id: "55", timestamp: new Date(now).toISOString(), channel_id: "34", author: {} };
    return Response.json([message, { ...message, author: { bot: true } }]);
  };
  const sent: unknown[] = [];
  await reconcile(r, async (_, event) => { sent.push(event); }, now - 30000, fake as never);
  expect(urls).toEqual(["/api/v10/channels/12", "/api/v10/channels/12/messages", "/api/v10/guilds/123/threads/active", "/api/v10/channels/34/messages"]);
  expect(sent).toEqual([{ kind: "comment", conversation: "34", post: "55", createdAt: now / 1000, fallback: true }]);
});

test("Discord resumes at the persisted sequence, skips other guilds and forwards reactions without a made-up time", async () => {
  const { storage, data } = memory();
  const r = { ...route, platform: "discord", tenant: "123", botId: "77", resource: "12" } as const;
  const frames: Array<{ op: number; d: object }> = [];
  const notices: unknown[] = [];
  class Socket extends EventTarget {
    readyState = 1;
    send(text: string) { frames.push(JSON.parse(text)); }
    close() { this.readyState = 3; }
    frame(value: object) { this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(value) })); }
  }
  const first = new Socket();
  const gateway = (ws: Socket) => new DiscordGateway([r], storage, async (_, event) => { notices.push(event); }, () => ws as never);
  await gateway(first).connect();
  const hello = { op: 10, d: { heartbeat_interval: 41000 } };
  first.frame(hello);
  expect(frames[0]).toMatchObject({ op: 2, d: { intents: 1 | 512 | 1024 } });
  first.frame({ op: 0, t: "READY", s: 1, d: { session_id: "session", resume_gateway_url: "wss://gateway-us-east1-b.discord.gg", user: { id: "77" } } });
  const reaction = { guild_id: "123", channel_id: "12", message_id: "34", user_id: "56" };
  first.frame({ op: 0, t: "MESSAGE_REACTION_ADD", s: 2, d: { ...reaction, guild_id: "999" } });
  first.frame({ op: 0, t: "MESSAGE_REACTION_ADD", s: 3, d: reaction });
  first.frame({ op: 0, t: "GUILD_CREATE", s: 4, d: { id: "123", channels: [{ id: "12" }, { id: "900" }],
    threads: [{ id: "800", parent_id: "12", owner_id: "77" }, { id: "700", parent_id: "12", owner_id: "78" }] } });
  const post = { guild_id: "123", id: "456", author: { id: "56" }, timestamp: "2026-01-01T00:00:00Z" };
  for (const [index, channel_id] of ["900", "700", "800"].entries()) {
    first.frame({ op: 0, t: "MESSAGE_CREATE", s: index + 5, d: { ...post, channel_id } });
  }
  await Bun.sleep(1);
  first.frame({ op: 7, d: null });
  expect(notices).toEqual([{ kind: "reaction", conversation: "12", post: "34", fallback: false },
    { kind: "comment", conversation: "800", post: "456", fallback: false, createdAt: Date.parse(post.timestamp) / 1000 }]);
  expect(JSON.stringify([...data.values()])).not.toContain(r.botToken);
  const second = new Socket();
  await gateway(second).connect();
  second.frame(hello);
  expect(frames.at(-1)).toMatchObject({ op: 6, d: { session_id: "session", seq: 7 } });
  second.frame({ op: 7, d: null });
});

test.each([429, 503])("Discord retries a failed thread lookup (%d) before checkpointing that dispatch", async status => {
  const { storage, data } = memory();
  const r = { ...route, platform: "discord", tenant: "123", botId: "77", resource: "12" } as const;
  const frames: Array<{ op: number; d: object }> = [];
  const sent: unknown[] = [];
  class Socket extends EventTarget {
    readyState = 1;
    send(text: string) { frames.push(JSON.parse(text)); }
    close() { this.readyState = 3; }
    frame(value: object) { this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(value) })); }
  }
  let attempts = 0;
  const lookup = async () => ++attempts === 1 ? new Response(null, { status })
    : Response.json({ id: "34", guild_id: "123", parent_id: "12", owner_id: "77" });
  const session = async () => {
    const ws = new Socket();
    await new DiscordGateway([r], storage, async (_, event) => { sent.push(event); }, () => ws as never, lookup as never).connect();
    ws.frame({ op: 10, d: { heartbeat_interval: 41000 } });
    return ws;
  };
  const first = await session();
  first.frame({ op: 0, t: "READY", s: 1, d: { session_id: "session", resume_gateway_url: "wss://gateway.discord.gg", user: { id: "77" } } });
  const event = { op: 0, t: "MESSAGE_CREATE", s: 2, d: { guild_id: "123", channel_id: "34", id: "56",
    timestamp: "2026-01-01T00:00:00Z", author: { id: "89" } } };
  first.frame(event);
  first.frame({ op: 0, t: "IGNORED", s: 3, d: {} });
  await Bun.sleep(5);
  expect(first.readyState).toBe(3);
  expect([...data.values()][0]).toMatchObject({ sequence: 1 });
  expect(sent).toEqual([]);
  const second = await session();
  expect(frames.at(-1)).toMatchObject({ op: 6, d: { seq: 1 } });
  second.frame(event);
  await Bun.sleep(5);
  expect([...data.values()][0]).toMatchObject({ sequence: 2 });
  expect(sent).toEqual([expect.objectContaining({ post: "56", conversation: "34" })]);
  second.frame({ op: 7, d: null });
});

const device = { kind: "daemon", machineKey: "K".repeat(43), deviceHash: route.deviceHash, connection: "first" } as const;

test("alternate names and tenant labels cannot give one resource a second recipient", () => {
  const github = { ...route, platform: "github", token: "fixture", tenant: "42", resource: "Owner/Repo" };
  const drive = { ...route, platform: "google-doc", clientId: "id", clientSecret: "secret", refreshToken: "refresh" };
  for (const [original, alias] of [[github, { ...github, resource: "owner/repo" }], [drive, { ...drive, tenant: "OTHER" }]] as const) {
    expect(routes(JSON.stringify([original, { ...alias, id: "other", organization: "other" }]))).toEqual([]);
  }
});

test("a route written before machine keys, with its machine name, still names its computer by deviceHash", () => {
  expect(routes(JSON.stringify([{ ...route, machine: "alex" }]))).toEqual([route]);
});

function outbox(db: Database) {
  const sent: string[] = [];
  let current = { ...device, connection: "first" };
  const socket = { readyState: 1, deserializeAttachment: () => current, send: (event: string) => sent.push(event) };
  let valid = true;
  const storage = { getAlarm: async () => 1, sql: { exec(sql: string, ...args: string[]) {
    const q = db.query(sql);
    if (sql.startsWith("SELECT")) return { toArray: () => q.all(...args) };
    return { rowsWritten: q.run(...args).changes };
  } } };
  const hub = () => new CommentDelivery({ storage, getWebSockets: () => [socket] } as never, {
    COMMENT_SOURCES: JSON.stringify([route]),
    DB: { prepare: () => ({ bind: (hash: string, machineKey: string) => ({ first: async () => valid && hash === route.deviceHash && machineKey === device.machineKey ? {} : null }) }) },
  } as never);
  return { hub, sent, socket, connect: (connection: string) => current = { ...device, connection }, authorize: (allow: boolean) => { valid = allow; } };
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
  } finally { db.close(); }
});

test("an outbox survives a restart, refuses stale or foreign acknowledgements, and redelivers only until confirmed", async () => {
  const db = new Database(":memory:");
  try {
    const { hub, sent, socket, connect, authorize } = outbox(db);
    const first = hub();
    expect((await first.receive(request())).status).toBe(204);
    await first.receive(request());
    expect(sent).toHaveLength(1);
    const event = JSON.parse(sent[0]!);
    expect(event).toMatchObject({ type: "commentEvent", platform: "slack", createdAt: 120.5, fallback: false });
    expect(sent[0]).not.toMatch(/private|never-forward|signing key/);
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
    expect(sent).toEqual([sent[0], sent[0], sent[0]]);
    await restarted.acknowledge(current, event.id);
    await hub().start(current);
    await restarted.receive(request());
    expect(sent).toHaveLength(3);
    expect(recipient(route, [socket, socket])).toBeUndefined();
    expect(recipient({ ...route, deviceHash: "b".repeat(64) }, [socket])).toBeUndefined();
    expect(scope(route)).not.toBe(scope({ ...route, organization: "other" }));
    expect(routes(JSON.stringify([route, { ...route, id: "other" }]))).toEqual([]);
  } finally { db.close(); }
});

test("webhooks cap declared and streamed bytes before checking signatures or fetching Drive comments", async () => {
  const delivered: string[] = [];
  const receive = (request: Request, service: Parameters<typeof webhook>[0]["route"] = route) => webhook({
    route: service, request, now: 1000,
    publish: async (_, event) => { delivered.push(event.post); },
    drive: async () => { delivered.push("Drive"); return true; },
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
  const receive = (request: Request) => webhook({ route, request, now: 1000, publish: async (_, notice) => { sent.push(notice); }, drive: async () => false });
  const wrong = request(slack, "1000");
  wrong.headers.set("x-slack-signature", "v0=" + "0".repeat(64));
  for (const req of [wrong, request(slack, "699"), request({ ...slack, team_id: "OTHER" }, "1000"), request({ ...slack, api_app_id: "other" }, "1000")]) {
    expect((await receive(req)).status).toBe(403);
  }
  expect(sent).toEqual([]);
  await receive(request({ ...slack, event: { type: "reaction_added", item: { type: "message", channel: "CHANNEL", ts: "2.4" } } } as never, "1000"));
  expect(sent).toEqual([{ kind: "reaction", conversation: "2.4", post: "2.4", fallback: false }]);
});

test("a submitted review webhook never substitutes submission time for missing creation time", async () => {
  const github = { ...route, platform: "github", token: "fixture", tenant: "42", resource: "owner/repo" } as const;
  const body = JSON.stringify({ action: "submitted", repository: { id: 42, full_name: github.resource }, pull_request: { number: 7 },
    review: { node_id: "review", submitted_at: "2026-01-01T00:00:00Z" } });
  const sent: unknown[] = [];
  await webhook({ route: github, now: 1000, drive: async () => false, publish: async (_, event) => { sent.push(event); },
    request: new Request("https://example.test/comments/room", { method: "POST", body,
      headers: { "x-hub-signature-256": "sha256=" + hmac(body), "x-github-event": "pull_request_review" } }) });
  expect(sent).toEqual([{ kind: "comment", conversation: "7", post: "review", fallback: false }]);
});

test("GitHub checks the signed repository ID and Confluence validates the tenant and canonical request hash", async () => {
  const sent: string[] = [];
  const run = (r: Parameters<typeof webhook>[0]["route"], body: string, headers: Record<string, string>) =>
    webhook({ route: r, request: new Request("https://example.test/comments/room", { method: "POST", headers, body }),
      now: 1000, publish: async (_, notice) => { sent.push(notice.post); }, drive: async () => false });
  const github = { ...route, platform: "github", token: "fixture", tenant: "42", resource: "owner/project" } as const;
  const data = JSON.stringify({ action: "created", repository: { id: 42, full_name: github.resource }, issue: { number: 1, pull_request: {} },
    comment: { node_id: "node", created_at: "2026-01-01T00:00:00Z" } });
  const headers = { "x-hub-signature-256": "sha256=" + hmac(data), "x-github-event": "issue_comment" };
  expect((await run(github, data + " ", headers)).status).toBe(403);
  expect((await run({ ...github, tenant: "1" }, data, headers)).status).toBe(403);
  await run(github, data, headers);
  const confluence = { ...route, platform: "confluence", tenant: "https://test.atlassian.net", resource: "3", issuer: "installation", authorization: "fixture" } as const;
  const comment = JSON.stringify({ comment: { id: 5, parent: { id: 3, contentType: "page" }, creationDate: 999, contentType: "comment" } });
  const jwt = (qsh: string) => {
    const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
    const input = encode({ alg: "HS256" }) + "." + encode({ iss: "installation", iat: 999, exp: 1100, qsh });
    return { authorization: "JWT " + input + "." + Buffer.from(hmac(input), "hex").toString("base64url") };
  };
  expect((await run(confluence, comment, jwt("context-qsh"))).status).toBe(403);
  await run(confluence, comment, jwt(await sha256Hex("POST&/comments/room&")));
  expect(sent).toEqual(["node", "5"]);
});
