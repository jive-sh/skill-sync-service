import type { Env } from "../env";
import type { Attachment } from "../hub";
import { sha256Hex } from "../util";
import { DriveComments } from "./drive";
import { routes, scope, type Publish, type Route } from "./events";
import { DiscordGateway } from "./gateway";
import { reconcile } from "./reconcile";
import { webhook } from "./webhooks";

type Device = Extract<Attachment, { kind: "daemon" }>;
type Socket = Pick<WebSocket, "deserializeAttachment" | "readyState" | "send">;

export function recipient(route: Route, sockets: readonly Socket[]) {
  const live = sockets.filter(s => s.readyState === 1);
  if (live.length !== 1) return;
  const socket = live[0]!;
  const device = socket.deserializeAttachment() as Attachment;
  if (device.kind !== "daemon" || device.deviceHash !== route.deviceHash || !device.connection) return;
  return { socket, device };
}

export class CommentDelivery {
  private readonly routes: readonly Route[];
  private readonly drive: DriveComments;
  private readonly gateways: DiscordGateway[];
  private readonly publish: Publish;

  constructor(private readonly ctx: DurableObjectState, private readonly env: Env) {
    this.routes = routes(env.COMMENT_SOURCES);
    const sql = ctx.storage.sql;
    if (this.routes.length) {
      sql.exec("CREATE TABLE IF NOT EXISTS comment_events (id TEXT PRIMARY KEY, scope TEXT NOT NULL, event TEXT, sent_to TEXT, last_activity INTEGER NOT NULL)");
      sql.exec("CREATE INDEX IF NOT EXISTS comment_pending ON comment_events(scope, last_activity) WHERE event IS NOT NULL");
    }
    this.publish = async (route, notice, identity) => {
      const owner = scope(route);
      const id = await sha256Hex(JSON.stringify([owner, identity]));
      const event = JSON.stringify({ type: "commentEvent", id, platform: route.platform, tenant: route.tenant, resource: route.resource,
        ...(route.platform === "discord" ? { bot: route.botId } : {}), ...notice });
      const inserted = sql.exec("INSERT OR IGNORE INTO comment_events VALUES (?, ?, ?, NULL, 0)", id, owner, event);
      if (inserted.rowsWritten) await this.flush(route, id);
    };
    this.drive = new DriveComments(ctx.storage, this.publish);
    const bots = this.routes.filter(r => r.platform === "discord");
    this.gateways = [...Map.groupBy(bots, r => JSON.stringify([r.organization, r.botId])).values()]
      .map(group => new DiscordGateway(group, ctx.storage, this.publish));
  }

  async start(device: Device) {
    if (!this.routes.length) return;
    if (await this.ctx.storage.getAlarm() === null) await this.ctx.storage.setAlarm(Date.now() + 100);
    await Promise.allSettled(this.routes.filter(r => r.deviceHash === device.deviceHash).map(r => this.flush(r)));
  }

  async receive(request: Request) {
    const r = this.routes.find(route => new URL(request.url).pathname === "/comments/" + route.id);
    if (!r) return new Response(null, { status: 404 });
    try {
      return await webhook({ request, route: r, routes: this.routes, publish: this.publish, now: Date.now() / 1000,
        drive: (route, headers) => this.drive.notify(route, headers) });
    } catch {
      return new Response(null, { status: 400 });
    }
  }

  async alarm() {
    if (!this.routes.length) return;
    const now = Date.now();
    await this.ctx.storage.setAlarm(now + 30000);
    await Promise.allSettled([
      ...this.gateways.map(g => g.connect()),
      ...this.routes.map(r => this.flush(r)),
      ...this.routes.filter(r => r.platform === "google-doc").map(r => this.drive.renew(r)),
      ...this.routes.map(async r => {
        if (r.platform === "google-doc") return this.drive.changes(r, true);
        const key = "checked:" + scope(r);
        const since = await this.ctx.storage.get<number>(key) ?? now - 30000;
        await reconcile(r, this.publish, since - 1000, fetch, this.ctx.storage);
        await this.ctx.storage.put(key, now);
      }),
    ]);
    // A disconnection never expires unacknowledged work. Only compact acknowledged replay keys.
    this.ctx.storage.sql.exec("DELETE FROM comment_events WHERE event IS NULL AND last_activity < ?", now - 7 * 86400000);
  }

  private async current(route: Route) {
    // A route names a device sign-in, which belongs to one machine: its daemon's connections are the only candidates.
    const select = () => recipient(route, this.ctx.getWebSockets("daemon")
      .filter(s => (s.deserializeAttachment() as Attachment).kind === "daemon" && (s.deserializeAttachment() as Device).deviceHash === route.deviceHash));
    const before = select();
    if (!before) return;
    const valid = await this.env.DB.prepare("SELECT 1 FROM device_tokens WHERE token_hash = ? AND machine_key = ?")
      .bind(route.deviceHash, before.device.machineKey).first();
    const after = select();
    if (valid && before.device.connection === after?.device.connection) return after;
    return;
  }

  private async flush(route: Route, id?: string) {
    const sql = this.ctx.storage.sql;
    const owner = scope(route);
    // Rotate attempts so an unavailable batch cannot strand later messages across reconnects.
    const pending = () => sql.exec<{ id: string; event: string }>(
      "SELECT id, event FROM comment_events WHERE scope = ? AND event IS NOT NULL " +
      (id ? "AND id = ?" : "ORDER BY last_activity, rowid LIMIT 100"),
      owner, ...(id ? [id] : [])).toArray();
    if (!pending().length) return;
    const target = await this.current(route);
    if (!target) return;
    for (const event of pending()) {
      sql.exec("UPDATE comment_events SET sent_to = ?, last_activity = max(last_activity + 1, ?) WHERE id = ?", target.device.connection, Date.now(), event.id);
      target.socket.send(event.event);
    }
  }

  async acknowledge(device: Device, id: string) {
    for (const route of this.routes) {
      if (route.deviceHash !== device.deviceHash) continue;
      if ((await this.current(route))?.device.connection !== device.connection) return;
      const result = this.ctx.storage.sql.exec("UPDATE comment_events SET event = NULL, last_activity = ? WHERE id = ? AND scope = ? AND sent_to = ? AND event IS NOT NULL",
        Date.now(), id, scope(route), device.connection);
      if (result.rowsWritten) return;
    }
  }
}
