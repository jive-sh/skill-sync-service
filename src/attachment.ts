import { Schema } from "effect";

export const DiscordBotSchema = Schema.Union([
  Schema.Struct({ state: Schema.Literal("none") }),
  Schema.Struct({ state: Schema.Literal("invalid"), reason: Schema.String }),
  Schema.Struct({ state: Schema.Literal("valid"), name: Schema.String, applicationId: Schema.String }),
]);

export const SlackBotSchema = Schema.Union([
  Schema.Struct({ state: Schema.Literal("none") }),
  Schema.Struct({ state: Schema.Literal("invalid"), reason: Schema.String }),
  Schema.Struct({ state: Schema.Literal("valid"), name: Schema.String, teamId: Schema.String }),
]);

export const DaemonAttachmentSchema = Schema.Struct({
  kind: Schema.Literal("daemon"),
  machineKey: Schema.String,
  deviceHash: Schema.String,
  connection: Schema.String,
  version: Schema.OptionFromOptionalKey(Schema.String),
  discordBot: Schema.OptionFromOptionalKey(DiscordBotSchema),
  slackBot: Schema.OptionFromOptionalKey(SlackBotSchema),
});

export const DashboardAttachmentSchema = Schema.Struct({
  kind: Schema.Literal("dashboard"),
  sessionHash: Schema.String,
});

export const AttachmentSchema = Schema.Union([DaemonAttachmentSchema, DashboardAttachmentSchema]);

/**
 * `version` is what the daemon said it runs when it connected; absent from daemons before 0.4.6. `discordBot` is the Discord
 * bot it last reported, kept on its connection alone, so nothing of it outlives the connection; absent before 0.25.0.
 */
export type DaemonAttachment = typeof DaemonAttachmentSchema.Type;
export type Attachment = typeof AttachmentSchema.Type;

export const decodeAttachment = Schema.decodeUnknownOption(AttachmentSchema);
export const encodeAttachment = Schema.encodeSync(AttachmentSchema);
