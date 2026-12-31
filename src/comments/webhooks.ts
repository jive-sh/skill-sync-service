import { Option, Schema } from "effect";
import { sha256Hex } from "../util";
import { creation, type Provider, type Publish, type Route } from "./events";

const bytes = new TextEncoder();
export const MAX_WEBHOOK_BYTES = 1024 * 1024;

/** Reject oversized declarations immediately. Count the actual bytes as they arrive, including chunked
 * requests, before retaining each chunk or doing any signature verification or provider work. */
async function boundedBody(request: Request): Promise<Option.Option<string>> {
  const contentLength = Number(Option.getOrElse(Option.fromNullOr(request.headers.get("content-length")), () => "0"));
  if (contentLength > MAX_WEBHOOK_BYTES) return Option.none();
  const maybeBody = Option.fromNullOr(request.body);
  if (Option.isNone(maybeBody)) return Option.some("");
  const reader = maybeBody.value.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  let size = 0;
  let raw = "";
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) return Option.some(raw + decoder.decode());
      const chunkValue: unknown = chunk.value;
      if (!(chunkValue instanceof Uint8Array)) return Option.none();
      size += chunkValue.byteLength;
      if (size > MAX_WEBHOOK_BYTES) {
        await reader.cancel().catch(() => {
          // Ignore cancel failures once the request is rejected.
        });
        return Option.none();
      }
      raw += decoder.decode(chunkValue, { stream: true });
    }
  } finally {
    reader.releaseLock();
  }
}

const from64 = (value: string) => Uint8Array.from(atob(value.replaceAll("-", "+").replaceAll("_", "/")), (c) => c.charCodeAt(0));
const decode = (value: string) => new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(from64(value));

