import { Effect, Option, Schema } from "effect";
import { creation, type Provider, type Publish } from "./events";

type Discord = Provider<"discord">;
const snowflake = Schema.NonEmptyString.check(Schema.isPattern(/^\d{1,20}$/));
const Frame = Schema.fromJsonString(
  Schema.Struct({
    op: Schema.Finite,
    t: Schema.OptionFromOptionalKey(Schema.OptionFromNullOr(Schema.String)),
    s: Schema.OptionFromOptionalKey(Schema.OptionFromNullOr(Schema.Finite)),
    d: Schema.Unknown,
  }),
);
const Hello = Schema.Struct({ heartbeat_interval: Schema.Finite });
const Ready = Schema.Struct({ session_id: Schema.NonEmptyString, resume_gateway_url: Schema.NonEmptyString, user: Schema.Struct({ id: snowflake }) });
const ChannelInfo = Schema.Struct({
  id: snowflake,
  parent_id: Schema.OptionFromOptionalKey(Schema.OptionFromNullOr(snowflake)),
  owner_id: Schema.OptionFromOptionalKey(snowflake),
});
const Channel = Schema.Struct({ ...ChannelInfo.fields, guild_id: snowflake });
const Guild = Schema.Struct({ id: snowflake, channels: Schema.Array(ChannelInfo), threads: Schema.Array(ChannelInfo) });
const ThreadList = Schema.Struct({ guild_id: snowflake, threads: Schema.Array(ChannelInfo) });
const Message = Schema.Struct({
  guild_id: snowflake,
  channel_id: snowflake,
  id: snowflake,
  timestamp: Schema.String,
  author: Schema.Struct({ id: snowflake, bot: Schema.OptionFromOptionalKey(Schema.Boolean) }),
});
const Reaction = Schema.Struct({ guild_id: snowflake, channel_id: snowflake, message_id: snowflake, user_id: snowflake });
interface Resume {
  readonly url: string;
  readonly session: string;
  readonly sequence: number;
}

const encodeHeartbeat = Schema.encodeSync(
  Schema.Struct({
    op: Schema.Literal(1),
    d: Schema.OptionFromNullOr(Schema.Finite),
  }),
);

/** A single ordered dispatch stream per organization bot. The checkpoint follows durable enqueue. */
export class DiscordGateway {
  private maybeSocket: Option.Option<WebSocket> = Option.none();
  private requireIdentify = false;
  private retry = 0;
  private readonly threads = new Map<string, typeof Channel.Type>();

  constructor(
    private readonly routes: readonly Discord[],
    private readonly storage: DurableObjectStorage,
    private readonly publish: Publish,
    private readonly open: (url: string) => WebSocket = (url) => new WebSocket(url),
    private readonly request: typeof fetch = fetch,
  ) {}

