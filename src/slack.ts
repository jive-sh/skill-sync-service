import { isSlackTokens, type DashboardMessage, type HubToDaemon, type MachineView, type SlackBot } from "@jive-sh/skill-sync";
import { Option, Predicate, Schema } from "effect";
import { Query } from "effect-qb";
import { deviceTokens, firstRow, sessions } from "./database";
import { decodeAttachment } from "./attachment";

/** Only these fields may outlive a daemon message. Never include a credential in a dashboard snapshot. */
export function slackBotFrom(value: unknown): Option.Option<SlackBot> {
  if (!Predicate.isObject(value) || !("state" in value)) return Option.none();
  const safe = (candidate: unknown): candidate is string => typeof candidate === "string" && !/xox[baprs]-/i.test(candidate);
  if (value["state"] === "none") return Option.some({ state: "none" });
  if (value["state"] === "invalid" && "reason" in value) {
    const reason = value["reason"];
    if (safe(reason)) return Option.some({ state: "invalid", reason: reason.slice(0, 300) });
  }
  if (value["state"] === "valid" && "name" in value && "teamId" in value) {
    const name = value["name"];
    const teamId = value["teamId"];
    if (safe(name) && typeof teamId === "string" && /^T[A-Z0-9]{1,99}$/.test(teamId)) {
      return Option.some({ state: "valid", name: name.slice(0, 100), teamId });
    }
  }
  return Option.none();
}

type Socket = Pick<WebSocket, "readyState" | "deserializeAttachment" | "send">;

interface Selection {
  readonly ctx: { getWebSockets(tag: string): ReadonlyArray<Socket> };
  readonly machineKey: string;
  readonly maybeClosing: Option.Option<Socket>;
}

const encodeNullSlackBot = Schema.encodeSync(Schema.Struct({ slackBot: Schema.OptionFromNullOr(Schema.Never) }));

/** Count every open connection for this machine key, even one that has not reported a bot yet. */
function recipient({ ctx, machineKey, maybeClosing }: Selection) {
  const open = ctx.getWebSockets(`machine:${machineKey}`).filter((ws) => !Option.contains(maybeClosing, ws) && ws.readyState === WebSocket.OPEN);
  if (open.length === 0) return "The computer is offline.";
  if (open.length !== 1) return "More than one computer is connected with this key.";
  const maybeSocket = Option.fromUndefinedOr(open[0]);
  if (Option.isNone(maybeSocket)) return "The computer is offline.";
  const socket = maybeSocket.value;
  const maybeDevice = decodeAttachment(socket.deserializeAttachment());
  if (Option.isNone(maybeDevice) || maybeDevice.value.kind !== "daemon") {
    return "This connection has not reported Slack support.";
  }
  const device = maybeDevice.value;
  if (device.machineKey !== machineKey || device.deviceHash.length === 0 || device.connection.length === 0 || Option.isNone(device.slackBot)) {
    return "This connection has not reported Slack support.";
  }
  return { socket, device, slackBot: device.slackBot.value };
}

// The connection ID is for this service's dashboard only. It never goes to the daemon.
export function slackTarget(input: Selection): Pick<MachineView, "slackBot"> & { readonly maybeSlackConnection: Option.Option<string> } {
  const target = recipient(input);
  return typeof target === "string"
    ? { ...encodeNullSlackBot({ slackBot: Option.none() }), maybeSlackConnection: Option.none() }
    : { slackBot: target.slackBot, maybeSlackConnection: Option.some(target.device.connection) };
}

export async function forwardSlackTokens(input: {
  readonly change: Extract<DashboardMessage, { type: "setSlackTokens" }> & { readonly maybeSlackConnection: Option.Option<string> };
  readonly dashboard: Socket;
  readonly ctx: Selection["ctx"];
  readonly db: D1Database;
}): Promise<Option.Option<string>> {
  const { change, dashboard, ctx, db } = input;
  const maybeSender = decodeAttachment(dashboard.deserializeAttachment());
  if (Option.isNone(maybeSender) || maybeSender.value.kind !== "dashboard" || maybeSender.value.sessionHash.length === 0) {
    return Option.some("Sign in again to set Slack tokens.");
  }
  const sender = maybeSender.value;
  if (!isSlackTokens(change)) return Option.some("Enter a Slack bot token (xoxb-) and a user token (xoxp-).");
  const selection: Selection = { ctx, machineKey: change.machineKey, maybeClosing: Option.none() };
  const target = recipient(selection);
  if (typeof target === "string") return Option.some(target);
  const stale = "The connection changed. Enter both tokens again.";
  if (!Option.contains(change.maybeSlackConnection, target.device.connection)) return Option.some(stale);
  // Check both original sign-ins in one read. Neither a machine key nor a replacement token proves ownership.
  try {
    const maybeSession = await firstRow(
      db,
      Query.select({ expires_at: sessions.expires_at }).pipe(
        Query.from(sessions),
        Query.innerJoin(deviceTokens, Query.eq(deviceTokens.token_hash, target.device.deviceHash)),
        Query.where(Query.and(Query.eq(sessions.token_hash, sender.sessionHash), Query.eq(deviceTokens.machine_key, change.machineKey))),
      ),
    );
    if (!Option.exists(maybeSession, (session) => session.expires_at > Date.now())) {
      return Option.some("Check that the dashboard and computer are still signed in.");
    }
  } catch {
    return Option.some("Could not verify both sign-ins. No tokens were sent.");
  }
  // Another socket can connect or close while the database read is in flight.
  const current = recipient(selection);
  if (
    dashboard.readyState !== WebSocket.OPEN ||
    typeof current === "string" ||
    !Option.contains(change.maybeSlackConnection, current.device.connection) ||
    current.device.deviceHash !== target.device.deviceHash
  ) {
    return Option.some(stale);
  }
  try {
    current.socket.send(JSON.stringify({ type: "setSlackTokens", botToken: change.botToken, userToken: change.userToken } satisfies HubToDaemon));
    return Option.none();
  } catch {
    return Option.some("The daemon disconnected. Set both tokens when it reconnects.");
  }
}
