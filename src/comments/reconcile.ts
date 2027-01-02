import { Option, Schema } from "effect";
import { liveTransport, requestJson, type Transport } from "../http";
import { creation, scope, type Publish, type Route } from "./events";

const id = Schema.NonEmptyString;
const Channel = Schema.Struct({ id, guild_id: id });
const Workspace = Schema.Struct({ ok: Schema.Literal(true), team_id: id });
const Discord = Schema.Array(
  Schema.Struct({
    id,
    channel_id: id,
    timestamp: id,
    author: Schema.Struct({ bot: Schema.OptionFromOptionalKey(Schema.Boolean) }),
    reactions: Schema.OptionFromOptionalKey(Schema.Array(Schema.Struct({ count: Schema.Finite, emoji: Schema.Struct({ name: Schema.OptionFromNullOr(id) }) }))),
  }),
);
const ActiveThreads = Schema.Struct({
  threads: Schema.Array(
    Schema.Struct({
      id,
      guild_id: id,
      parent_id: Schema.OptionFromNullOr(id),
      owner_id: Schema.OptionFromOptionalKey(id),
      last_message_id: Schema.OptionFromOptionalKey(Schema.OptionFromNullOr(id)),
    }),
  ),
});
const Slack = Schema.Struct({
  ok: Schema.Literal(true),
  messages: Schema.Array(
    Schema.Struct({
      ts: id,
      latest_reply: Schema.OptionFromOptionalKey(id),
      bot_id: Schema.OptionFromOptionalKey(id),
      reactions: Schema.OptionFromOptionalKey(Schema.Array(Schema.Struct({ count: Schema.Finite, name: id }))),
    }),
  ),
});
const Github = Schema.Array(
  Schema.Struct({
    node_id: id,
    created_at: id,
    issue_url: Schema.OptionFromOptionalKey(id),
    pull_request_url: Schema.OptionFromOptionalKey(id),
  }),
);
const Reviews = Schema.Struct({
  data: Schema.Struct({
    repository: Schema.Struct({
      databaseId: Schema.Finite,
      nameWithOwner: id,
      pullRequests: Schema.Struct({
        nodes: Schema.Array(
          Schema.Struct({
            number: Schema.Finite,
            reviews: Schema.Struct({
              nodes: Schema.Array(
                Schema.Struct({
                  id,
                  createdAt: id,
                  submittedAt: Schema.OptionFromNullOr(id),
                }),
              ),
            }),
          }),
        ),
      }),
    }),
  }),
});
const recentReviews = `query RecentReviews($owner: String!, $name: String!) {
  repository(owner: $owner, name: $name) {
    databaseId nameWithOwner
    pullRequests(first: 25, states: OPEN, orderBy: {field: UPDATED_AT, direction: DESC}) {
      nodes { number reviews(last: 10) { nodes { id createdAt submittedAt } } }
    }
  }
}`;
const Confluence = Schema.Struct({ results: Schema.Array(Schema.Struct({ id, createdAt: Schema.OptionFromOptionalKey(id) })) });

/** The server checks recent changes even with a healthy socket. Deep pagination, reactions without notifications
 * and the watch's access boundaries remain the responsibility of the daemon's independent full poll. */