  async connect(): Promise<void> {
    if (Option.isSome(this.maybeSocket) || this.retry > Date.now()) return;
    const maybeBot = Option.fromUndefinedOr(this.routes[0]);
    if (Option.isNone(maybeBot)) return;
    const bot = maybeBot.value;
    // The session receives only message and reaction metadata. Changing intents requires a fresh IDENTIFY.
    const intents = 1 | 512 | 1024;
    const key = "gateway:" + JSON.stringify([bot.organization, bot.botId, intents]);
    const retry = this.retry;
    let maybeResume = this.requireIdentify ? Option.none<Resume>() : Option.fromUndefinedOr(await this.storage.get<Resume>(key));
    if (Option.isSome(this.maybeSocket) || this.retry !== retry) return;
    const baseUrl = Option.match(maybeResume, { onNone: () => "wss://gateway.discord.gg", onSome: (r) => r.url });
    const ws = this.open(baseUrl + "/?v=10&encoding=json");
    this.maybeSocket = Option.some(ws);
    let ack = true;
    let timer: ReturnType<typeof setTimeout>;
    let interval = 0;
    let pending = Promise.resolve();
    let failed = false;
    const send = (op: number, d: unknown) => ws.send(JSON.stringify({ op, d }));
    const sendHeartbeat = () => ws.send(JSON.stringify(encodeHeartbeat({ op: 1, d: Option.map(maybeResume, (r) => r.sequence) })));
    const close = () => {
      clearTimeout(timer);
      if (ws.readyState < 2) ws.close(4000, "reconnect");
    };
    const beat = () => {
      if (!ack || ws.readyState !== 1) return close();
      ack = false;
      sendHeartbeat();
      timer = setTimeout(beat, interval);
    };
    timer = setTimeout(close, 15000);
    ws.addEventListener("message", (e) => {
      if (ws.readyState !== 1) return;
      const maybeFrame = Schema.decodeUnknownOption(Frame)(e.data);
      if (Option.isNone(maybeFrame)) return close();
      const { op, s, d, t } = maybeFrame.value;
      const maybeSeq = Option.flatten(s);
      const maybeEventName = Option.flatten(t);
      if (op === 11) {
        ack = true;
        return;
      }
      if (op === 1) {
        sendHeartbeat();
        return;
      }
      if (op === 7) return close();
      if (op === 10) {
        const maybeHello = Schema.decodeUnknownOption(Hello)(d);
        if (Option.isNone(maybeHello) || maybeHello.value.heartbeat_interval <= 0) return close();
        interval = maybeHello.value.heartbeat_interval;
        clearTimeout(timer);
        timer = setTimeout(beat, Math.random() * interval);
        if (Option.isSome(maybeResume)) {
          send(6, { token: bot.botToken, session_id: maybeResume.value.session, seq: maybeResume.value.sequence });
        } else {
          send(2, { token: bot.botToken, intents, properties: { os: "linux", browser: "skill-sync", device: "skill-sync" } });
        }
        return;
      }
      pending = pending
        .then(async () => {
          if (op === 9) {
            if (d !== true) await this.storage.delete(key);
            close();
            return;
          }
          if (failed || op !== 0 || Option.isNone(maybeSeq) || Option.isNone(maybeEventName) || ws.readyState !== 1) return;
          const seq = maybeSeq.value;
          const eventName = maybeEventName.value;
          if (eventName === "READY") {
            const ready = Schema.decodeUnknownSync(Ready)(d);
            const url = new URL(ready.resume_gateway_url);
            if (ready.user.id !== bot.botId || url.protocol !== "wss:" || !url.hostname.endsWith(".discord.gg")) {
              this.retry = Date.now() + 300000;
              return close();
            }
            maybeResume = Option.some({ url: url.origin, session: ready.session_id, sequence: seq });
          }
          if (Option.isNone(maybeResume)) return close();
          const currentResume = maybeResume.value;
          await this.dispatch(eventName, d, currentResume.session + "/" + seq);
          const nextResume: Resume = { ...currentResume, sequence: seq };
          maybeResume = Option.some(nextResume);
          await this.storage.put(key, nextResume);
          this.requireIdentify = false;
        })
        .catch(() => {
          failed = true;
          close();
        });
    });
    ws.addEventListener("error", close);
    ws.addEventListener("close", (e) => {
      clearTimeout(timer);
      pending = pending.then(async () => {
        if (Option.isNone(this.maybeSocket) || this.maybeSocket.value !== ws) return;
        this.maybeSocket = Option.none();
        const delay = [4004, 4010, 4011, 4012, 4013, 4014].includes(e.code) ? 300000 : 5000;
        this.retry = Math.max(this.retry, Date.now() + delay);
        setTimeout(() => {
          this.connect().catch(() => {
            // Reconnect attempts are retried on the next alarm.
          });
        }, delay);
        if ([4007, 4009].includes(e.code)) {
          // Discord requires a new session even if the invalid checkpoint survives deletion.
          this.requireIdentify = true;
          try {
            await this.storage.delete(key);
          } catch {
            Effect.runSyncExit(Effect.logWarning(`Could not delete the Discord resume checkpoint after close ${e.code}`));
          }
        }
      });
    });
  }

