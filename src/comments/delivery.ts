import { Option, Schema } from "effect";
import { Function, Query } from "effect-qb";
import { commentEvents, commentEventsByRow, deviceTokens, firstRow, storageRows } from "../database";
import { commentSourcesOf, type Env } from "../env";
import { decodeAttachment, type Attachment } from "../attachment";
import { liveTransport } from "../http";
import { sha256Hex } from "../util";
import { DriveComments } from "./drive";
import { routes, scope, type Publish, type Route } from "./events";
import { DiscordGateway } from "./gateway";
import { reconcile } from "./reconcile";
import { webhook } from "./webhooks";

type Device = Extract<Attachment, { kind: "daemon" }>;
type Socket = Pick<WebSocket, "deserializeAttachment" | "readyState" | "send">;

const encodeNullSentTo = Schema.encodeSync(Schema.Struct({ sent_to: Schema.OptionFromNullOr(Schema.String) }));
const encodeNullEvent = Schema.encodeSync(Schema.Struct({ event: Schema.OptionFromNullOr(Schema.String) }));

export function recipient(route: Route, sockets: readonly Socket[]): Option.Option<{ readonly socket: Socket; readonly device: Device }> {
  const live = sockets.filter((s) => s.readyState === 1);
  if (live.length !== 1) return Option.none();
  const maybeSocket = Option.fromUndefinedOr(live[0]);
  if (Option.isNone(maybeSocket)) return Option.none();
  const socket = maybeSocket.value;
  const maybeDevice = decodeAttachment(socket.deserializeAttachment());
  if (Option.isNone(maybeDevice) || maybeDevice.value.kind !== "daemon") return Option.none();
  const device = maybeDevice.value;
  if (device.deviceHash !== route.deviceHash || device.connection.length === 0) return Option.none();
  return Option.some({ socket, device });
}

export class CommentDelivery {
  private readonly routes: readonly Route[];
  private readonly drive: DriveComments;
  private readonly gateways: DiscordGateway[];
  private readonly publish: Publish;

  constructor(
    private readonly ctx: DurableObjectState,
    private readonly env: Env,
  ) {
    this.routes = routes(commentSourcesOf(env));
    const sql = ctx.storage.sql;
    if (this.routes.length > 0) {
      storageRows(sql, Query.createTable(commentEvents, { ifNotExists: true }));
      // A hub created before effect-qb has this index only over events still to deliver (WHERE event IS NOT NULL), which
      // effect-qb cannot declare; one created since has it over every row. Each serves the pending-events query alike.
      storageRows(sql, Query.createIndex(commentEvents, ["scope", "last_activity"], { name: "comment_pending", ifNotExists: true }));
    }
    this.publish = async (route, notice, identity) => {
      const owner = scope(route);
      const id = await sha256Hex(JSON.stringify([owner, identity]));
      const event = JSON.stringify({
        type: "commentEvent",
        id,
        platform: route.platform,
        tenant: route.tenant,
        resource: route.resource,
        ...(route.platform === "discord" ? { bot: route.botId } : {}),
        ...notice,
      });
      const inserted = storageRows(
        sql,
        Query.upsert(commentEvents, { id, scope: owner, event, ...encodeNullSentTo({ sent_to: Option.none() }), last_activity: 0 }, ["id"]).pipe(
          Query.returning({ id: commentEvents.id }),
        ),
      );
      if (inserted.length > 0) await this.flush(route, Option.some(id));
    };
    this.drive = new DriveComments(ctx.storage, this.publish);
    const bots = this.routes.filter((r) => r.platform === "discord");
    this.gateways = [...Map.groupBy(bots, (r) => JSON.stringify([r.organization, r.botId])).values()].map(
      (group) => new DiscordGateway(group, ctx.storage, this.publish),
    );
  }

  async start(device: Device): Promise<void> {
    if (this.routes.length === 0) return;
    if (Option.isNone(Option.fromNullOr(await this.ctx.storage.getAlarm()))) await this.ctx.storage.setAlarm(Date.now() + 100);
    await Promise.allSettled(this.routes.filter((r) => r.deviceHash === device.deviceHash).map((r) => this.flush(r, Option.none())));
  }

  async receive(request: Request): Promise<Response> {
    const maybeRoute = Option.fromUndefinedOr(this.routes.find((route) => new URL(request.url).pathname === "/comments/" + route.id));
    if (Option.isNone(maybeRoute)) return new Response("", { status: 404 });
    try {
      return await webhook({
        request,
        route: maybeRoute.value,
        maybeRoutes: Option.some(this.routes),
        publish: this.publish,
        now: Date.now() / 1000,
        drive: (route, headers) => this.drive.notify(route, headers),
      });
    } catch {
      return new Response("", { status: 400 });
    }
  }

