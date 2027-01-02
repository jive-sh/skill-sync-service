import { Option, Schema } from "effect";
import { liveTransport, requestJson, type Transport } from "../http";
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
interface Watch {
  readonly id: string;
  readonly resource: string;
  readonly expires: number;
  readonly tokenHash: string;
}

export class DriveComments {
  private readonly access = new Map<string, { readonly expires: number; readonly token: string }>();
  constructor(
    private readonly storage: DurableObjectStorage,
    private readonly publish: Publish,
    private readonly transport: Transport = liveTransport,
  ) {}

  private async authorization(r: Drive): Promise<string> {
    const key = scope(r);
    const maybeOld = Option.fromUndefinedOr(this.access.get(key));
    if (Option.isSome(maybeOld) && maybeOld.value.expires > Date.now() + 60000) return "Bearer " + maybeOld.value.token;
    const response = await requestJson(
      "https://oauth2.googleapis.com/token",
      {
        method: "POST",
        redirect: "error",
        signal: AbortSignal.timeout(8000),
        headers: {},
        body: new URLSearchParams({ grant_type: "refresh_token", client_id: r.clientId, client_secret: r.clientSecret, refresh_token: r.refreshToken }),
        readErrorBody: false,
      },
      this.transport,
    );
    if (!response.ok) throw new Error("Drive authorization unavailable");
    const access = Schema.decodeUnknownSync(Access)(Option.getOrThrow(response.maybeBody));
    this.access.set(key, { expires: Date.now() + access.expires_in * 1000, token: access.access_token });
    return "Bearer " + access.access_token;
  }

  async renew(r: Drive): Promise<void> {
    const key = "channel:" + scope(r);
    const maybeCurrent = Option.fromUndefinedOr(await this.storage.get<Watch>(key));
    if (Option.isSome(maybeCurrent) && maybeCurrent.value.expires > Date.now() + 3600000) return;
    const token = randomToken();
    const channel = crypto.randomUUID();
    const tokenHash = await sha256Hex(token);
    // Drive can send the initial sync before the watch call returns its resource ID.
    await this.storage.put("registering:" + scope(r), { id: channel, tokenHash });
    const response = await requestJson(
      "https://www.googleapis.com/drive/v3/files/" + encodeURIComponent(r.resource) + "/watch?supportsAllDrives=true",
      {
        method: "POST",
        redirect: "error",
        signal: AbortSignal.timeout(8000),
        headers: { authorization: await this.authorization(r), "content-type": "application/json" },
        body: JSON.stringify({
          id: channel,
          type: "web_hook",
          token,
          address: "https://skill-sync.jive.sh/comments/" + r.id,
          expiration: String(Date.now() + 86400000),
        }),
        readErrorBody: false,
      },
      this.transport,
    );
    if (!response.ok) throw new Error("Drive watch unavailable");
    const info = Schema.decodeUnknownSync(Channel)(Option.getOrThrow(response.maybeBody));
    if (info.id !== channel || !(Number(info.expiration) > Date.now())) throw new Error("Invalid Drive channel");
    await this.storage.put(key, { id: channel, resource: info.resourceId, tokenHash, expires: Number(info.expiration) } satisfies Watch);
    await this.storage.delete("registering:" + scope(r));
  }

