import { Option, Schema } from "effect";
import { creation, type Provider, type Publish } from "./events";

type Discord = Provider<"discord">;
const snowflake = Schema.NonEmptyString.check(Schema.isPattern(/^\d{1,20}$/));
const Frame = Schema.fromJsonString(Schema.Struct({
  op: Schema.Finite, t: Schema.optionalKey(Schema.NullOr(Schema.String)), s: Schema.optionalKey(Schema.NullOr(Schema.Finite)), d: Schema.Unknown,
}));
const Hello = Schema.Struct({ heartbeat_interval: Schema.Finite });
const Ready = Schema.Struct({ session_id: Schema.NonEmptyString, resume_gateway_url: Schema.NonEmptyString, user: Schema.Struct({ id: snowflake }) });
const ChannelInfo = Schema.Struct({ id: snowflake, parent_id: Schema.optionalKey(Schema.NullOr(snowflake)), owner_id: Schema.optionalKey(snowflake) });
const Channel = Schema.Struct({ ...ChannelInfo.fields, guild_id: snowflake });
const Guild = Schema.Struct({ id: snowflake, channels: Schema.Array(ChannelInfo), threads: Schema.Array(ChannelInfo) });
const ThreadList = Schema.Struct({ guild_id: snowflake, threads: Schema.Array(ChannelInfo) });
const Message = Schema.Struct({ guild_id: snowflake, channel_id: snowflake, id: snowflake, timestamp: Schema.String,
  author: Schema.Struct({ id: snowflake, bot: Schema.optionalKey(Schema.Boolean) }) });
const Reaction = Schema.Struct({ guild_id: snowflake, channel_id: snowflake, message_id: snowflake, user_id: snowflake });
interface Resume { url: string; session: string; sequence: number }

/** A single ordered dispatch stream per organization bot. The checkpoint follows durable enqueue. */
export class DiscordGateway {
  private socket?: WebSocket;
  private retry = 0;
  private readonly threads = new Map<string, typeof Channel.Type>();
  constructor(private readonly routes: readonly Discord[], private readonly storage: DurableObjectStorage, private readonly publish: Publish,
    private readonly open: (url: string) => WebSocket = url => new WebSocket(url), private readonly request: typeof fetch = fetch) {}

  async connect() {
    if (this.socket || this.retry > Date.now()) return;
    const bot = this.routes[0]!;
    // The session receives only message and reaction metadata. Changing intents requires a fresh IDENTIFY.
    const intents = 1 | 512 | 1024;
    const key = "gateway:" + JSON.stringify([bot.organization, bot.botId, intents]);
    let resume = await this.storage.get<Resume>(key);
    if (this.socket) return;
    const ws = this.open((resume?.url ?? "wss://gateway.discord.gg") + "/?v=10&encoding=json");
    this.socket = ws;
    let ack = true;
    let timer: ReturnType<typeof setTimeout>;
    let interval = 0;
    let pending = Promise.resolve();
    let failed = false;
    const send = (op: number, d: unknown) => ws.send(JSON.stringify({ op, d }));
    const close = () => {
      clearTimeout(timer);
      if (ws.readyState < 2) ws.close(4000, "reconnect");
    };
    const beat = () => {
      if (!ack || ws.readyState !== 1) return close();
      ack = false;
      send(1, resume?.sequence ?? null);
      timer = setTimeout(beat, interval);
    };
    timer = setTimeout(close, 15000);
    ws.addEventListener("message", e => {
      const frame = Schema.decodeUnknownOption(Frame)(e.data);
      if (Option.isNone(frame)) return close();
      const { op, s, d, t } = frame.value;
      if (op === 11) { ack = true; return; }
      if (op === 1) { send(1, resume?.sequence ?? null); return; }
      if (op === 7) return close();
      if (op === 10) {
        const hello = Schema.decodeUnknownOption(Hello)(d);
        if (Option.isNone(hello) || hello.value.heartbeat_interval <= 0) return close();
        interval = hello.value.heartbeat_interval;
        clearTimeout(timer);
        timer = setTimeout(beat, Math.random() * interval);
        if (resume) send(6, { token: bot.botToken, session_id: resume.session, seq: resume.sequence });
        else send(2, { token: bot.botToken, intents, properties: { os: "linux", browser: "skill-sync", device: "skill-sync" } });
        return;
      }
      pending = pending.then(async () => {
        if (op === 9) {
          if (d !== true) await this.storage.delete(key);
          close();
          return;
        }
        if (failed || op !== 0 || s == null || !t || ws.readyState !== 1) return;
        if (t === "READY") {
          const ready = Schema.decodeUnknownSync(Ready)(d);
          const url = new URL(ready.resume_gateway_url);
          if (ready.user.id !== bot.botId || url.protocol !== "wss:" || !url.hostname.endsWith(".discord.gg")) {
            this.retry = Date.now() + 300000;
            return close();
          }
          resume = { url: url.origin, session: ready.session_id, sequence: s };
        }
        if (!resume) return close();
        await this.dispatch(t, d, resume.session + "/" + s);
        resume = { ...resume, sequence: s };
        await this.storage.put(key, resume);
      }).catch(() => { failed = true; close(); });
    });
    ws.addEventListener("error", close);
    ws.addEventListener("close", e => {
      clearTimeout(timer);
      void pending.then(async () => {
        if ([4007, 4009].includes(e.code)) await this.storage.delete(key);
        this.socket = undefined;
        const delay = [4004, 4010, 4011, 4012, 4013, 4014].includes(e.code) ? 300000 : 5000;
        this.retry = Math.max(this.retry, Date.now() + delay);
        setTimeout(() => void this.connect().catch(() => undefined), delay);
      });
    });
  }

