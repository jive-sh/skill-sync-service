import { Option, Schema } from "effect";

const id = Schema.NonEmptyString;
const binding = {
  id: id.check(Schema.isPattern(/^[a-zA-Z0-9_-]+$/)),
  organization: id,
  deviceHash: id.check(Schema.isPattern(/^[a-f0-9]{64}$/)),
  tenant: id,
  resource: id,
};
const route = Schema.Union([
  Schema.Struct({ ...binding, platform: Schema.Literal("discord"), botToken: id, botId: id }),
  Schema.Struct({ ...binding, platform: Schema.Literal("slack"), secret: id, appId: id, botToken: id }),
  Schema.Struct({ ...binding, platform: Schema.Literal("github"), secret: id, token: id }),
  Schema.Struct({ ...binding, platform: Schema.Literal("confluence"), secret: id, issuer: id, authorization: id }),
  Schema.Struct({ ...binding, platform: Schema.Literal("google-doc"), clientId: id, clientSecret: id, refreshToken: id }),
]);
export type Route = typeof route.Type;
export type Provider<P extends Route["platform"]> = Extract<Route, { platform: P }>;

export function routes(maybeConfig: Option.Option<string> = Option.none()): readonly Route[] {
  if (Option.isNone(maybeConfig)) return [];
  const maybeDecoded = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Array(route)))(maybeConfig.value);
  if (Option.isNone(maybeDecoded)) return [];
  const entries = maybeDecoded.value;
  if (new Set(entries.map((r) => r.id)).size !== entries.length) return [];
  // A repository rename or an alternate tenant label must never create a second recipient.
  const resource = (r: Route) =>
    JSON.stringify([
      r.platform,
      r.platform === "github" ? r.tenant : r.platform === "google-doc" || r.platform === "discord" ? r.resource : [r.tenant, r.resource],
    ]);
  return entries.filter((r) => {
    if (r.platform === "confluence" && !/^https:\/\/[a-z0-9-]+\.(?:atlassian\.net|jira\.com)$/.test(r.tenant)) return false;
    if (r.platform === "github" && !/^[\w.-]+\/[\w.-]+$/.test(r.resource)) return false;
    // A resource can have only one recipient. A shared app secret never establishes workspace ownership.
    return entries.filter((other) => resource(other) === resource(r)).length === 1;
  });
}

export const scope = (r: Route) =>
  JSON.stringify([
    r.organization,
    r.id,
    r.platform,
    r.tenant,
    r.resource,
    r.deviceHash,
    r.platform === "discord" ? r.botId : r.platform === "slack" ? r.appId : r.platform === "confluence" ? r.issuer : "",
  ]);

interface BaseNotice {
  readonly kind: "comment" | "reaction";
  readonly conversation: string;
  readonly post: string;
  readonly fallback: boolean;
}

export type Notice = BaseNotice | (BaseNotice & { readonly createdAt: number });

export type Publish = (route: Route, notice: Notice, identity: string) => Promise<void>;

export const creation = (maybeTime: Option.Option<string> = Option.none()): Record<string, never> | { readonly createdAt: number } => {
  if (Option.isNone(maybeTime)) return {};
  const time = maybeTime.value;
  const ms = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(time) ? Date.parse(time) : Number.NaN;
  return Number.isFinite(ms) ? { createdAt: ms / 1000 } : {};
};
