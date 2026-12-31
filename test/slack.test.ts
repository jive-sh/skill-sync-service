import { expect, test } from "bun:test";
import { Option, Schema } from "effect";
import { dashboardPage } from "../src/pages";
import { forwardSlackTokens, slackBotFrom, slackTarget } from "../src/slack";
import { d1, migratedDatabase } from "./d1";

const tokens = { botToken: "xoxb-" + "b".repeat(30), userToken: "xoxp-" + "p".repeat(30) };
const ONE = "1".repeat(43);
const TWO = "2".repeat(43);
const change = { type: "setSlackTokens", machineKey: ONE, maybeSlackConnection: Option.some("original"), ...tokens } as const;
const nullSlackBot = Schema.encodeSync(Schema.Struct({ slackBot: Schema.OptionFromNullOr(Schema.Never) }))({ slackBot: Option.none() });

test("the dashboard offers separate masked Slack fields and forgets the pair after sending", async () => {
  const page = await dashboardPage("test").text();
  expect(page).toContain("slackBotRow(machine)");
  expect(page).toContain('field("botToken", "bot token (xoxb-)")');
  expect(page).toContain('field("userToken", "user token (xoxp-)")');
  const form = page.slice(page.indexOf("function slackBotRow"), page.indexOf("function machineName"));
  expect(form).toContain('type: "password", autocomplete: "off"');
  expect(form).toContain("slackDrafts.get(slackConnection)");
  expect(form).toContain("machineKey: id, slackConnection, botToken, userToken");
  expect(form).toContain("slackDrafts.delete(slackConnection)");
  expect(form).not.toContain("localStorage");
  expect(form).not.toContain("sessionStorage");
  expect(page).toContain('message.type === "slackTokensNotDelivered"');
});

test("a Slack report retains only the public identity or a safe reason", () => {
  const report = { state: "valid", teamId: "TONE", name: "watch" };
  expect(slackBotFrom({ ...report, ...change })).toEqual(Option.some({ state: "valid", teamId: "TONE", name: "watch" }));
  expect(slackBotFrom({ state: "none", ...tokens })).toEqual(Option.some({ state: "none" }));
  expect(slackBotFrom({ state: "invalid", reason: "expired", ...tokens })).toEqual(Option.some({ state: "invalid", reason: "expired" }));
  expect(Option.isNone(slackBotFrom({ state: "invalid", reason: change.userToken }))).toBeTrue();
  expect(Option.isNone(slackBotFrom({ ...report, name: change.botToken }))).toBeTrue();
  expect(Option.isNone(slackBotFrom({ ...report, teamId: change.userToken }))).toBeTrue();
  expect(Option.isNone(slackBotFrom({ ...report, teamId: "T".repeat(20000) }))).toBeTrue();
});

const device = { kind: "daemon", machineKey: ONE, deviceHash: "device", connection: "original", slackBot: { state: "none" } };
const session = { kind: "dashboard", sessionHash: "session" };

function socket(attachment: object) {
  const sent: string[] = [];
  return {
    readyState: Number(WebSocket.OPEN),
    deserializeAttachment: (): unknown => attachment,
    sent,
    send: (s: string) => {
      sent.push(s);
    },
  };
}

/** Run the production authorization query against the service schema, entirely in memory. */
function setup() {
  const sql = migratedDatabase();
  sql.query("INSERT INTO sessions VALUES ('session', 0, ?)").run(Date.now() + 60_000);
  sql.query("INSERT INTO machines (key, id, created_at) VALUES (?, 'one', 0), (?, 'two', 0)").run(ONE, TWO);
  sql.query("INSERT INTO device_tokens (token_hash, machine_key, created_at) VALUES ('device', ?, 0)").run(ONE);
  const db = d1(sql);
  const daemon = socket(device);
  const dashboard = socket(session);
  const daemons = [daemon];
  const ctx = { getWebSockets: (tag: string) => (tag === `machine:${ONE}` ? daemons : []) };
  return {
    sql,
    daemon,
    dashboard,
    daemons,
    view: () => slackTarget({ ctx, machineKey: ONE, maybeClosing: Option.none() }),
    send: (overrides: Record<string, unknown> = {}) =>
      forwardSlackTokens({
        ctx,
        db,
        dashboard,
        change: { ...change, ...overrides },
      }),
    [Symbol.dispose]: () => sql.close(),
  };
}

