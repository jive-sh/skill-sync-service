import { Function, Query } from "effect-qb";
import { commentEvents, commentEventsByRow, deviceTokens, firstRow, onConflictDoNothing, storageRows } from "../database";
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
      storageRows(sql, Query.createTable(commentEvents, { ifNotExists: true }));
      // A hub created before effect-qb has this index only over events still to deliver (WHERE event IS NOT NULL), which
      // effect-qb cannot declare; one created since has it over every row. Each serves the pending-events query alike.
      storageRows(sql, Query.createIndex(commentEvents, ["scope", "last_activity"], { name: "comment_pending", ifNotExists: true }));
    }
    this.publish = async (route, notice, identity) => {
      const owner = scope(route);
      const id = await sha256Hex(JSON.stringify([owner, identity]));
      const event = JSON.stringify({ type: "commentEvent", id, platform: route.platform, tenant: route.tenant, resource: route.resource,
        ...(route.platform === "discord" ? { bot: route.botId } : {}), ...notice });
      const inserted = storageRows(sql, Query.insert(commentEvents, { id, scope: owner, event, sent_to: null, last_activity: 0 }).pipe(
        onConflictDoNothing(["id"]), Query.returning({ id: commentEvents.id })));
      if (inserted.length > 0) await this.flush(route, id);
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
    storageRows(this.ctx.storage.sql, Query.delete(commentEvents).pipe(
      Query.where(Query.and(Query.isNull(commentEvents.event), Query.lt(commentEvents.last_activity, now - 7 * 86400000)))));
  }

  private async current(route: Route) {
    // A route names a device sign-in, which belongs to one machine: its daemon's connections are the only candidates.
    const select = () => recipient(route, this.ctx.getWebSockets("daemon")
      .filter(s => (s.deserializeAttachment() as Attachment).kind === "daemon" && (s.deserializeAttachment() as Device).deviceHash === route.deviceHash));
    const before = select();
    if (!before) return;
    const valid = await firstRow(this.env.DB, Query.select({ token_hash: deviceTokens.token_hash }).pipe(Query.from(deviceTokens),
      Query.where(Query.and(Query.eq(deviceTokens.token_hash, route.deviceHash), Query.eq(deviceTokens.machine_key, before.device.machineKey)))));
    const after = select();
    if (valid !== undefined && before.device.connection === after?.device.connection) return after;
    return;
  }

  private async flush(route: Route, id?: string) {
    const sql = this.ctx.storage.sql;
    const owner = scope(route);
    // Rotate attempts so an unavailable batch cannot strand later messages across reconnects.
    const events = commentEventsByRow;
    const select = Query.select({ id: events.id, event: events.event }).pipe(Query.from(events));
    const waiting = Query.and(Query.eq(events.scope, owner), Query.isNotNull(events.event));
    const pending = () => (id
      ? storageRows(sql, select.pipe(Query.where(Query.and(waiting, Query.eq(events.id, id)))))
      : storageRows(sql, select.pipe(Query.where(waiting), Query.orderBy(events.last_activity), Query.orderBy(events.rowid), Query.limit(100))))
      .flatMap((row) => row.event === null ? [] : [{ id: row.id, event: row.event }]);
    if (!pending().length) return;
    const target = await this.current(route);
    if (!target) return;
    for (const event of pending()) {
      // last_activity becomes max(last_activity + 1, now): later than before even if the clock is not.
      const next = Function.add(commentEvents.last_activity, 1);
      const now = Date.now();
      storageRows(sql, Query.update(commentEvents, {
        sent_to: target.device.connection, last_activity: Query.case().when(Query.gt(next, now), next).else(now),
      }).pipe(Query.where(Query.eq(commentEvents.id, event.id))));
      target.socket.send(event.event);
    }
  }

  async acknowledge(device: Device, id: string) {
    for (const route of this.routes) {
      if (route.deviceHash !== device.deviceHash) continue;
      if ((await this.current(route))?.device.connection !== device.connection) return;
      const acknowledged = storageRows(this.ctx.storage.sql, Query.update(commentEvents, { event: null, last_activity: Date.now() }).pipe(
        Query.where(Query.and(Query.eq(commentEvents.id, id), Query.eq(commentEvents.scope, scope(route)),
          Query.eq(commentEvents.sent_to, device.connection), Query.isNotNull(commentEvents.event))),
        Query.returning({ id: commentEvents.id })));
      if (acknowledged.length > 0) return;
    }
  }
}
