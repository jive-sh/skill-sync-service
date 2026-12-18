import { Schema } from "effect";
import { creation, type Publish, type Route } from "./events";

const id = Schema.NonEmptyString;
const Discord = Schema.Array(Schema.Struct({ id, channel_id: id, timestamp: id, author: Schema.Struct({ bot: Schema.optionalKey(Schema.Boolean) }) }));
const Slack = Schema.Struct({ ok: Schema.Literal(true), messages: Schema.Array(Schema.Struct({
  ts: id, latest_reply: Schema.optionalKey(id), bot_id: Schema.optionalKey(id),
})) });
const Github = Schema.Array(Schema.Struct({ node_id: id, created_at: id, issue_url: Schema.optionalKey(id), pull_request_url: Schema.optionalKey(id) }));
const Confluence = Schema.Struct({ results: Schema.Array(Schema.Struct({ id, createdAt: Schema.optionalKey(id) })) });

/** The server checks recent changes even with a healthy socket. Deep pagination, reactions without notifications
 * and the watch's access boundaries remain the responsibility of the daemon's independent full poll. */
export async function reconcile(r: Exclude<Route, { platform: "google-doc" }>, publish: Publish, since: number) {
  const get = async (url: string, authorization: string) => {
    const response = await fetch(url, { redirect: "error", headers: { authorization, "user-agent": "skill-sync" }, signal: AbortSignal.timeout(8000) });
    if (!response.ok) throw new Error("Comment check unavailable");
    return response.json();
  };
  const report = (conversation: string, post: string, time?: string) =>
    publish(r, { kind: "comment", conversation, post, fallback: true, ...creation(time) }, "comment/" + post);
  if (r.platform === "discord") {
    const messages = Schema.decodeUnknownSync(Discord)(await get("https://discord.com/api/v10/channels/" + encodeURIComponent(r.resource) + "/messages?limit=100", "Bot " + r.botToken));
    for (const m of [...messages].reverse()) {
      if (!m.author.bot && m.channel_id === r.resource && Date.parse(m.timestamp) >= since) await report(m.channel_id, m.id, m.timestamp);
    }
  } else if (r.platform === "slack") {
    const history = Schema.decodeUnknownSync(Slack)(await get("https://slack.com/api/conversations.history?limit=100&channel=" + encodeURIComponent(r.resource), "Bearer " + r.botToken));
    for (const m of [...history.messages].reverse()) {
      if (!m.bot_id && Number(m.ts) * 1000 >= since) await report(m.ts, m.ts);
      if (m.latest_reply && Number(m.latest_reply) * 1000 >= since) await report(m.ts, m.latest_reply);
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