test("only the displayed daemon gets the validated pair, without any routing or extra fields", async () => {
  using hub = setup();
  expect(hub.view()).toEqual({ slackBot: { state: "none" }, maybeSlackConnection: Option.some("original") });
  expect(Option.getOrThrow(await hub.send({ userToken: change.botToken }))).toContain("xoxp-");
  expect(Option.getOrThrow(await hub.send({ botToken: "" }))).toContain("xoxb-");
  expect(Option.getOrThrow(await hub.send({ maybeSlackConnection: Option.none() }))).toContain("changed");
  expect(Option.getOrThrow(await hub.send({ machineKey: TWO }))).toContain("offline");
  expect(hub.daemon.sent).toEqual([]);
  expect(Option.isNone(await hub.send({ maybeSlackConnection: hub.view().maybeSlackConnection, extra: "ignored" }))).toBeTrue();
  expect(hub.daemon.sent.map((s) => JSON.parse(s))).toEqual([{ type: "setSlackTokens", ...tokens }]);
  expect(hub.dashboard.sent).toEqual([]);
});

test("an ambiguous, closed, unsupported or replaced connection cannot receive a draft", async () => {
  using hub = setup();
  const { slackBot: _noSlackBot, ...deviceWithoutSlackBot } = device;
  const duplicate = socket({ ...deviceWithoutSlackBot, connection: "another" });
  hub.daemons.push(duplicate);
  expect(hub.view()).toEqual({ ...nullSlackBot, maybeSlackConnection: Option.none() });
  expect(Option.getOrThrow(await hub.send())).toContain("More than one");
  hub.daemon.readyState = WebSocket.CLOSING;
  expect(Option.getOrThrow(await hub.send())).toContain("support");
  duplicate.readyState = WebSocket.CLOSED;
  expect(Option.getOrThrow(await hub.send())).toContain("offline");
  const replacement = socket({ ...device, connection: "new" });
  hub.daemons.push(replacement);
  expect(hub.view().maybeSlackConnection).toEqual(Option.some("new"));
  expect(Option.getOrThrow(await hub.send())).toContain("changed");
  expect(hub.daemons.flatMap((d) => d.sent)).toEqual([]);
});

test.each([
  { name: "logout", statement: "DELETE FROM sessions" },
  { name: "expiry", statement: "UPDATE sessions SET expires_at = 0" },
  { name: "a new session", statement: "UPDATE sessions SET token_hash = 'replacement'" },
  { name: "revocation", statement: "DELETE FROM device_tokens" },
  { name: "another device under the same name", statement: "UPDATE device_tokens SET token_hash = 'replacement'" },
  { name: "a different machine binding", statement: "UPDATE device_tokens SET machine_key = '2222222222222222222222222222222222222222222'" },
  { name: "a failed lookup", statement: "DROP TABLE sessions" },
])("the same open sockets are refused after $name", async ({ statement }) => {
  using hub = setup();
  expect(Option.isNone(await hub.send())).toBeTrue();
  hub.sql.run(statement);
  expect(Option.isSome(await hub.send())).toBeTrue();
  expect(hub.daemon.sent).toHaveLength(1);
});

test("the hub checks both sockets again after awaiting authorization", async () => {
  using hub = setup();
  const pending = hub.send();
  hub.daemons.push(socket({ ...device, connection: "second" }));
  expect(Option.getOrThrow(await pending)).toContain("changed");
  hub.daemons.pop();
  const replacing = hub.send();
  const replacement = socket({ ...device, connection: "new" });
  hub.daemons[0] = replacement;
  expect(Option.getOrThrow(await replacing)).toContain("changed");
  expect(replacement.sent).toEqual([]);
  hub.daemons[0] = hub.daemon;
  const closing = hub.send();
  hub.dashboard.readyState = WebSocket.CLOSING;
  expect(Option.getOrThrow(await closing)).toContain("changed");
  expect(hub.daemon.sent).toEqual([]);
});

test("a failed send never echoes the error or queues a retry", async () => {
  using hub = setup();
  hub.daemon.send = () => {
    throw new Error(change.userToken);
  };
  const refusal = Option.getOrThrow(await hub.send());
  expect(refusal).toContain("disconnected");
  expect(refusal).not.toContain(change.userToken);
  expect(hub.daemon.sent).toEqual([]);
});

test("a daemon cannot submit a pair, and old connections without proof cannot send or receive", async () => {
  using hub = setup();
  hub.dashboard.deserializeAttachment = () => device;
  expect(Option.getOrThrow(await hub.send())).toContain("Sign in");
  hub.dashboard.deserializeAttachment = () => ({ kind: "dashboard" });
  expect(Option.getOrThrow(await hub.send())).toContain("Sign in");
  hub.dashboard.deserializeAttachment = () => session;
  const { deviceHash: _noDeviceHash, ...deviceWithoutHash } = device;
  hub.daemon.deserializeAttachment = () => deviceWithoutHash;
  expect(Option.getOrThrow(await hub.send())).toContain("support");
  hub.daemon.deserializeAttachment = () => ({ ...device, machineKey: TWO });
  expect(Option.getOrThrow(await hub.send())).toContain("support");
  expect(hub.daemon.sent).toEqual([]);
});
