import { isSlackTokens, type DashboardMessage, type HubToDaemon, type MachineView, type SlackBot } from "@jive-sh/skill-sync";
import { Query } from "effect-qb";
import { deviceTokens, firstRow, sessions } from "./database";
import type { Attachment } from "./hub";

/** Only these fields may outlive a daemon message. Never include a credential in a dashboard snapshot. */
export function slackBotFrom(value: unknown): SlackBot | undefined {
  if (typeof value !== "object" || value === null || !("state" in value)) return undefined;
  const safe = (s: unknown): s is string => typeof s === "string" && !/xox[baprs]-/i.test(s);
  if (value.state === "none") return { state: "none" };
  if (value.state === "invalid" && "reason" in value && safe(value.reason)) return { state: "invalid", reason: value.reason.slice(0, 300) };
  if (value.state === "valid" && "name" in value && safe(value.name) && "teamId" in value
    && typeof value.teamId === "string" && /^T[A-Z0-9]{1,99}$/.test(value.teamId)) {
    return { state: "valid", name: value.name.slice(0, 100), teamId: value.teamId };
  }
  return undefined;
}

type Socket = Pick<WebSocket, "readyState" | "deserializeAttachment" | "send">;

interface Selection {
  readonly ctx: { getWebSockets(tag: string): ReadonlyArray<Socket> };
  readonly machineKey: string;
  readonly closing?: Socket;
}

/** Count every open connection for this machine key, even one that has not reported a bot yet. */
function recipient({ ctx, machineKey, closing }: Selection) {
  const open = ctx.getWebSockets(`machine:${machineKey}`).filter((ws) => ws !== closing && ws.readyState === WebSocket.OPEN);
  if (open.length === 0) return "The computer is offline.";
  if (open.length !== 1) return "More than one computer is connected with this key.";
  const socket = open[0]!;
  const device = socket.deserializeAttachment() as Attachment;
  if (device?.kind !== "daemon" || device.machineKey !== machineKey || !device.deviceHash || !device.connection || !device.slackBot) {
    return "This connection has not reported Slack support.";
  }
  return { socket, device };
}

// The connection ID is for this service's dashboard only. It never goes to the daemon.
export function slackTarget(input: Selection): Pick<MachineView, "slackBot"> & { readonly slackConnection?: string } {
  const target = recipient(input);
  return typeof target === "string" ? { slackBot: null }
    : { slackBot: target.device.slackBot, slackConnection: target.device.connection };
}

export async function forwardSlackTokens(input: {
  readonly change: Extract<DashboardMessage, { type: "setSlackTokens" }> & { readonly slackConnection?: string };
  readonly dashboard: Socket;
  readonly ctx: Selection["ctx"];
  readonly db: D1Database;
}): Promise<string | undefined> {
  const { change, dashboard, ctx, db } = input;
  const sender = dashboard.deserializeAttachment() as Attachment;
  if (sender?.kind !== "dashboard" || !sender.sessionHash) return "Sign in again to set Slack tokens.";
  if (!isSlackTokens(change)) return "Enter a Slack bot token (xoxb-) and a user token (xoxp-).";
  const selection = { ctx, machineKey: change.machineKey };
  const target = recipient(selection);
  if (typeof target === "string") return target;
  const stale = "The connection changed. Enter both tokens again.";
  if (change.slackConnection !== target.device.connection) return stale;
  // Check both original sign-ins in one read. Neither a machine key nor a replacement token proves ownership.
  try {
    const session = await firstRow(db, Query.select({ expires_at: sessions.expires_at }).pipe(
      Query.from(sessions),
      Query.innerJoin(deviceTokens, Query.eq(deviceTokens.token_hash, target.device.deviceHash)),
      Query.where(Query.and(Query.eq(sessions.token_hash, sender.sessionHash), Query.eq(deviceTokens.machine_key, change.machineKey)))));
    if (!session || !(session.expires_at > Date.now())) return "Check that the dashboard and computer are still signed in.";
  } catch {
    return "Could not verify both sign-ins. No tokens were sent.";
  }
  // Another socket can connect or close while the database read is in flight.
  const current = recipient(selection);
  if (dashboard.readyState !== WebSocket.OPEN || typeof current === "string" || current.device.connection !== change.slackConnection
    || current.device.deviceHash !== target.device.deviceHash) return stale;
  try {
    current.socket.send(JSON.stringify({ type: "setSlackTokens", botToken: change.botToken, userToken: change.userToken } satisfies HubToDaemon));
    return undefined;
  } catch {
    return "The daemon disconnected. Set both tokens when it reconnects.";
  }
}
