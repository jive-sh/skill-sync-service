import { Schema } from "effect";
import { sha256Hex } from "../util";
import { creation, type Provider, type Publish, type Route } from "./events";

const bytes = new TextEncoder();
export const MAX_WEBHOOK_BYTES = 1024 * 1024;

/** Reject oversized declarations immediately. Count the actual bytes as they arrive, including chunked
 * requests, before retaining each chunk or doing any signature verification or provider work. */
async function boundedBody(request: Request): Promise<string | undefined> {
  if (Number(request.headers.get("content-length")) > MAX_WEBHOOK_BYTES) return;
  if (!request.body) return "";
  const reader = request.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  let size = 0;
  let raw = "";
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) return raw + decoder.decode();
      size += chunk.value.byteLength;
      if (size > MAX_WEBHOOK_BYTES) {
        await reader.cancel().catch(() => undefined);
        return;
      }
      raw += decoder.decode(chunk.value, { stream: true });
    }
  } finally { reader.releaseLock(); }
}
const from64 = (value: string) => Uint8Array.from(atob(value.replaceAll("-", "+").replaceAll("_", "/")), c => c.charCodeAt(0));
const decode = (value: string) => new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(from64(value));

async function verified(secret: string, signature: Uint8Array, payload: string) {
  const key = await crypto.subtle.importKey("raw", bytes.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
  return crypto.subtle.verify("HMAC", key, new Uint8Array(signature), bytes.encode(payload));
}

const id = Schema.NonEmptyString;
const ts = id.check(Schema.isPattern(/^\d+\.\d+$/));
const Slack = Schema.fromJsonString(Schema.Union([
  Schema.Struct({ type: Schema.Literal("url_verification"), challenge: id }),
  Schema.Struct({ type: Schema.Literal("event_callback"), team_id: id, api_app_id: id, event_id: id,
    event: Schema.Union([
      Schema.Struct({ type: Schema.Literals(["message", "app_mention"]), channel: id, ts, thread_ts: Schema.optionalKey(ts),
        bot_id: Schema.optionalKey(id), subtype: Schema.optionalKey(id) }),
      Schema.Struct({ type: Schema.Literals(["reaction_added", "reaction_removed"]), item: Schema.Struct({ type: Schema.Literal("message"), channel: id, ts }) }),
    ]) }),
]));
const Github = Schema.fromJsonString(Schema.Struct({
  action: id, repository: Schema.Struct({ id: Schema.Finite, full_name: id }),
  issue: Schema.optionalKey(Schema.Struct({ number: Schema.Finite, pull_request: Schema.Unknown })),
  pull_request: Schema.optionalKey(Schema.Struct({ number: Schema.Finite })),
  comment: Schema.optionalKey(Schema.Struct({ node_id: id, created_at: id })),
  review: Schema.optionalKey(Schema.Struct({ node_id: id, created_at: Schema.optionalKey(id), submitted_at: Schema.NullOr(id) })),
}));
const Confluence = Schema.fromJsonString(Schema.Struct({ comment: Schema.Struct({
  parent: Schema.Struct({ id: Schema.Finite, contentType: Schema.Literal("page") }),
  id: Schema.Finite, creationDate: Schema.Finite, contentType: Schema.Literal("comment"),
}) }));
const Header = Schema.fromJsonString(Schema.Struct({ alg: Schema.Literal("HS256") }));
const Claims = Schema.fromJsonString(Schema.Struct({ iss: id, iat: Schema.Finite, exp: Schema.Finite, qsh: id }));

async function connectJwt(request: Request, route: Provider<"confluence">, now: number) {
  const token = request.headers.get("authorization")?.match(/^JWT ([\w-]+)\.([\w-]+)\.([\w-]+)$/);
  if (!token) return false;
  const [, header, payload, signature] = token;
  Schema.decodeUnknownSync(Header)(decode(header!));
  if (!await verified(route.secret, from64(signature!), header + "." + payload)) return false;
  const claims = Schema.decodeUnknownSync(Claims)(decode(payload!));
  return claims.iss === route.issuer && claims.iat <= now + 30 && claims.iat >= now - 300 && claims.exp > now &&
    claims.exp > claims.iat && claims.qsh === await sha256Hex("POST&" + new URL(request.url).pathname + "&");
}

const denied = () => new Response(null, { status: 403 });
const accepted = () => new Response(null, { status: 204 });

/** Only a verified delivery for the configured installation may wake its owner. A notice never carries instructions. */
export async function webhook(input: {
  request: Request; route: Route; routes?: readonly Route[]; publish: Publish; drive: (r: Provider<"google-doc">, headers: Headers) => Promise<boolean>; now: number;
}): Promise<Response> {
  const { request, route, now, publish } = input;
  const url = new URL(request.url);
  if (request.method !== "POST" || url.search || url.pathname !== "/comments/" + route.id) return denied();
  if (route.platform === "discord") return denied();
  const headers = request.headers;
  const raw = await boundedBody(request);
  if (raw === undefined) return new Response(null, { status: 413 });
  if (route.platform === "google-doc") return await input.drive(route, headers) ? accepted() : denied();
  if (route.platform === "confluence") {
    if (!await connectJwt(request, route, now)) return denied();
    const { comment } = Schema.decodeUnknownSync(Confluence)(raw);
    const target = (input.routes ?? [route]).find(r => r.platform === "confluence" && r.tenant === route.tenant &&
      r.issuer === route.issuer && r.secret === route.secret && r.organization === route.organization && r.resource === String(comment.parent.id));
    if (!target) return denied();
    // Connect's qsh binds the URI, not the JSON. The daemon verifies membership and the post with Confluence.
    await publish(target, { kind: "comment", conversation: target.resource, post: String(comment.id), fallback: false }, "comment/" + comment.id);
    return accepted();
  }
  const slack = route.platform === "slack";
  const timestamp = headers.get("x-slack-request-timestamp") ?? "";
  if (slack && (!/^\d+$/.test(timestamp) || Math.abs(now - Number(timestamp)) > 300)) return denied();
  const signature = headers.get(slack ? "x-slack-signature" : "x-hub-signature-256") ?? "";
  const hex = signature.match(slack ? /^v0=([a-f0-9]{64})$/ : /^sha256=([a-f0-9]{64})$/)?.[1];
  if (!hex || !await verified(route.secret, Uint8Array.from(hex.match(/../g)!, pair => parseInt(pair, 16)),
      slack ? "v0:" + timestamp + ":" + raw : raw)) return denied();
  if (route.platform === "slack") {
    const payload = Schema.decodeUnknownSync(Slack)(raw);
    if (payload.type === "url_verification") return Response.json({ challenge: payload.challenge });
    if (payload.api_app_id !== route.appId) return denied();
    const e = payload.event;
    const channel = "item" in e ? e.item.channel : e.channel;
    const target = (input.routes ?? [route]).find(r => r.platform === "slack" && r.appId === route.appId &&
      r.secret === route.secret && r.tenant === payload.team_id && r.resource === channel);
    if (!target) return denied();
    if ("item" in e) {
      await publish(target, { kind: "reaction", conversation: e.item.ts, post: e.item.ts, fallback: false }, payload.event_id);
    } else if (!e.bot_id && (!e.subtype || ["file_share", "me_message", "thread_broadcast"].includes(e.subtype))) {
      await publish(target, { kind: "comment", conversation: e.thread_ts ?? e.ts, post: e.ts, createdAt: Number(e.ts), fallback: false }, "comment/" + e.ts);
    }
    return accepted();
  }
  if (headers.get("x-github-event") === "ping") return accepted();
  const payload = Schema.decodeUnknownSync(Github)(raw);
  if (String(payload.repository.id) !== route.tenant || payload.repository.full_name.toLowerCase() !== route.resource.toLowerCase()) return denied();
  const event = headers.get("x-github-event");
  const number = event === "issue_comment" && payload.issue?.pull_request ? payload.issue.number
    : event === "pull_request_review_comment" || event === "pull_request_review" ? payload.pull_request?.number : undefined;
  const review = event === "pull_request_review";
  const post = review ? payload.review : payload.comment;
  if (!number || !post || payload.action !== (review ? "submitted" : "created")) return accepted();
  // The delivery header isn't signed. Replaying the same body under a different header must have no effect.
  await publish(route, { kind: "comment", conversation: String(number), post: post.node_id, fallback: false,
    ...creation(post.created_at) }, "comment/" + post.node_id);
  return accepted();
}