export async function reconcile(
  r: Exclude<Route, { platform: "google-doc" }>,
  publish: Publish,
  since: number,
  transport: Transport = liveTransport,
  maybeStorage: Option.Option<DurableObjectStorage> = Option.none(),
): Promise<void> {
  const get = async (url: string, authorization: string): Promise<unknown> => {
    const response = await requestJson(
      url,
      { method: "GET", redirect: "error", headers: { authorization, "user-agent": "skill-sync" }, signal: AbortSignal.timeout(8000) },
      transport,
    );
    if (!response.ok) throw new Error("Comment check unavailable");
    return Option.getOrThrow(response.maybeBody);
  };
  const report = (conversation: string, post: string, maybeTime: Option.Option<string> = Option.none()) =>
    publish(r, { kind: "comment", conversation, post, fallback: true, ...creation(maybeTime) }, "comment/" + post);
  // The first read establishes a baseline. A change can wake a read, never decide a plan. The daemon
  // verifies the current actors and the watch boundary, including on a replay after a failed checkpoint.
  const reactions = async (channel: string, current: Record<string, string>) => {
    if (Option.isNone(maybeStorage)) return;
    const storage = maybeStorage.value;
    const key = "reactions:" + scope(r) + ":" + channel;
    const maybePrevious = Option.fromUndefinedOr(await storage.get<Record<string, string>>(key));
    for (const [post, counts] of Object.entries(current)) {
      if (
        Option.isNone(maybePrevious) ||
        !Object.hasOwn(maybePrevious.value, post) ||
        Option.contains(Option.fromUndefinedOr(maybePrevious.value[post]), counts)
      ) {
        continue;
      }
      await publish(
        r,
        { kind: "reaction", conversation: r.platform === "slack" ? post : channel, post, fallback: true },
        JSON.stringify(["reaction", channel, post, since, counts]),
      );
    }
    await storage.put(key, current);
  };
  if (r.platform === "discord") {
    const api = "https://discord.com/api/v10/";
    const auth = "Bot " + r.botToken;
    const changed = async (channel: string) => {
      const messages = Schema.decodeUnknownSync(Discord)(await get(api + "channels/" + encodeURIComponent(channel) + "/messages?limit=100", auth));
      await reactions(
        channel,
        Object.fromEntries(
          messages
            .filter((m) => m.channel_id === channel)
            .map((m) => [
              m.id,
              JSON.stringify(
                Option.getOrElse(m.reactions, () => [])
                  .map((v) => Schema.encodeSync(Schema.Tuple([Schema.OptionFromNullOr(Schema.String), Schema.Number]))([v.emoji.name, v.count]))
                  .sort(),
              ),
            ]),
        ),
      );
      for (const m of [...messages].reverse()) {
        if (!Option.contains(m.author.bot, true) && m.channel_id === channel && Date.parse(m.timestamp) >= since) {
          await report(channel, m.id, Option.some(m.timestamp));
        }
      }
    };
    const parent = Schema.decodeUnknownSync(Channel)(await get(api + "channels/" + encodeURIComponent(r.resource), auth));
    if (parent.id !== r.resource || parent.guild_id !== r.tenant) throw new Error("Discord watch does not match its server");
    await changed(r.resource);
    const active = Schema.decodeUnknownSync(ActiveThreads)(await get(api + "guilds/" + encodeURIComponent(r.tenant) + "/threads/active", auth));
    for (const t of active.threads) {
      if (t.guild_id !== r.tenant || !Option.contains(t.parent_id, r.resource) || !Option.contains(t.owner_id, r.botId)) continue;
      // The snowflake only decides which thread to check. Measure Read from the message's own timestamp.
      const maybeLastMessage = Option.flatten(t.last_message_id);
      if (
        Option.isSome(maybeLastMessage) &&
        /^\d{1,20}$/.test(maybeLastMessage.value) &&
        Number(BigInt(maybeLastMessage.value) >> 22n) + 1420070400000 < since
      ) {
        continue;
      }
      await changed(t.id);
    }
  } else if (r.platform === "slack") {
    const auth = await requestJson(
      "https://slack.com/api/auth.test",
      {
        method: "POST",
        redirect: "error",
        signal: AbortSignal.timeout(8000),
        headers: { authorization: "Bearer " + r.botToken, "content-type": "application/json" },
        body: "{}",
        readErrorBody: false,
      },
      transport,
    );
    if (!auth.ok) throw new Error("Slack identity check unavailable");
    const identity = Schema.decodeUnknownSync(Workspace)(Option.getOrThrow(auth.maybeBody));
    if (identity.team_id !== r.tenant) throw new Error("Slack watch does not match its workspace");
    const history = Schema.decodeUnknownSync(Slack)(
      await get("https://slack.com/api/conversations.history?limit=100&channel=" + encodeURIComponent(r.resource), "Bearer " + r.botToken),
    );
    await reactions(
      r.resource,
      Object.fromEntries(
        history.messages.map((m) => [
          m.ts,
          JSON.stringify(
            Option.getOrElse(m.reactions, () => [])
              .map((v) => [v.name, v.count])
              .sort(),
          ),
        ]),
      ),
    );
    for (const m of [...history.messages].reverse()) {
      const candidates: ReadonlyArray<Option.Option<string>> = [Option.isSome(m.bot_id) ? Option.none() : Option.some(m.ts), m.latest_reply];
      for (const maybePost of candidates) {
        if (Option.isNone(maybePost)) continue;
        const post = maybePost.value;
        if (!/^\d+\.\d+$/.test(post) || !Number.isFinite(Number(post)) || Number(post) * 1000 < since) continue;
        await publish(r, { kind: "comment", conversation: m.ts, post, createdAt: Number(post), fallback: true }, "comment/" + post);
      }
    }
  } else if (r.platform === "github") {
    const parts = r.resource.split("/");
    const owner = Option.getOrElse(Option.fromUndefinedOr(parts[0]), () => "");
    const name = Option.getOrElse(Option.fromUndefinedOr(parts[1]), () => "");
    const response = await requestJson(
      "https://api.github.com/graphql",
      {
        method: "POST",
        redirect: "error",
        signal: AbortSignal.timeout(8000),
        headers: { authorization: "Bearer " + r.token, "user-agent": "skill-sync", "content-type": "application/json" },
        body: JSON.stringify({ query: recentReviews, variables: { owner, name } }),
        readErrorBody: false,
      },
      transport,
    );
    if (!response.ok) throw new Error("GitHub review check unavailable");
    const { repository } = Schema.decodeUnknownSync(Reviews)(Option.getOrThrow(response.maybeBody)).data;
    if (String(repository.databaseId) !== r.tenant || repository.nameWithOwner.toLowerCase() !== r.resource.toLowerCase()) {
      throw new Error("GitHub watch does not match its repository");
    }
    for (const pull of repository.pullRequests.nodes) {
      for (const review of pull.reviews.nodes) {
        if (Option.exists(review.submittedAt, (submittedAt) => Date.parse(submittedAt) >= since)) {
          await report(String(pull.number), review.id, Option.some(review.createdAt));
        }
      }
    }
    for (const kind of ["issues", "pulls"]) {
      const url =
        "https://api.github.com/repos/" + r.resource + "/" + kind + "/comments?per_page=100&since=" + encodeURIComponent(new Date(since).toISOString());
      const comments = Schema.decodeUnknownSync(Github)(await get(url, "Bearer " + r.token));
      for (const m of comments) {
        const maybeTargetUrl = Option.orElse(m.issue_url, () => m.pull_request_url);
        const maybeNumber = Option.flatMap(maybeTargetUrl, (targetUrl) =>
          Option.flatMap(Option.fromNullOr(targetUrl.match(/\/(\d+)$/)), (match) => Option.fromUndefinedOr(match[1])),
        );
        if (Option.isSome(maybeNumber) && Date.parse(m.created_at) >= since) {
          await report(maybeNumber.value, m.node_id, Option.some(m.created_at));
        }
      }
    }
  } else {
    for (const location of ["inline", "footer"]) {
      const url = r.tenant + "/wiki/api/v2/pages/" + encodeURIComponent(r.resource) + "/" + location + "-comments?sort=-created-date&limit=100";
      const comments = Schema.decodeUnknownSync(Confluence)(await get(url, r.authorization));
      for (const m of comments.results) {
        if (Option.exists(m.createdAt, (createdAt) => Date.parse(createdAt) >= since)) {
          await report(r.resource, m.id, m.createdAt);
        }
      }
      // Page lists contain roots only. Rotate child reads to bound subrequests on a busy page.
      // Keep a separate time for each thread so the interval between its turns is covered.
      const key = "replies:" + scope(r) + ":" + location;
      const previous: Record<string, number> = Option.isSome(maybeStorage)
        ? Option.getOrElse(Option.fromUndefinedOr(await maybeStorage.value.get<Record<string, number>>(key)), () => ({}))
        : {};
      const checked = new Map<string, number>(comments.results.map((m) => [m.id, Option.getOrElse(Option.fromUndefinedOr(previous[m.id]), () => since)]));
      const checkedOf = (threadId: string) => Option.getOrElse(Option.fromUndefinedOr(checked.get(threadId)), () => since);
      const next = [...comments.results].sort((a, b) => checkedOf(a.id) - checkedOf(b.id)).slice(0, 2);
      for (const thread of next) {
        const before = Date.now();
        const threadChecked = checkedOf(thread.id);
        const children = r.tenant + "/wiki/api/v2/" + location + "-comments/" + encodeURIComponent(thread.id) + "/children?sort=-created-date&limit=100";
        const replies = Schema.decodeUnknownSync(Confluence)(await get(children, r.authorization));
        for (const reply of replies.results) {
          if (Option.exists(reply.createdAt, (createdAt) => Date.parse(createdAt) >= threadChecked - 1000)) {
            await report(r.resource, reply.id, reply.createdAt);
          }
        }
        checked.set(thread.id, before);
      }
      if (Option.isSome(maybeStorage)) await maybeStorage.value.put(key, Object.fromEntries(checked));
    }
  }
}
