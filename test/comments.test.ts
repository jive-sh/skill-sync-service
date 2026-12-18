import { expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { Database } from "bun:sqlite";
import { CommentDelivery, recipient } from "../src/comments/delivery";
import { routes, scope } from "../src/comments/events";
import { webhook } from "../src/comments/webhooks";
import { sha256Hex } from "../src/util";

const route = { id: "room", organization: "org", machine: "machine", deviceHash: "a".repeat(64), platform: "slack",
  secret: "test signing key", appId: "APP", tenant: "TEAM", resource: "CHANNEL", botToken: "never-forward" } as const;
const slack = { type: "event_callback", team_id: "TEAM", api_app_id: "APP", event_id: "event",
  event: { type: "message", channel: "CHANNEL", ts: "120.500", text: "private" } };
const hmac = (body: string) => createHmac("sha256", route.secret).update(body).digest("hex");
const request = (data = slack, stamp = String(Math.floor(Date.now() / 1000))) => {
  const body = JSON.stringify(data);
  return new Request("https://example.test/comments/room", { method: "POST", body,
    headers: { "x-slack-request-timestamp": stamp, "x-slack-signature": "v0=" + hmac("v0:" + stamp + ":" + body) } });
};
const device = { kind: "daemon", machine: route.machine, deviceHash: route.deviceHash, connection: "first" } as const;

test("an outbox survives a restart, refuses stale or foreign acknowledgements, and redelivers only until confirmed", async () => {
  const db = new Database(":memory:");
  try {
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
      DB: { prepare: () => ({ bind: (hash: string, machine: string) => ({ first: async () => valid && hash === route.deviceHash && machine === route.machine ? {} : null }) }) },
    } as never);
    const first = hub();
    expect((await first.receive(request())).status).toBe(204);
    await first.receive(request());
    expect(sent).toHaveLength(1);
    const event = JSON.parse(sent[0]!);
    expect(event).toMatchObject({ type: "commentEvent", platform: "slack", createdAt: 120.5, fallback: false });
    expect(sent[0]).not.toMatch(/private|never-forward|signing key/);
    const restarted = hub();
    current = { ...device, connection: "second" };
    valid = false;
    await restarted.start(current);
    expect(sent).toHaveLength(1);
    valid = true;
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