  private async dispatch(type: string, data: unknown, identity: string): Promise<void> {
    // Guild snapshots include channel IDs without a guild_id. Cache them to avoid a REST lookup for
    // every unrelated channel in a watched guild. An evicted object resolves only uncached channels.
    if (type === "GUILD_CREATE") {
      const maybeGuild = Schema.decodeUnknownOption(Guild)(data);
      if (Option.isSome(maybeGuild) && this.routes.some((r) => r.tenant === maybeGuild.value.id)) {
        for (const entry of [...maybeGuild.value.channels, ...maybeGuild.value.threads]) {
          this.threads.set(entry.id, { ...entry, guild_id: maybeGuild.value.id });
        }
      }
      return;
    }
    if (type === "THREAD_LIST_SYNC") {
      const maybeList = Schema.decodeUnknownOption(ThreadList)(data);
      if (Option.isSome(maybeList) && this.routes.some((r) => r.tenant === maybeList.value.guild_id)) {
        for (const entry of maybeList.value.threads) this.threads.set(entry.id, { ...entry, guild_id: maybeList.value.guild_id });
      }
      return;
    }
    if (type === "CHANNEL_DELETE" || type === "THREAD_DELETE") {
      const maybeRemoved = Schema.decodeUnknownOption(ChannelInfo)(data);
      if (Option.isSome(maybeRemoved)) this.threads.delete(maybeRemoved.value.id);
      return;
    }
    if (["CHANNEL_CREATE", "CHANNEL_UPDATE", "THREAD_CREATE", "THREAD_UPDATE"].includes(type)) {
      const maybeThread = Schema.decodeUnknownOption(Channel)(data);
      if (Option.isSome(maybeThread) && this.routes.some((r) => r.tenant === maybeThread.value.guild_id)) {
        this.threads.set(maybeThread.value.id, maybeThread.value);
      }
      return;
    }
    if (!["MESSAGE_CREATE", "MESSAGE_REACTION_ADD", "MESSAGE_REACTION_REMOVE"].includes(type)) return;
    const maybeEvent: Option.Option<typeof Message.Type | typeof Reaction.Type> =
      type === "MESSAGE_CREATE" ? Schema.decodeUnknownOption(Message)(data) : Schema.decodeUnknownOption(Reaction)(data);
    if (Option.isNone(maybeEvent)) return;
    const e = maybeEvent.value;
    const routes = this.routes.filter((r) => r.tenant === e.guild_id);
    const maybeBot = Option.fromUndefinedOr(routes[0]);
    if (Option.isNone(maybeBot)) return;
    const bot = maybeBot.value;
    if ("author" in e ? Option.contains(e.author.bot, true) || e.author.id === bot.botId : e.user_id === bot.botId) return;
    let maybeRoute = Option.fromUndefinedOr(routes.find((r) => r.resource === e.channel_id));
    if (Option.isNone(maybeRoute)) {
      const maybeThread = Option.fromUndefinedOr(this.threads.get(e.channel_id));
      let thread: typeof Channel.Type;
      if (Option.isNone(maybeThread)) {
        const response = await this.request("https://discord.com/api/v10/channels/" + e.channel_id, {
          headers: { authorization: "Bot " + bot.botToken },
          redirect: "error",
          signal: AbortSignal.timeout(5000),
        });
        if (response.status === 403 || response.status === 404) return;
        // A failed lookup is not proof that a channel is unwatched. Abort this stream before saving
        // its sequence. RESUME then requests this dispatch again from the last durable checkpoint.
        if (!response.ok) {
          const delay = Number(Option.getOrElse(Option.fromNullOr(response.headers.get("retry-after")), () => "0"));
          if (response.status === 429 && Number.isFinite(delay) && delay > 0) this.retry = Date.now() + delay * 1000;
          throw new Error("Discord channel lookup unavailable");
        }
        thread = Schema.decodeUnknownSync(Channel)(await response.json());
        this.threads.set(thread.id, thread);
      } else {
        thread = maybeThread.value;
      }
      if (thread.guild_id !== e.guild_id || !Option.contains(thread.owner_id, bot.botId) || thread.id !== e.channel_id) return;
      const maybeParentId = Option.flatten(thread.parent_id);
      maybeRoute = Option.flatMap(maybeParentId, (parentId) => Option.fromUndefinedOr(routes.find((r) => r.resource === parentId)));
    }
    if (Option.isNone(maybeRoute)) return;
    if ("author" in e) {
      await this.publish(
        maybeRoute.value,
        { kind: "comment", conversation: e.channel_id, post: e.id, fallback: false, ...creation(Option.some(e.timestamp)) },
        "comment/" + e.id,
      );
    } else {
      await this.publish(maybeRoute.value, { kind: "reaction", conversation: e.channel_id, post: e.message_id, fallback: false }, identity);
    }
  }
}