  private async dispatch(type: string, data: unknown, identity: string) {
    // Guild snapshots include channel IDs without a guild_id. Cache them to avoid a REST lookup for
    // every unrelated channel in a watched guild. An evicted object resolves only uncached channels.
    if (type === "GUILD_CREATE") {
      const guild = Schema.decodeUnknownOption(Guild)(data);
      if (Option.isSome(guild) && this.routes.some(r => r.tenant === guild.value.id)) {
        for (const entry of [...guild.value.channels, ...guild.value.threads]) this.threads.set(entry.id, { ...entry, guild_id: guild.value.id });
      }
      return;
    }
    if (type === "THREAD_LIST_SYNC") {
      const list = Schema.decodeUnknownOption(ThreadList)(data);
      if (Option.isSome(list) && this.routes.some(r => r.tenant === list.value.guild_id)) {
        for (const entry of list.value.threads) this.threads.set(entry.id, { ...entry, guild_id: list.value.guild_id });
      }
      return;
    }
    if (type === "CHANNEL_DELETE" || type === "THREAD_DELETE") {
      const removed = Schema.decodeUnknownOption(ChannelInfo)(data);
      if (Option.isSome(removed)) this.threads.delete(removed.value.id);
      return;
    }
    if (["CHANNEL_CREATE", "CHANNEL_UPDATE", "THREAD_CREATE", "THREAD_UPDATE"].includes(type)) {
      const thread = Schema.decodeUnknownOption(Channel)(data);
      if (Option.isSome(thread) && this.routes.some(r => r.tenant === thread.value.guild_id)) this.threads.set(thread.value.id, thread.value);
      return;
    }
    if (!["MESSAGE_CREATE", "MESSAGE_REACTION_ADD", "MESSAGE_REACTION_REMOVE"].includes(type)) return;
    const event = type === "MESSAGE_CREATE" ? Schema.decodeUnknownOption(Message)(data) : Schema.decodeUnknownOption(Reaction)(data);
    if (event._tag === "None") return;
    const e = event.value;
    const routes = this.routes.filter(r => r.tenant === e.guild_id);
    const bot = routes[0];
    if (!bot || ("author" in e ? e.author.bot || e.author.id === bot.botId : e.user_id === bot.botId)) return;
    let route = routes.find(r => r.resource === e.channel_id);
    if (!route) {
      let thread = this.threads.get(e.channel_id);
      if (!thread) {
        const response = await this.request("https://discord.com/api/v10/channels/" + e.channel_id, {
          headers: { authorization: "Bot " + bot.botToken }, redirect: "error", signal: AbortSignal.timeout(5000),
        });
        if (response.status === 403 || response.status === 404) return;
        // A failed lookup is not proof that a channel is unwatched. Abort this stream before saving
        // its sequence. RESUME then requests this dispatch again from the last durable checkpoint.
        if (!response.ok) {
          const delay = Number(response.headers.get("retry-after"));
          if (response.status === 429 && Number.isFinite(delay) && delay > 0) this.retry = Date.now() + delay * 1000;
          throw new Error("Discord channel lookup unavailable");
        }
        thread = Schema.decodeUnknownSync(Channel)(await response.json());
        this.threads.set(thread.id, thread);
      }
      if (thread.guild_id !== e.guild_id || thread.owner_id !== bot.botId || thread.id !== e.channel_id) return;
      route = routes.find(r => r.resource === thread.parent_id);
    }
    if (!route) return;
    if ("author" in e) await this.publish(route, { kind: "comment", conversation: e.channel_id, post: e.id, fallback: false, ...creation(e.timestamp) }, "comment/" + e.id);
    else await this.publish(route, { kind: "reaction", conversation: e.channel_id, post: e.message_id, fallback: false }, identity);
  }
}