async function verified(secret: string, signature: Uint8Array, payload: string): Promise<boolean> {
  const key = await crypto.subtle.importKey("raw", bytes.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
  return crypto.subtle.verify("HMAC", key, new Uint8Array(signature), bytes.encode(payload));
}

const id = Schema.NonEmptyString;
const ts = id.check(Schema.isPattern(/^\d+\.\d+$/));
const Slack = Schema.fromJsonString(
  Schema.Union([
    Schema.Struct({ type: Schema.Literal("url_verification"), challenge: id }),
    Schema.Struct({
      type: Schema.Literal("event_callback"),
      team_id: id,
      api_app_id: id,
      event_id: id,
      event: Schema.Union([
        Schema.Struct({
          type: Schema.Literals(["message", "app_mention"]),
          channel: id,
          ts,
          thread_ts: Schema.OptionFromOptionalKey(ts),
          bot_id: Schema.OptionFromOptionalKey(id),
          subtype: Schema.OptionFromOptionalKey(id),
        }),
        Schema.Struct({
          type: Schema.Literals(["reaction_added", "reaction_removed"]),
          item: Schema.Struct({ type: Schema.Literal("message"), channel: id, ts }),
        }),
      ]),
    }),
  ]),
);
const Github = Schema.fromJsonString(
  Schema.Struct({
    action: id,
    repository: Schema.Struct({ id: Schema.Finite, full_name: id }),
    issue: Schema.OptionFromOptionalKey(Schema.Struct({ number: Schema.Finite, pull_request: Schema.OptionFromOptionalKey(Schema.Unknown) })),
    pull_request: Schema.OptionFromOptionalKey(Schema.Struct({ number: Schema.Finite })),
    comment: Schema.OptionFromOptionalKey(Schema.Struct({ node_id: id, created_at: id })),
    review: Schema.OptionFromOptionalKey(Schema.Struct({ node_id: id, created_at: Schema.OptionFromOptionalKey(id), submitted_at: Schema.NullOr(id) })),
  }),
);
const Confluence = Schema.fromJsonString(
  Schema.Struct({
    comment: Schema.Struct({
      parent: Schema.Struct({ id: Schema.Finite, contentType: Schema.Literal("page") }),
      id: Schema.Finite,
      creationDate: Schema.Finite,
      contentType: Schema.Literal("comment"),
    }),
  }),
);
const Header = Schema.fromJsonString(Schema.Struct({ alg: Schema.Literal("HS256") }));
const Claims = Schema.fromJsonString(Schema.Struct({ iss: id, iat: Schema.Finite, exp: Schema.Finite, qsh: id }));

async function connectJwt(request: Request, route: Provider<"confluence">, now: number): Promise<boolean> {
  const maybeAuth = Option.fromNullOr(request.headers.get("authorization"));
  const maybeMatch = Option.flatMap(maybeAuth, (auth) => Option.fromNullOr(auth.match(/^JWT ([\w-]+)\.([\w-]+)\.([\w-]+)$/)));
  if (Option.isNone(maybeMatch)) return false;
  const maybeHeader = Option.fromUndefinedOr(maybeMatch.value[1]);
  const maybePayload = Option.fromUndefinedOr(maybeMatch.value[2]);
  const maybeSignature = Option.fromUndefinedOr(maybeMatch.value[3]);
  if (Option.isNone(maybeHeader) || Option.isNone(maybePayload) || Option.isNone(maybeSignature)) return false;
  Schema.decodeUnknownSync(Header)(decode(maybeHeader.value));
  if (!(await verified(route.secret, from64(maybeSignature.value), maybeHeader.value + "." + maybePayload.value))) return false;
  const claims = Schema.decodeUnknownSync(Claims)(decode(maybePayload.value));
  return (
    claims.iss === route.issuer &&
    claims.iat <= now + 30 &&
    claims.iat >= now - 300 &&
    claims.exp > now &&
    claims.exp > claims.iat &&
    claims.qsh === (await sha256Hex("POST&" + new URL(request.url).pathname + "&"))
  );
}

const denied = () => new Response("", { status: 403 });
const accepted = () => new Response("", { status: 204 });

/** Only a verified delivery for the configured installation may wake its owner. A notice never carries instructions. */
export async function webhook(input: {
  readonly request: Request;
  readonly route: Route;
  readonly maybeRoutes: Option.Option<readonly Route[]>;
  readonly publish: Publish;
  readonly drive: (r: Provider<"google-doc">, headers: Headers) => Promise<boolean>;
  readonly now: number;
}): Promise<Response> {
  const { request, route, now, publish } = input;
  const url = new URL(request.url);
  if (request.method !== "POST" || url.search.length > 0 || url.pathname !== "/comments/" + route.id) return denied();
  if (route.platform === "discord") return denied();
  const headers = request.headers;
  const maybeRaw = await boundedBody(request);
  if (Option.isNone(maybeRaw)) return new Response("", { status: 413 });
  const raw = maybeRaw.value;
  if (route.platform === "google-doc") return (await input.drive(route, headers)) ? accepted() : denied();
  const allRoutes = Option.getOrElse(input.maybeRoutes, () => [route]);
  if (route.platform === "confluence") {
    if (!(await connectJwt(request, route, now))) return denied();
    const { comment } = Schema.decodeUnknownSync(Confluence)(raw);
    const maybeTarget = Option.fromUndefinedOr(
      allRoutes.find(
        (r) =>
          r.platform === "confluence" &&
          r.tenant === route.tenant &&
          r.issuer === route.issuer &&
          r.secret === route.secret &&
          r.organization === route.organization &&
          r.resource === String(comment.parent.id),
      ),
    );
    if (Option.isNone(maybeTarget)) return denied();
    // Connect's qsh binds the URI, not the JSON. The daemon verifies membership and the post with Confluence.
    await publish(
      maybeTarget.value,
      { kind: "comment", conversation: maybeTarget.value.resource, post: String(comment.id), fallback: false },
      "comment/" + comment.id,
    );
    return accepted();
  }
  const slack = route.platform === "slack";
  const timestamp = Option.getOrElse(Option.fromNullOr(headers.get("x-slack-request-timestamp")), () => "");
  if (slack && (!/^\d+$/.test(timestamp) || Math.abs(now - Number(timestamp)) > 300)) return denied();
  const signature = Option.getOrElse(Option.fromNullOr(headers.get(slack ? "x-slack-signature" : "x-hub-signature-256")), () => "");
  const maybeHex = Option.flatMap(Option.fromNullOr(signature.match(slack ? /^v0=([a-f0-9]{64})$/ : /^sha256=([a-f0-9]{64})$/)), (match) =>
    Option.fromUndefinedOr(match[1]),
  );
  if (Option.isNone(maybeHex)) return denied();
  const maybePairs = Option.fromNullOr(maybeHex.value.match(/../g));
  if (
    Option.isNone(maybePairs) ||
    !(await verified(
      route.secret,
      Uint8Array.from(maybePairs.value, (pair) => parseInt(pair, 16)),
      slack ? "v0:" + timestamp + ":" + raw : raw,
    ))
  ) {
    return denied();
  }
  if (route.platform === "slack") {
    const payload = Schema.decodeUnknownSync(Slack)(raw);
    if (payload.type === "url_verification") return Response.json({ challenge: payload.challenge });
    if (payload.api_app_id !== route.appId) return denied();
    const e = payload.event;
    const channel = "item" in e ? e.item.channel : e.channel;
    const maybeTarget = Option.fromUndefinedOr(
      allRoutes.find(
        (r) => r.platform === "slack" && r.appId === route.appId && r.secret === route.secret && r.tenant === payload.team_id && r.resource === channel,
      ),
    );
    if (Option.isNone(maybeTarget)) return denied();
    if ("item" in e) {
      await publish(maybeTarget.value, { kind: "reaction", conversation: e.item.ts, post: e.item.ts, fallback: false }, payload.event_id);
    } else if (Option.isNone(e.bot_id) && (Option.isNone(e.subtype) || ["file_share", "me_message", "thread_broadcast"].includes(e.subtype.value))) {
      await publish(
        maybeTarget.value,
        { kind: "comment", conversation: Option.getOrElse(e.thread_ts, () => e.ts), post: e.ts, createdAt: Number(e.ts), fallback: false },
        "comment/" + e.ts,
      );
    }
    return accepted();
  }
  const maybeEvent = Option.fromNullOr(headers.get("x-github-event"));
  if (Option.contains(maybeEvent, "ping")) return accepted();
  const payload = Schema.decodeUnknownSync(Github)(raw);
  if (String(payload.repository.id) !== route.tenant || payload.repository.full_name.toLowerCase() !== route.resource.toLowerCase()) return denied();
  const maybeNumber: Option.Option<number> =
    Option.contains(maybeEvent, "issue_comment") && Option.exists(payload.issue, (issue) => Option.isSome(issue.pull_request))
      ? Option.map(payload.issue, (issue) => issue.number)
      : Option.contains(maybeEvent, "pull_request_review_comment") || Option.contains(maybeEvent, "pull_request_review")
        ? Option.map(payload.pull_request, (pr) => pr.number)
        : Option.none();
  const review = Option.contains(maybeEvent, "pull_request_review");
  if (Option.isNone(maybeNumber) || payload.action !== (review ? "submitted" : "created")) return accepted();
  if (review) {
    if (Option.isNone(payload.review)) return accepted();
    const post = payload.review.value;
    await publish(
      route,
      { kind: "comment", conversation: String(maybeNumber.value), post: post.node_id, fallback: false, ...creation(post.created_at) },
      "comment/" + post.node_id,
    );
  } else {
    if (Option.isNone(payload.comment)) return accepted();
    const post = payload.comment.value;
    // The delivery header isn't signed. Replaying the same body under a different header must have no effect.
    await publish(
      route,
      { kind: "comment", conversation: String(maybeNumber.value), post: post.node_id, fallback: false, ...creation(Option.some(post.created_at)) },
      "comment/" + post.node_id,
    );
  }
  return accepted();
}
