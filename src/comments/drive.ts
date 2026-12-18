import { Schema } from "effect";
import { randomToken } from "../session";
import { sha256Hex } from "../util";
import { creation, scope, type Provider, type Publish } from "./events";

const id = Schema.NonEmptyString;
const Post = Schema.Struct({ id, createdTime: id, modifiedTime: id, deleted: Schema.optionalKey(Schema.Boolean) });
const Comments = Schema.Struct({
  comments: Schema.Array(Schema.Struct({ ...Post.fields, replies: Schema.optionalKey(Schema.Array(Post)) })),
  nextPageToken: Schema.optionalKey(id),
});
const Channel = Schema.Struct({ id, resourceId: id, expiration: id });
const Access = Schema.Struct({ access_token: id, expires_in: Schema.Finite });
type Drive = Provider<"google-doc">;
interface Watch { id: string; resource: string; expires: number; tokenHash: string }

export class DriveComments {
  private readonly access = new Map<string, { expires: number; token: string }>();
  constructor(private readonly storage: DurableObjectStorage, private readonly publish: Publish, private readonly request: typeof fetch = fetch) {}

  private async authorization(r: Drive) {
    const key = scope(r);
    const old = this.access.get(key);
    if (old && old.expires > Date.now() + 60000) return "Bearer " + old.token;
    const response = await this.request("https://oauth2.googleapis.com/token", {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(8000),
      body: new URLSearchParams({ grant_type: "refresh_token", client_id: r.clientId, client_secret: r.clientSecret, refresh_token: r.refreshToken }),
    });
    if (!response.ok) throw new Error("Drive authorization unavailable");
    const access = Schema.decodeUnknownSync(Access)(await response.json());
    this.access.set(key, { expires: Date.now() + access.expires_in * 1000, token: access.access_token });
    return "Bearer " + access.access_token;
  }

  async renew(r: Drive) {
    const key = "channel:" + scope(r);
    const current = await this.storage.get<Watch>(key);
    if (current && current.expires > Date.now() + 3600000) return;
    const token = randomToken();
    const channel = crypto.randomUUID();
    const tokenHash = await sha256Hex(token);
    // Drive can send the initial sync before the watch call returns its resource ID.
    await this.storage.put("registering:" + scope(r), { id: channel, tokenHash });
    const response = await this.request("https://www.googleapis.com/drive/v3/files/" + encodeURIComponent(r.resource) + "/watch?supportsAllDrives=true", {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(8000),
      headers: { authorization: await this.authorization(r), "content-type": "application/json" },
      body: JSON.stringify({ id: channel, type: "web_hook", token, address: "https://skill-sync.jive.sh/comments/" + r.id, expiration: String(Date.now() + 86400000) }),
    });
    if (!response.ok) throw new Error("Drive watch unavailable");
    const info = Schema.decodeUnknownSync(Channel)(await response.json());
    if (info.id !== channel || !(Number(info.expiration) > Date.now())) throw new Error("Invalid Drive channel");
    await this.storage.put(key, { id: channel, resource: info.resourceId, tokenHash, expires: Number(info.expiration) } satisfies Watch);
    await this.storage.delete("registering:" + scope(r));
  }

  async notify(r: Drive, headers: Headers) {
    if (headers.get("x-goog-resource-state") === "sync") {
      const registering = await this.storage.get<Pick<Watch, "id" | "tokenHash">>("registering:" + scope(r));
      if (registering && registering.id === headers.get("x-goog-channel-id") &&
          registering.tokenHash === await sha256Hex(headers.get("x-goog-channel-token") ?? "")) return true;
    }
    const current = await this.storage.get<Watch>("channel:" + scope(r));
    if (!current || current.expires <= Date.now() || current.id !== headers.get("x-goog-channel-id") ||
        current.resource !== headers.get("x-goog-resource-id") || current.tokenHash !== await sha256Hex(headers.get("x-goog-channel-token") ?? "")) return false;
    const state = headers.get("x-goog-resource-state");
    if (state === "sync") return true;
    const number = headers.get("x-goog-message-number");
    if (!number || !/^\d+$/.test(number) || !["update", "change", "add", "untrash"].includes(state ?? "")) return false;
    const key = "notification:" + scope(r) + ":" + current.id;
    if (BigInt(number) <= BigInt((await this.storage.get<string>(key)) ?? "0")) return true;
    await this.changes(r, false);
    await this.storage.put(key, number);
    return true;
  }

  /** Overlap the saved watermark. Only advance after every page and its deliveries are durable. */
  async changes(r: Drive, fallback: boolean) {
    const key = "drive:" + scope(r);
    const start = await this.storage.get<number>(key);
    const since = (start ?? Date.now() - 30000) - 1000;
    const query = new URLSearchParams({
      startModifiedTime: new Date(since).toISOString(), pageSize: "100",
      fields: "nextPageToken,comments(id,createdTime,modifiedTime,deleted,replies(id,createdTime,modifiedTime,deleted))",
    });
    let through = since;
    const authorization = await this.authorization(r);
    do {
      const response = await this.request("https://www.googleapis.com/drive/v3/files/" + encodeURIComponent(r.resource) + "/comments?" + query,
        { headers: { authorization }, redirect: "error", signal: AbortSignal.timeout(8000) });
      if (!response.ok) throw new Error("Drive comments unavailable");
      const page = Schema.decodeUnknownSync(Comments)(await response.json());
      for (const comment of page.comments) {
        if (comment.deleted) continue;
        // A new reply also changes its parent's modifiedTime. Deliver the actual new post before an
        // older head can wake the same thread and make the reply appear to be a fallback discovery.
        const posts = [comment, ...comment.replies ?? []].sort((a, b) =>
          Number(Date.parse(b.createdTime) >= since) - Number(Date.parse(a.createdTime) >= since));
        for (const post of posts) {
          const modified = Date.parse(post.modifiedTime);
          if (post.deleted || !(modified >= since)) continue;
          await this.publish(r, { kind: "comment", conversation: comment.id, post: post.id, ...creation(post.createdTime), fallback },
            JSON.stringify([comment.id, post.id, post.modifiedTime]));
          through = Math.max(through, modified);
        }
      }
      if (!page.nextPageToken) break;
      query.set("pageToken", page.nextPageToken);
    } while (true);
    if (through > (start ?? 0)) await this.storage.put(key, through);
  }
}
