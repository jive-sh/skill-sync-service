import { Schema } from "effect";
import { creation, type Publish, type Route } from "./events";

const id = Schema.NonEmptyString;
const Discord = Schema.Array(Schema.Struct({ id, channel_id: id, timestamp: id, author: Schema.Struct({ bot: Schema.optionalKey(Schema.Boolean) }) }));
const ActiveThreads = Schema.Struct({ threads: Schema.Array(Schema.Struct({
  id, guild_id: id, parent_id: Schema.NullOr(id), owner_id: Schema.optionalKey(id), last_message_id: Schema.optionalKey(Schema.NullOr(id)),
})) });
const Slack = Schema.Struct({ ok: Schema.Literal(true), messages: Schema.Array(Schema.Struct({
  ts: id, latest_reply: Schema.optionalKey(id), bot_id: Schema.optionalKey(id),
})) });
const Github = Schema.Array(Schema.Struct({ node_id: id, created_at: id, issue_url: Schema.optionalKey(id), pull_request_url: Schema.optionalKey(id) }));
const Confluence = Schema.Struct({ results: Schema.Array(Schema.Struct({ id, createdAt: Schema.optionalKey(id) })) });

/** The server checks recent changes even with a healthy socket. Deep pagination, reactions without notifications
 * and the watch's access boundaries remain the responsibility of the daemon's independent full poll. */
export async function reconcile(r: Exclude<Route, { platform: "google-doc" }>, publish: Publish, since: number, request: typeof fetch = fetch) {
  const get = async (url: string, authorization: string) => {
    const response = await request(url, { redirect: "error", headers: { authorization, "user-agent": "skill-sync" }, signal: AbortSignal.timeout(8000) });
    if (!response.ok) throw new Error("Comment check unavailable");
    return response.json();
  };
  const report = (conversation: string, post: string, time?: string) =>
    publish(r, { kind: "comment", conversation, post, fallback: true, ...creation(time) }, "comment/" + post);
  if (r.platform === "discord") {
    const api = "https://discord.com/api/v10/";
    const auth = "Bot " + r.botToken;
    const changed = async (channel: string) => {
      const messages = Schema.decodeUnknownSync(Discord)(await get(api + "channels/" + encodeURIComponent(channel) + "/messages?limit=100", auth));
      for (const m of [...messages].reverse()) {
        if (!m.author.bot && m.channel_id === channel && Date.parse(m.timestamp) >= since) await report(channel, m.id, m.timestamp);
      }
    };
    await changed(r.resource);
    const active = Schema.decodeUnknownSync(ActiveThreads)(await get(api + "guilds/" + encodeURIComponent(r.tenant) + "/threads/active", auth));
    for (const t of active.threads) {
      if (t.guild_id !== r.tenant || t.parent_id !== r.resource || t.owner_id !== r.botId) continue;
      // The snowflake only decides which thread to check. Measure Read from the message's own timestamp.
      if (t.last_message_id && /^\d{1,20}$/.test(t.last_message_id) && Number(BigInt(t.last_message_id) >> 22n) + 1420070400000 < since) continue;
      await changed(t.id);
    }
  } else if (r.platform === "slack") {
    const history = Schema.decodeUnknownSync(Slack)(await get("https://slack.com/api/conversations.history?limit=100&channel=" + encodeURIComponent(r.resource), "Bearer " + r.botToken));
    for (const m of [...history.messages].reverse()) {
      for (const post of [m.bot_id ? undefined : m.ts, m.latest_reply]) {
        if (!post || !/^\d+\.\d+$/.test(post) || !Number.isFinite(Number(post)) || Number(post) * 1000 < since) continue;
        await publish(r, { kind: "comment", conversation: m.ts, post, createdAt: Number(post), fallback: true }, "comment/" + post);
      }
    }
  } else if (r.platform === "github") {
    for (const kind of ["issues", "pulls"]) {
      const url = "https://api.github.com/repos/" + r.resource + "/" + kind + "/comments?per_page=100&since=" + encodeURIComponent(new Date(since).toISOString());
      const comments = Schema.decodeUnknownSync(Github)(await get(url, "Bearer " + r.token));
      for (const m of comments) {
        const number = (m.issue_url ?? m.pull_request_url)?.match(/\/(\d+)$/)?.[1];
        if (number && Date.parse(m.created_at) >= since) await report(number, m.node_id, m.created_at);
      }
    }
  } else {
    for (const location of ["inline", "footer"]) {
      const url = r.tenant + "/wiki/api/v2/pages/" + encodeURIComponent(r.resource) + "/" + location + "-comments?sort=-created-date&limit=100";
      const comments = Schema.decodeUnknownSync(Confluence)(await get(url, r.authorization));
      for (const m of comments.results) if (m.createdAt && Date.parse(m.createdAt) >= since) await report(r.resource, m.id, m.createdAt);
    }
  }
}