  async notify(r: Drive, headers: Headers): Promise<boolean> {
    const maybeState = Option.fromNullOr(headers.get("x-goog-resource-state"));
    const maybeChannelId = Option.fromNullOr(headers.get("x-goog-channel-id"));
    const maybeResourceId = Option.fromNullOr(headers.get("x-goog-resource-id"));
    const channelToken = Option.getOrElse(Option.fromNullOr(headers.get("x-goog-channel-token")), () => "");
    if (Option.contains(maybeState, "sync")) {
      const maybeRegistering = Option.fromUndefinedOr(await this.storage.get<Pick<Watch, "id" | "tokenHash">>("registering:" + scope(r)));
      if (
        Option.isSome(maybeRegistering) &&
        Option.contains(maybeChannelId, maybeRegistering.value.id) &&
        maybeRegistering.value.tokenHash === (await sha256Hex(channelToken))
      ) {
        return true;
      }
    }
    const maybeCurrent = Option.fromUndefinedOr(await this.storage.get<Watch>("channel:" + scope(r)));
    if (
      Option.isNone(maybeCurrent) ||
      maybeCurrent.value.expires <= Date.now() ||
      !Option.contains(maybeChannelId, maybeCurrent.value.id) ||
      !Option.contains(maybeResourceId, maybeCurrent.value.resource) ||
      maybeCurrent.value.tokenHash !== (await sha256Hex(channelToken))
    ) {
      return false;
    }
    const current = maybeCurrent.value;
    if (Option.contains(maybeState, "sync")) return true;
    const maybeNumber = Option.fromNullOr(headers.get("x-goog-message-number"));
    if (
      Option.isNone(maybeNumber) ||
      !/^\d+$/.test(maybeNumber.value) ||
      !Option.exists(maybeState, (state) => ["update", "change", "add", "untrash"].includes(state))
    ) {
      return false;
    }
    const number = maybeNumber.value;
    const key = "notification:" + scope(r) + ":" + current.id;
    const lastSeen = Option.getOrElse(Option.fromUndefinedOr(await this.storage.get<string>(key)), () => "0");
    if (BigInt(number) <= BigInt(lastSeen)) return true;
    await this.changes(r, false);
    await this.storage.put(key, number);
    return true;
  }

  /** Overlap the saved watermark. Only advance after every page and its deliveries are durable. */
  async changes(r: Drive, fallback: boolean): Promise<void> {
    const key = "drive:" + scope(r);
    const maybeStart = Option.fromUndefinedOr(await this.storage.get<number>(key));
    const since = Option.getOrElse(maybeStart, () => Date.now() - 30000) - 1000;
    const query = new URLSearchParams({
      startModifiedTime: new Date(since).toISOString(),
      pageSize: "100",
      fields: "nextPageToken,comments(id,createdTime,modifiedTime,deleted,replies(id,createdTime,modifiedTime,deleted))",
    });
    let through = since;
    const authorization = await this.authorization(r);
    let hasMore = true;
    while (hasMore) {
      const response = await requestJson(
        "https://www.googleapis.com/drive/v3/files/" + encodeURIComponent(r.resource) + "/comments?" + query,
        {
          method: "GET",
          headers: { authorization },
          redirect: "error",
          signal: AbortSignal.timeout(8000),
        },
        this.transport,
      );
      if (!response.ok) throw new Error("Drive comments unavailable");
      const page = Schema.decodeUnknownSync(Comments)(Option.getOrThrow(response.maybeBody));
      for (const comment of page.comments) {
        if (Option.contains(Option.fromUndefinedOr(comment.deleted), true)) continue;
        // A new reply also changes its parent's modifiedTime. Deliver the actual new post before an
        // older head can wake the same thread and make the reply appear to be a fallback discovery.
        const replies = Option.getOrElse(Option.fromUndefinedOr(comment.replies), () => []);
        const posts = [comment, ...replies].sort((a, b) => Number(Date.parse(b.createdTime) >= since) - Number(Date.parse(a.createdTime) >= since));
        for (const post of posts) {
          const modified = Date.parse(post.modifiedTime);
          if (Option.contains(Option.fromUndefinedOr(post.deleted), true) || !(modified >= since)) continue;
          await this.publish(
            r,
            { kind: "comment", conversation: comment.id, post: post.id, ...creation(Option.some(post.createdTime)), fallback },
            JSON.stringify([comment.id, post.id, post.modifiedTime]),
          );
          through = Math.max(through, modified);
        }
      }
      const maybeNextPageToken = Option.fromUndefinedOr(page.nextPageToken);
      if (Option.isNone(maybeNextPageToken)) {
        hasMore = false;
      } else {
        query.set("pageToken", maybeNextPageToken.value);
      }
    }
    if (through > Option.getOrElse(maybeStart, () => 0)) await this.storage.put(key, through);
  }
}