  async alarm(): Promise<void> {
    if (this.routes.length === 0) return;
    const now = Date.now();
    await this.ctx.storage.setAlarm(now + 30000);
    await Promise.allSettled([
      ...this.gateways.map((g) => g.connect()),
      ...this.routes.map((r) => this.flush(r, Option.none())),
      ...this.routes.filter((r) => r.platform === "google-doc").map((r) => this.drive.renew(r)),
      ...this.routes.map(async (r) => {
        if (r.platform === "google-doc") return this.drive.changes(r, true);
        const key = "checked:" + scope(r);
        const since = Option.getOrElse(Option.fromUndefinedOr(await this.ctx.storage.get<number>(key)), () => now - 30000);
        await reconcile(r, this.publish, since - 1000, liveTransport, Option.some(this.ctx.storage));
        await this.ctx.storage.put(key, now);
      }),
    ]);
    // A disconnection never expires unacknowledged work. Only compact acknowledged replay keys.
    storageRows(
      this.ctx.storage.sql,
      Query.delete(commentEvents).pipe(Query.where(Query.and(Query.isNull(commentEvents.event), Query.lt(commentEvents.last_activity, now - 7 * 86400000)))),
    );
  }

  private async current(route: Route): Promise<Option.Option<{ readonly socket: Socket; readonly device: Device }>> {
    // A route names a device sign-in, which belongs to one machine: its daemon's connections are the only candidates.
    const select = () =>
      recipient(
        route,
        this.ctx
          .getWebSockets("daemon")
          .filter((s) => Option.exists(decodeAttachment(s.deserializeAttachment()), (info) => info.kind === "daemon" && info.deviceHash === route.deviceHash)),
      );
    const maybeBefore = select();
    if (Option.isNone(maybeBefore)) return Option.none();
    const maybeValid = await firstRow(
      this.env.DB,
      Query.select({ token_hash: deviceTokens.token_hash }).pipe(
        Query.from(deviceTokens),
        Query.where(Query.and(Query.eq(deviceTokens.token_hash, route.deviceHash), Query.eq(deviceTokens.machine_key, maybeBefore.value.device.machineKey))),
      ),
    );
    const maybeAfter = select();
    if (Option.isSome(maybeValid) && Option.exists(maybeAfter, (after) => after.device.connection === maybeBefore.value.device.connection)) {
      return maybeAfter;
    }
    return Option.none();
  }

  private async flush(route: Route, maybeId: Option.Option<string>): Promise<void> {
    const sql = this.ctx.storage.sql;
    const owner = scope(route);
    // Rotate attempts so an unavailable batch cannot strand later messages across reconnects.
    const events = commentEventsByRow;
    const select = Query.select({ id: events.id, event: events.event }).pipe(Query.from(events));
    const waiting = Query.and(Query.eq(events.scope, owner), Query.isNotNull(events.event));
    const pending = () =>
      Option.match(maybeId, {
        onSome: (id) => storageRows(sql, select.pipe(Query.where(Query.and(waiting, Query.eq(events.id, id))))),
        onNone: () => storageRows(sql, select.pipe(Query.where(waiting), Query.orderBy(events.last_activity), Query.orderBy(events.rowid), Query.limit(100))),
      }).flatMap((row) =>
        Option.match(Option.fromNullOr(row.event), {
          onNone: () => [],
          onSome: (event) => [{ id: row.id, event }],
        }),
      );
    if (pending().length === 0) return;
    const maybeTarget = await this.current(route);
    if (Option.isNone(maybeTarget)) return;
    const target = maybeTarget.value;
    for (const event of pending()) {
      // last_activity becomes max(last_activity + 1, now): later than before even if the clock is not.
      const next = Function.add(commentEvents.last_activity, 1);
      const now = Date.now();
      storageRows(
        sql,
        Query.update(commentEvents, {
          sent_to: target.device.connection,
          last_activity: Query.case().when(Query.gt(next, now), next).else(now),
        }).pipe(Query.where(Query.eq(commentEvents.id, event.id))),
      );
      target.socket.send(event.event);
    }
  }

  async acknowledge(device: Device, id: string): Promise<void> {
    for (const route of this.routes) {
      if (route.deviceHash !== device.deviceHash) continue;
      const maybeCurrent = await this.current(route);
      if (!Option.exists(maybeCurrent, (current) => current.device.connection === device.connection)) return;
      const acknowledged = storageRows(
        this.ctx.storage.sql,
        Query.update(commentEvents, { ...encodeNullEvent({ event: Option.none() }), last_activity: Date.now() }).pipe(
          Query.where(
            Query.and(
              Query.eq(commentEvents.id, id),
              Query.eq(commentEvents.scope, scope(route)),
              Query.eq(commentEvents.sent_to, device.connection),
              Query.isNotNull(commentEvents.event),
            ),
          ),
          Query.returning({ id: commentEvents.id }),
        ),
      );
      if (acknowledged.length > 0) return;
    }
  }
}
