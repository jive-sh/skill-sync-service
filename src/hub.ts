import { DurableObject } from "cloudflare:workers";
import {
  DAEMON_VERSION_HEADER,
  isDiscordBotToken,
  skillOf,
  type AccountUsage,
  type AddSkillResponse,
  type DashboardMessage,
  type DiscordBot,
  type DiscordBotTokenNotDelivered,
  type FileHash,
  type HubToDaemon,
  type ListSkillsResponse,
  type MachineAccountReading,
  type MachineRefinement,
  type MachineRenameRefused,
  type MachineView,
  type Refinement,
  type SkillView,
  type SlackTokensNotDelivered,
  type Snapshot,
  type SyncedSkill,
} from "@jive-sh/skill-sync";
import { Option, Predicate, Schema } from "effect";
import { Function, Query, Table } from "effect-qb";
import { Query as SqliteQuery } from "effect-qb/sqlite";
import { decodeAttachment, DiscordBotSchema, encodeAttachment, type Attachment, type DaemonAttachment } from "./attachment";
import { CommentDelivery } from "./comments/delivery";
import {
  accountReadings,
  batch,
  deviceTokens,
  files,
  firstRow,
  folders,
  machineRefinements,
  machines,
  rows,
  sessionFirstReports,
  skills,
  sqlOf,
  syncedSkills,
} from "./database";
import type { Env } from "./env";
import { renameMachine } from "./machines";
import { WorkflowHub } from "./mcp";
import { FigmaSignIn } from "./oauth/figma";
import { prefsFor } from "./prefs";
import { readCookie } from "./session";
import { forwardSlackTokens, slackBotFrom, slackTarget } from "./slack";
import { accountsFrom, groupAccounts, sessionKey } from "./usage";
import { sha256Hex } from "./util";

/**
 * The one place every live connection meets: each machine's daemon and each open dashboard.
 *
 * A daemon being connected *is* the machine being online — there is no heartbeat row to write and go
 * stale. Connections use the hibernation API, so an idle hub costs nothing while sockets stay open:
 * Cloudflare holds them and wakes this object only for a real message. Keepalive pings are answered by
 * the runtime without waking it at all.
 *
 * The worker authenticates every connection before handing it here and passes who it is in headers;
 * nothing in this object trusts the client to say which machine it is.
 */

export type { Attachment };

/** Where npm says which version is `latest`: the same dist-tag every daemon's auto-upgrade installs. */
const DIST_TAGS_URL = "https://registry.npmjs.org/-/package/@jive-sh/skill-sync/dist-tags";
/** Snapshots go out on every change; npm is asked at most once a minute, and a release takes minutes to land. */
const PUBLISHED_TTL_MS = 60_000;
/** After a failed lookup, sooner than that, but not on every snapshot: each one would wait out the timeout. */
const PUBLISHED_RETRY_MS = 10_000;
/** Longer than any tool's 30-day period, so a session still counted keeps its first reporter. */
const SESSION_FIRST_REPORT_KEPT_MS = 45 * 24 * 60 * 60 * 1000;
/** Rows of `session_first_reports` to one insert: 4 bound parameters a row, under D1's 100 a statement. */
const FIRST_REPORTS_PER_STATEMENT = 24;

/**
 * The tables a dashboard snapshot is built from, each with the query that reads it. Every write to one of
 * them names it (`invalidate` here, `POST /refresh` from the worker), and only those are read again: the
 * rest come from what the hub read last, so a status line changing does not re-read every file.
 */
const SNAPSHOT_QUERIES = {
  device_tokens: Query.select({ machine_key: deviceTokens.machine_key, last_seen: Function.max(deviceTokens.last_seen) }).pipe(
    Query.from(deviceTokens),
    Query.groupBy(deviceTokens.machine_key),
  ),
  folders: Query.select({
    machine_key: folders.machine_key,
    path: folders.path,
    enabled: folders.enabled,
    state: folders.state,
    detail: folders.detail,
    last_activity_at: folders.last_activity_at,
    last_activity: folders.last_activity,
  }).pipe(Query.from(folders), Query.orderBy(folders.machine_key), Query.orderBy(folders.path)),
  skills: Query.select({ machine_key: skills.machine_key, folder: skills.folder, skill: skills.skill, files: skills.files }).pipe(
    Query.from(skills),
    Query.orderBy(skills.skill),
  ),
  files: Query.select({ path: files.path, hash: files.hash, updated_by_key: files.updated_by_key, edited_at: files.edited_at }).pipe(
    Query.from(files),
    Query.where(Query.isNotNull(files.hash)),
    Query.orderBy(files.path),
  ),
  // A machine with no ID (`needs_id`) has a placeholder in `id` that nothing shows.
  machines: Query.select({ key: machines.key, id: machines.id, needs_id: machines.needs_id }).pipe(Query.from(machines)),
  // Deleted skills stay in the table so daemons delete their copies, but are no longer on the list.
  synced_skills: Query.select({ skill: syncedSkills.skill }).pipe(
    Query.from(syncedSkills),
    Query.where(Query.isNull(syncedSkills.deleted_at)),
    Query.orderBy(syncedSkills.skill),
  ),
  account_readings: Query.select({
    machine_key: accountReadings.machine_key,
    usage: accountReadings.usage,
    reported_at: accountReadings.reported_at,
  }).pipe(Query.from(accountReadings)),
  session_first_reports: Query.select({
    tool: sessionFirstReports.tool,
    session_id: sessionFirstReports.session_id,
    machine_key: sessionFirstReports.machine_key,
  }).pipe(Query.from(sessionFirstReports)),
};

export type SnapshotTable = keyof typeof SNAPSHOT_QUERIES;
const SNAPSHOT_TABLES: ReadonlyArray<SnapshotTable> = [
  "device_tokens",
  "folders",
  "skills",
  "files",
  "machines",
  "synced_skills",
  "account_readings",
  "session_first_reports",
];

const DeviceTokenRowSchema = Schema.Struct({ machine_key: Schema.String, last_seen: Schema.NullOr(Schema.Number) });
const FolderStateSchema = Schema.Literals(["idle", "attention"]);
const FolderRowSchema = Schema.Struct({
  machine_key: Schema.String,
  path: Schema.String,
  enabled: Schema.Number,
  state: FolderStateSchema,
  detail: Schema.OptionFromNullOr(Schema.String),
  last_activity_at: Schema.OptionFromNullOr(Schema.Number),
  last_activity: Schema.OptionFromNullOr(Schema.String),
});
const SkillRowSchema = Schema.Struct({
  machine_key: Schema.String,
  folder: Schema.String,
  skill: Schema.String,
  files: Schema.String,
});
const FileRowSchema = Schema.Struct({
  path: Schema.String,
  hash: Schema.String,
  updated_by_key: Schema.String,
  edited_at: Schema.Number,
});
const MachineRowSchema = Schema.Struct({
  key: Schema.String,
  id: Schema.String,
  needs_id: Schema.Number,
});
const SyncedSkillRowSchema = Schema.Struct({ skill: Schema.String });
const AccountReadingRowSchema = Schema.Struct({
  machine_key: Schema.String,
  usage: Schema.String,
  reported_at: Schema.Number,
});
const SessionFirstReportRowSchema = Schema.Struct({
  tool: Schema.Literals(["claude", "codex", "grok"]),
  session_id: Schema.String,
  machine_key: Schema.String,
});

type SkillRow = typeof SkillRowSchema.Type;

const SNAPSHOT_ROW_DECODERS = {
  device_tokens: Schema.decodeUnknownOption(Schema.Array(DeviceTokenRowSchema)),
  folders: Schema.decodeUnknownOption(Schema.Array(FolderRowSchema)),
  skills: Schema.decodeUnknownOption(Schema.Array(SkillRowSchema)),
  files: Schema.decodeUnknownOption(Schema.Array(FileRowSchema)),
  machines: Schema.decodeUnknownOption(Schema.Array(MachineRowSchema)),
  synced_skills: Schema.decodeUnknownOption(Schema.Array(SyncedSkillRowSchema)),
  account_readings: Schema.decodeUnknownOption(Schema.Array(AccountReadingRowSchema)),
  session_first_reports: Schema.decodeUnknownOption(Schema.Array(SessionFirstReportRowSchema)),
};

/** The rows of one snapshot table, read from D1. */
const readSnapshotTable = async (env: Env, table: SnapshotTable): Promise<ReadonlyArray<unknown>> => {
  switch (table) {
    case "device_tokens":
      return await rows(env.DB, SNAPSHOT_QUERIES.device_tokens);
    case "folders":
      return await rows(env.DB, SNAPSHOT_QUERIES.folders);
    case "skills":
      return await rows(env.DB, SNAPSHOT_QUERIES.skills);
    case "files":
      return await rows(env.DB, SNAPSHOT_QUERIES.files);
    case "machines":
      return await rows(env.DB, SNAPSHOT_QUERIES.machines);
    case "synced_skills":
      return await rows(env.DB, SNAPSHOT_QUERIES.synced_skills);
    case "account_readings":
      return await rows(env.DB, SNAPSHOT_QUERIES.account_readings);
    case "session_first_reports":
      return await rows(env.DB, SNAPSHOT_QUERIES.session_first_reports);
  }
};

const SNAPSHOT_SQL: Record<SnapshotTable, string> = {
  device_tokens: sqlOf(SNAPSHOT_QUERIES.device_tokens),
  folders: sqlOf(SNAPSHOT_QUERIES.folders),
  skills: sqlOf(SNAPSHOT_QUERIES.skills),
  files: sqlOf(SNAPSHOT_QUERIES.files),
  machines: sqlOf(SNAPSHOT_QUERIES.machines),
  synced_skills: sqlOf(SNAPSHOT_QUERIES.synced_skills),
  account_readings: sqlOf(SNAPSHOT_QUERIES.account_readings),
  session_first_reports: sqlOf(SNAPSHOT_QUERIES.session_first_reports),
};

/** Keyed by the query too, so a deploy that changes what a table's query returns never reads rows stored in the old shape. */
const storageKey = (table: SnapshotTable): string => `snapshot:${table}:${SNAPSHOT_SQL[table]}`;

const ClearDeletedAtSchema = Schema.Struct({ deleted_at: Schema.OptionFromNullOr(Schema.Number) });
const encodeClearDeletedAt = Schema.encodeSync(ClearDeletedAtSchema);

const NullableDetailSchema = Schema.Struct({ detail: Schema.OptionFromNullOr(Schema.String) });
const encodeDetail = Schema.encodeSync(NullableDetailSchema);

const ListSkillEntrySchema = Schema.Struct({
  name: Schema.String,
  files: Schema.Number,
  words: Schema.OptionFromNullOr(Schema.Number),
  editedAt: Schema.OptionFromNullOr(Schema.Number),
  editedBy: Schema.OptionFromNullOr(Schema.String),
});
const encodeListSkillEntry = Schema.encodeSync(ListSkillEntrySchema);

const SnapshotMetaSchema = Schema.Struct({
  publishedVersion: Schema.OptionFromNullOr(Schema.String),
});
const encodeSnapshotMeta = Schema.encodeSync(SnapshotMetaSchema);

const MachineViewOptionFields = Schema.Struct({
  id: Schema.OptionFromNullOr(Schema.String),
  daemonVersion: Schema.OptionFromNullOr(Schema.String),
  discordBot: Schema.OptionFromNullOr(DiscordBotSchema),
  lastSeen: Schema.OptionFromNullOr(Schema.Number),
});
const encodeMachineViewOptionFields = Schema.encodeSync(MachineViewOptionFields);

const FolderViewNullableSchema = Schema.Struct({
  detail: Schema.OptionFromNullOr(Schema.String),
  lastActivityAt: Schema.OptionFromNullOr(Schema.Number),
  lastActivity: Schema.OptionFromNullOr(Schema.String),
});
const encodeFolderViewNullable = Schema.encodeSync(FolderViewNullableSchema);

const MachineIdsFieldSchema = Schema.Struct({
  machineIds: Schema.Record(Schema.String, Schema.OptionFromNullOr(Schema.String)),
});
const encodeMachineIdsField = Schema.encodeSync(MachineIdsFieldSchema);

const SetLimitHubMessageSchema = Schema.Struct({
  type: Schema.Literal("setLimit"),
  workflow: Schema.String,
  limit: Schema.Literals(["runs", "agents"]),
  value: Schema.OptionFromNullOr(Schema.Number),
});
const encodeSetLimitHubMessage = Schema.encodeSync(SetLimitHubMessageSchema);

const tableRowsOf = (tableMap: ReadonlyMap<SnapshotTable, ReadonlyArray<unknown>>, table: SnapshotTable): ReadonlyArray<unknown> =>
  Option.getOrElse(Option.fromUndefinedOr(tableMap.get(table)), () => []);

const RefreshBodySchema = Schema.Struct({ tables: Schema.Array(Schema.String) });
const AddSkillBodySchema = Schema.Struct({ skill: Schema.String });
const FileHashEntrySchema = Schema.Union([Schema.String, Schema.Struct({ path: Schema.String, hash: Schema.String })]);
const FolderStatusMessageSchema = Schema.Struct({
  type: Schema.Literal("status"),
  folder: Schema.String,
  state: FolderStateSchema,
  detail: Schema.OptionFromOptionalKey(Schema.OptionFromNullOr(Schema.String)),
  activity: Schema.OptionFromOptionalKey(Schema.OptionFromNullOr(Schema.String)),
});
const SetFolderMessageSchema = Schema.Struct({
  type: Schema.Literal("setFolder"),
  machineKey: Schema.String,
  path: Schema.String,
  enabled: Schema.Boolean,
});
const SetSkillMessageSchema = Schema.Struct({
  type: Schema.Literal("setSkill"),
  skill: Schema.String,
  synced: Schema.Boolean,
});
const SetLimitMessageSchema = Schema.Struct({
  type: Schema.Literal("setLimit"),
  machineKey: Schema.String,
  workflow: Schema.String,
  limit: Schema.Literals(["runs", "agents"]),
  value: Schema.OptionFromNullOr(Schema.Number),
});
const SetSlackTokensMessageSchema = Schema.Struct({
  type: Schema.Literal("setSlackTokens"),
  machineKey: Schema.NonEmptyString,
  slackConnection: Schema.OptionFromOptionalKey(Schema.String),
  botToken: Schema.Unknown,
  userToken: Schema.Unknown,
});
const SetDiscordBotTokenMessageSchema = Schema.Struct({
  type: Schema.Literal("setDiscordBotToken"),
  machineKey: Schema.String,
  token: Schema.OptionFromOptionalKey(Schema.Unknown),
});
const RenameMachineMessageSchema = Schema.Struct({
  type: Schema.Literal("renameMachine"),
  machineKey: Schema.String,
  id: Schema.OptionFromOptionalKey(Schema.Unknown),
});

const RunningRefinementDataSchema = Schema.Struct({
  view: Schema.Record(Schema.String, Schema.Unknown),
  runsNow: Schema.Array(Schema.Unknown),
  figures: Schema.Record(Schema.String, Schema.Record(Schema.String, Schema.Unknown)),
  cpu: Schema.Record(Schema.String, Schema.Unknown),
});

function isRunningRefinementData(value: unknown): value is Extract<Refinement, { state: "running" }>["data"] {
  return Option.isSome(Schema.decodeUnknownOption(RunningRefinementDataSchema)(value));
}

export class Hub extends DurableObject<Env> {
  /** The last answer from npm and when to ask again; kept in memory only, so a hub that wakes asks again. */
  private published: { readonly maybeVersion: Option.Option<string>; readonly nextCheckAt: number } = { maybeVersion: Option.none(), nextCheckAt: 0 };
  /**
   * Each snapshot table's rows as last read, until a write to it drops them. Also kept in this object's storage
   * (`storageKey`), because hibernation clears memory and every daemon message wakes the hub: with a dashboard open, a
   * memory-only cache re-read every table from D1 on nearly every message, 5.6 million rows on 2026-12-08, over D1's
   * free daily limit. `generations` counts the drops, so a read that was under way when its table changed is used
   * once but not kept.
   */
  private readonly cached = new Map<SnapshotTable, ReadonlyArray<unknown>>();
  private readonly generations = new Map<SnapshotTable, number>();
  /** Words in each SKILL.md content `list` has counted, by its hash: content never changes under a hash, so a count never goes stale. */
  private readonly wordCounts = new Map<string, number>();

  private readonly workflows: WorkflowHub;
  private readonly comments: CommentDelivery;
  private readonly figma: FigmaSignIn;

  override async alarm(): Promise<void> {
    await this.comments.alarm();
  }

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.workflows = new WorkflowHub(ctx, env);
    this.comments = new CommentDelivery(ctx, env);
    this.figma = new FigmaSignIn(ctx, env);
    this.ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
  }

  override async fetch(request: Request): Promise<Response> {
    const path = new URL(request.url).pathname;
    if (path === "/mcp" || path === "/dashboard/mcp" || path === "/dashboard/workflows") {
      try {
        return await (path === "/mcp" ? this.workflows.mcp(request) : this.workflows.dashboard(request));
      } catch {
        return Response.json({ error: "Workflow service unavailable" }, { status: 503 });
      }
    }
    if (path.startsWith("/comments/")) return this.comments.receive(request);
    if (path.startsWith("/figma/")) return await this.figma.fetch(request);
    if (path === "/changed") {
      this.toDaemons(Option.none(), { type: "changed" });
      return new Response("", { status: 204 });
    }
    if (path === "/refresh") {
      const maybeBody = Schema.decodeUnknownOption(RefreshBodySchema)(await request.json().catch(() => ({})));
      const tables = Option.match(maybeBody, {
        onNone: () => SNAPSHOT_TABLES,
        onSome: (body) => SNAPSHOT_TABLES.filter((table) => body.tables.includes(table)),
      });
      await this.invalidate(tables);
      await this.broadcast(Option.none());
      return new Response("", { status: 204 });
    }
    if (path === "/add-skill") {
      const body = Schema.decodeUnknownSync(AddSkillBodySchema)(await request.json());
      const response: AddSkillResponse = { added: await this.setSkill(body.skill, true) };
      return Response.json(response);
    }
    if (path === "/list-skills") return Response.json(await this.listSkills());
    if (path === "/connect") return await this.accept(request);
    return new Response("not found", { status: 404 });
  }

  /** The synced list with each skill's live file count, SKILL.md word count and latest edit, for `skill-sync list`, from the snapshot's tables. */
  private async listSkills(): Promise<ListSkillsResponse> {
    const tableMap = await this.tableRows(["synced_skills", "files", "machines"]);
    const list = Option.getOrElse(SNAPSHOT_ROW_DECODERS.synced_skills(tableRowsOf(tableMap, "synced_skills")), () => []);
    const fileRows = Option.getOrElse(SNAPSHOT_ROW_DECODERS.files(tableRowsOf(tableMap, "files")), () => []);
    const machineRows = Option.getOrElse(SNAPSHOT_ROW_DECODERS.machines(tableRowsOf(tableMap, "machines")), () => []);
    const ids = machineIds(machineRows);
    const bySkill = new Map<string, Array<{ readonly path: string; readonly hash: string; readonly edited_at: number; readonly updated_by_key: string }>>();
    for (const row of fileRows) {
      const name = skillOf(row.path);
      bySkill.set(name, [...Option.getOrElse(Option.fromUndefinedOr(bySkill.get(name)), () => []), row]);
    }
    return {
      skills: await Promise.all(
        list.map(async ({ skill }) => {
          const skillFiles = Option.getOrElse(Option.fromUndefinedOr(bySkill.get(skill)), () => []);
          const maybeLatest = skillFiles.reduce<Option.Option<(typeof skillFiles)[number]>>(
            (maybeAcc, row) =>
              Option.match(maybeAcc, {
                onNone: () => Option.some(row),
                onSome: (acc) => (row.edited_at > acc.edited_at ? Option.some(row) : maybeAcc),
              }),
            Option.none(),
          );
          const maybeSkillFile = Option.fromUndefinedOr(skillFiles.find((row) => row.path === `${skill}/SKILL.md`));
          const maybeWords = Option.isSome(maybeSkillFile) ? await this.wordsIn(maybeSkillFile.value.hash) : Option.none();
          const maybeEditedBy = Option.flatMap(maybeLatest, (latest) => Option.flatten(Option.fromUndefinedOr(ids.get(latest.updated_by_key))));
          return encodeListSkillEntry({
            name: skill,
            files: skillFiles.length,
            words: maybeWords,
            editedAt: Option.map(maybeLatest, (latest) => latest.edited_at),
            editedBy: maybeEditedBy,
          });
        }),
      ),
    };
  }

  /** Whitespace-separated words in the content held under `hash`, read from R2 the first time and remembered after; none if R2 has no such content. */
  private async wordsIn(hash: string): Promise<Option.Option<number>> {
    const maybeKnown = Option.fromUndefinedOr(this.wordCounts.get(hash));
    if (Option.isSome(maybeKnown)) return maybeKnown;
    const maybeObject = Option.fromNullOr(await this.env.CONTENT.get(hash));
    if (Option.isNone(maybeObject)) return Option.none();
    const words = (await maybeObject.value.text()).split(/\s+/).filter((word) => word !== "").length;
    this.wordCounts.set(hash, words);
    return Option.some(words);
  }

  private async accept(request: Request): Promise<Response> {
    const maybeKind = Option.fromNullOr(request.headers.get("x-hub-kind"));
    const maybeMachineKey = Option.filter(Option.fromNullOr(request.headers.get("x-hub-machine-key")), (value) => value.length > 0);
    // Reported by the daemon itself and only ever displayed, so it is shortened rather than checked.
    const maybeVersion = Option.filter(
      Option.map(Option.fromNullOr(request.headers.get(DAEMON_VERSION_HEADER)), (value) => value.slice(0, 64)),
      (value) => value.length > 0,
    );
    // A socket can outlive its sign-in. Keep only the lookup hash for the check at Slack delivery. A daemon's is its
    // device token's, which the worker found from the session token it authorized (`toHub`), so routes bound to a
    // sign-in survive the daemon's next session.
    const maybeCookie = Option.contains(maybeKind, "dashboard") ? readCookie(request) : Option.none();
    const maybeDeviceHash = Option.filter(Option.fromNullOr(request.headers.get("x-hub-device-hash")), (value) => value.length > 0);
    const maybeAttachment: Option.Option<Attachment> =
      Option.contains(maybeKind, "dashboard") && Option.isSome(maybeCookie)
        ? Option.some({ kind: "dashboard", sessionHash: await sha256Hex(maybeCookie.value) })
        : Option.contains(maybeKind, "daemon") && Option.isSome(maybeMachineKey) && Option.isSome(maybeDeviceHash)
          ? Option.some({
              kind: "daemon",
              machineKey: maybeMachineKey.value,
              deviceHash: maybeDeviceHash.value,
              connection: crypto.randomUUID(),
              version: maybeVersion,
              discordBot: Option.none(),
              slackBot: Option.none(),
            })
          : Option.none();
    if (Option.isNone(maybeAttachment)) return new Response("bad connection", { status: 400 });
    const attachment = maybeAttachment.value;

    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];
    this.ctx.acceptWebSocket(server, attachment.kind === "daemon" ? ["daemon", `machine:${attachment.machineKey}`] : ["dashboard"]);
    server.serializeAttachment(encodeAttachment(attachment));

    if (attachment.kind === "daemon") {
      // Preferences may have changed while this machine was away; it gets them before anything else.
      send(server, { type: "prefs", folders: await prefsFor(this.env, attachment.machineKey) });
      this.ctx.waitUntil(this.comments.start(attachment));
      // A machine that just signed in has its first machine and token rows now.
      await this.invalidate(["device_tokens", "machines"]);
      await this.broadcast(Option.none());
    } else {
      // A page being opened reads everything, so nothing a write forgot to name can stay stale past a reload.
      await this.invalidate(SNAPSHOT_TABLES);
      send(server, await this.snapshot(Option.none()));
      for (const refinement of await this.refinements()) send(server, refinement);
    }
    return new Response("", { status: 101, webSocket: client });
  }

  /**
   * Adds a skill to the synced list or takes it off: one list for every machine and folder. Adding one
   * already on the list changes nothing, so it can be repeated; returns false then, and true otherwise.
   *
   * The dashboard's checkbox and `skill-sync add` both land here, so the two cannot differ in what adding
   * a skill does. A skill whose files were all deleted is still in the table, marked deleted; adding it
   * again brings it back.
   */
  private async setSkill(skill: string, synced: boolean): Promise<boolean> {
    const maybeBefore = await firstRow(
      this.env.DB,
      Query.select({ deleted_at: syncedSkills.deleted_at }).pipe(Query.from(syncedSkills), Query.where(Query.eq(syncedSkills.skill, skill))),
    );
    if (synced && Option.exists(maybeBefore, (before) => Option.isNone(Option.fromNullOr(before.deleted_at)))) return false;
    if (synced) {
      await rows(this.env.DB, Query.upsert(syncedSkills, { skill, added_at: Date.now() }, ["skill"], encodeClearDeletedAt({ deleted_at: Option.none() })));
    } else {
      await rows(this.env.DB, Query.delete(syncedSkills).pipe(Query.where(Query.eq(syncedSkills.skill, skill))));
    }
    await this.invalidate(["synced_skills"]);
    // The list is the same for every machine, so every connected daemon gets it.
    for (const machineKey of this.connectedMachines()) {
      this.toDaemons(Option.some(machineKey), { type: "prefs", folders: await prefsFor(this.env, machineKey) });
    }
    await this.broadcast(Option.none());
    return true;
  }

  override async webSocketMessage(ws: WebSocket, raw: string | ArrayBuffer): Promise<void> {
    const maybeAttachment = decodeAttachment(ws.deserializeAttachment());
    if (Option.isNone(maybeAttachment)) return;
    const attachment = maybeAttachment.value;
    const message: unknown = JSON.parse(typeof raw === "string" ? raw : new TextDecoder().decode(raw));
    if (!Predicate.isObject(message) || !("type" in message)) return;

    if (attachment.kind === "daemon") {
      if (this.workflows.receive(attachment, message)) {
        if (message.type === "workflowCatalog") {
          for (const dashboard of this.ctx.getWebSockets("dashboard")) {
            send(dashboard, { type: "workflowCatalogChanged", machineKey: attachment.machineKey });
          }
        }
        return;
      }
      if (this.figma.receive(attachment, message)) return;
      if (message.type === "commentAck" && "id" in message && typeof message.id === "string") {
        await this.comments.acknowledge(attachment, message.id);
        return;
      }
      if (message.type === "usage") {
        const rawAccounts: unknown = "accounts" in message ? message["accounts"] : [];
        const usage = accountsFrom(rawAccounts);
        const sent = Array.isArray(rawAccounts) ? rawAccounts.length : 0;
        const { firstReportsChanged, newSessions } = await this.saveUsage(attachment.machineKey, usage);
        // What was kept and dropped, so whether a daemon's accounts reach the dashboard shows in the logs.
        const versionLabel = Option.getOrElse(attachment.version, () => "version unknown");
        console.log(
          `usage from the machine with key ${attachment.machineKey} (${versionLabel}): ${usage.length} accounts kept, ${sent - usage.length} dropped, ` +
            `${newSessions} sessions not recorded before; ` +
            usage.map(describeUsage).join(", "),
        );
        await this.invalidate(firstReportsChanged ? ["account_readings", "session_first_reports"] : ["account_readings"]);
        await this.broadcast(Option.none());
        return;
      }
      if (message.type === "refinement") {
        const maybeRefinement = refinementFrom("refinement" in message ? message["refinement"] : {});
        if (Option.isNone(maybeRefinement)) return;
        const reported: MachineRefinement = {
          type: "refinement",
          machineKey: attachment.machineKey,
          reportedAt: Date.now(),
          refinement: maybeRefinement.value,
        };
        await rows(
          this.env.DB,
          Query.upsert(
            machineRefinements,
            { machine_key: attachment.machineKey, refinement: JSON.stringify(maybeRefinement.value), reported_at: reported.reportedAt },
            ["machine_key"],
            { refinement: Query.excluded(machineRefinements.refinement), reported_at: Query.excluded(machineRefinements.reported_at) },
          ),
        );
        // Only this machine's part changed, so dashboards get it alone, not a new snapshot.
        for (const dashboard of this.ctx.getWebSockets("dashboard")) send(dashboard, reported);
        return;
      }
      if (message.type === "slackBot") {
        const maybeBot = slackBotFrom("bot" in message ? message["bot"] : {});
        if (Option.isNone(maybeBot)) return;
        const updated: DaemonAttachment = { ...attachment, slackBot: maybeBot };
        ws.serializeAttachment(encodeAttachment(updated));
        await this.broadcast(Option.none());
        return;
      }
      if (message.type === "discordBot") {
        const maybeBot = discordBotFrom("bot" in message ? message["bot"] : {});
        if (Option.isNone(maybeBot)) return;
        const updated: DaemonAttachment = { ...attachment, discordBot: maybeBot };
        ws.serializeAttachment(encodeAttachment(updated));
        await this.broadcast(Option.none());
        return;
      }
      const maybeStatus = Schema.decodeUnknownOption(FolderStatusMessageSchema)(message);
      if (Option.isNone(maybeStatus)) return;
      const status = maybeStatus.value;
      // A status with no activity keeps the folder's last one and when it was.
      const folder = Query.and(Query.eq(folders.machine_key, attachment.machineKey), Query.eq(folders.path, status.folder));
      const detailField = encodeDetail({ detail: Option.flatten(status.detail) });
      const maybeActivity = Option.flatten(status.activity);
      await rows(
        this.env.DB,
        Option.match(maybeActivity, {
          onNone: () => Query.update(folders, { state: status.state, ...detailField }).pipe(Query.where(folder)),
          onSome: (activity) =>
            Query.update(folders, { state: status.state, ...detailField, last_activity_at: Date.now(), last_activity: activity }).pipe(Query.where(folder)),
        }),
      );
      await this.invalidate(["folders"]);
      await this.broadcast(Option.none());
      return;
    }

    const maybeSetFolder = Schema.decodeUnknownOption(SetFolderMessageSchema)(message);
    if (Option.isSome(maybeSetFolder)) {
      const change = maybeSetFolder.value;
      await rows(
        this.env.DB,
        Query.update(folders, { enabled: change.enabled ? 1 : 0 }).pipe(
          Query.where(Query.and(Query.eq(folders.machine_key, change.machineKey), Query.eq(folders.path, change.path))),
        ),
      );
      await this.invalidate(["folders"]);
      this.toDaemons(Option.some(change.machineKey), { type: "prefs", folders: await prefsFor(this.env, change.machineKey) });
      await this.broadcast(Option.none());
      return;
    }

    const maybeSetSkill = Schema.decodeUnknownOption(SetSkillMessageSchema)(message);
    if (Option.isSome(maybeSetSkill)) {
      await this.setSkill(maybeSetSkill.value.skill, maybeSetSkill.value.synced);
      return;
    }

    const maybeSetLimit = Schema.decodeUnknownOption(SetLimitMessageSchema)(message);
    if (Option.isSome(maybeSetLimit)) {
      const change = maybeSetLimit.value;
      // The daemon applies it and reports its limits again, which is what the dashboard then shows.
      this.toDaemons(
        Option.some(change.machineKey),
        encodeSetLimitHubMessage({ type: "setLimit", workflow: change.workflow, limit: change.limit, value: change.value }),
      );
      return;
    }

    const maybeSetSlack = Schema.decodeUnknownOption(SetSlackTokensMessageSchema)(message);
    if (Option.isSome(maybeSetSlack)) {
      const change = maybeSetSlack.value;
      const slackChange: Extract<DashboardMessage, { type: "setSlackTokens" }> & { readonly maybeSlackConnection: Option.Option<string> } = {
        type: "setSlackTokens",
        machineKey: change.machineKey,
        botToken: typeof change.botToken === "string" ? change.botToken : "",
        userToken: typeof change.userToken === "string" ? change.userToken : "",
        maybeSlackConnection: change.slackConnection,
      };
      const maybeReason = await forwardSlackTokens({ change: slackChange, dashboard: ws, ctx: this.ctx, db: this.env.DB });
      if (Option.isSome(maybeReason)) {
        send(ws, { type: "slackTokensNotDelivered", machineKey: change.machineKey, reason: maybeReason.value } satisfies SlackTokensNotDelivered);
      }
      return;
    }

    const maybeSetDiscord = Schema.decodeUnknownOption(SetDiscordBotTokenMessageSchema)(message);
    if (Option.isSome(maybeSetDiscord)) {
      const change = maybeSetDiscord.value;
      // Passed straight to the machine's daemon and kept nowhere: not in D1, this object's storage or a log.
      const daemons = this.ctx.getWebSockets(`machine:${change.machineKey}`);
      const token = Option.match(change.token, {
        onNone: () => "",
        onSome: (rawToken) => (typeof rawToken === "string" ? rawToken.trim() : ""),
      });
      const supportsDiscord = daemons.some((daemonSocket) =>
        Option.exists(decodeAttachment(daemonSocket.deserializeAttachment()), (info) => info.kind === "daemon" && Option.isSome(info.discordBot)),
      );
      const maybeRefusal: Option.Option<string> = !isDiscordBotToken(token)
        ? Option.some("that is not a Discord bot token: copy it from the Bot page of the application")
        : daemons.length === 0
          ? Option.some("the machine is offline, so the token was not sent and nothing kept it: set it again once its daemon is running")
          : // A daemon that takes tokens says which bot it has as it connects; one that never said would drop it.
            !supportsDiscord
            ? Option.some("its daemon runs a version before 0.25.0, which takes no Discord bot token: it updates itself within minutes")
            : Option.none();
      if (Option.isSome(maybeRefusal)) {
        send(ws, { type: "discordBotTokenNotDelivered", machineKey: change.machineKey, reason: maybeRefusal.value } satisfies DiscordBotTokenNotDelivered);
        return;
      }
      this.toDaemons(Option.some(change.machineKey), { type: "setDiscordBotToken", token });
      return;
    }

    const maybeRename = Schema.decodeUnknownOption(RenameMachineMessageSchema)(message);
    if (Option.isSome(maybeRename)) {
      const change = maybeRename.value;
      // Everything is stored under the machine's key, so a rename changes `machines` alone. The daemon is told the new ID,
      // which it names itself by from then on, the skill refinement worker's label included.
      const id = Option.match(change.id, {
        onNone: () => "",
        onSome: (rawId) => (typeof rawId === "string" ? rawId.trim() : ""),
      });
      const { maybeRefused } = await renameMachine(this.env, { key: change.machineKey, id });
      if (Option.isSome(maybeRefused)) {
        send(ws, { type: "machineRenameRefused", machineKey: change.machineKey, reason: maybeRefused.value } satisfies MachineRenameRefused);
        return;
      }
      this.toDaemons(Option.some(change.machineKey), { type: "renamed", id });
      await this.invalidate(["machines"]);
      await this.broadcast(Option.none());
    }
  }

  /**
   * The machine's latest reading of each account, replacing the last one; a folder it no longer sends is
   * gone from the machine, so its row goes too. Each session it is the first to report is recorded as
   * first reported by it, which decides where a session copied to another machine counts (`groupAccounts`).
   *
   * Only sessions not yet recorded are sent to D1: a daemon reports every session of the last 30 days each time a
   * figure changes, and checking each against the table cost a row read per session per report.
   */
  private async saveUsage(
    machineKey: string,
    usage: ReadonlyArray<AccountUsage>,
  ): Promise<{ readonly firstReportsChanged: boolean; readonly newSessions: number }> {
    const now = Date.now();
    const tableMap = await this.tableRows(["session_first_reports"]);
    const recorded = Option.getOrElse(SNAPSHOT_ROW_DECODERS.session_first_reports(tableRowsOf(tableMap, "session_first_reports")), () => []);
    const known = new Set(recorded.map((row) => sessionKey({ tool: row.tool, id: row.session_id })));
    const sessions = usage
      .flatMap((account) =>
        account.local.state === "spend" || account.local.state === "tokens"
          ? account.local.sessions.map((session) => ({ tool: account.tool, id: session.id }))
          : [],
      )
      .filter((session) => !known.has(sessionKey(session)));
    // Several sessions to a statement, as many as D1's limit of 100 bound parameters takes at 4 a row.
    const firstReportRows = sessions.map((session) => ({ tool: session.tool, session_id: session.id, machine_key: machineKey, reported_at: now }));
    const firstReports = [
      ...chunks(firstReportRows, FIRST_REPORTS_PER_STATEMENT).map((chunk) =>
        Query.insert(sessionFirstReports).pipe(
          Query.from(Query.values(chunk)),
          SqliteQuery.onConflict(["tool", "session_id"], {
            update: { reported_at: sessionFirstReports.reported_at },
            where: Query.eq(Query.literal(1), Query.literal(0)),
          }),
          Query.returning({ tool: sessionFirstReports.tool }),
        ),
      ),
      // Past every tool's period, a session counts nowhere, so who reported it first no longer matters.
      Query.delete(sessionFirstReports).pipe(
        Query.where(Query.lt(sessionFirstReports.reported_at, now - SESSION_FIRST_REPORT_KEPT_MS)),
        Query.returning({ tool: sessionFirstReports.tool }),
      ),
    ];
    // At most `MAX_ACCOUNTS` homes, so the list of them fits in one statement.
    const homes = usage.map((account) => account.home);
    const changed = await batch(this.env.DB, [
      ...firstReports,
      isNonEmpty(homes)
        ? Query.delete(accountReadings).pipe(
            Query.where(Query.and(Query.eq(accountReadings.machine_key, machineKey), Query.notIn(accountReadings.home, ...homes))),
          )
        : Query.delete(accountReadings).pipe(Query.where(Query.eq(accountReadings.machine_key, machineKey))),
      ...usage.map((account) =>
        Query.upsert(
          accountReadings,
          { machine_key: machineKey, home: account.home, usage: JSON.stringify(account), reported_at: now },
          ["machine_key", "home"],
          { usage: Query.excluded(accountReadings.usage), reported_at: Query.excluded(accountReadings.reported_at) },
        ),
      ),
    ]);
    return { firstReportsChanged: changed.slice(0, firstReports.length).some((count) => count > 0), newSessions: sessions.length };
  }

  /** Every machine's last refinement report, as dashboards are sent them. */
  private async refinements(): Promise<ReadonlyArray<MachineRefinement>> {
    const reports = await rows(
      this.env.DB,
      Query.select({
        machine_key: machineRefinements.machine_key,
        refinement: machineRefinements.refinement,
        reported_at: machineRefinements.reported_at,
      }).pipe(Query.from(machineRefinements), Query.orderBy(machineRefinements.machine_key)),
    );
    return reports.flatMap((row) =>
      Option.match(refinementFrom(JSON.parse(row.refinement)), {
        onNone: () => [],
        onSome: (refinement) => [{ type: "refinement" as const, machineKey: row.machine_key, reportedAt: row.reported_at, refinement }],
      }),
    );
  }

  private connectedMachines(): Set<string> {
    const connected = new Set<string>();
    for (const ws of this.ctx.getWebSockets("daemon")) {
      const maybeAttachment = decodeAttachment(ws.deserializeAttachment());
      if (Option.isSome(maybeAttachment) && maybeAttachment.value.kind === "daemon") {
        connected.add(maybeAttachment.value.machineKey);
      }
    }
    return connected;
  }

  override async webSocketClose(ws: WebSocket, code: number, reason: string): Promise<void> {
    try {
      ws.close(code, reason);
    } catch {
      // Already closed; nothing to answer.
    }
    await this.disconnected(ws);
  }

  override async webSocketError(ws: WebSocket): Promise<void> {
    await this.disconnected(ws);
  }

  /**
   * A daemon going offline is when its machine was last seen: the moment is stamped on the token it last
   * used, since the worker writes last_seen only every few minutes while a daemon is connected.
   */
  private async disconnected(ws: WebSocket): Promise<void> {
    const maybeAttachment = decodeAttachment(ws.deserializeAttachment());
    if (Option.isSome(maybeAttachment) && maybeAttachment.value.kind === "daemon") {
      const attachment = maybeAttachment.value;
      this.workflows.disconnected(attachment);
      this.figma.disconnected(attachment);
      const latest = Table.alias(deviceTokens, "latest");
      await rows(
        this.env.DB,
        Query.update(deviceTokens, { last_seen: Date.now() }).pipe(
          Query.where(
            Query.eq(
              deviceTokens.token_hash,
              Query.scalar(
                Query.select({ token_hash: latest.token_hash }).pipe(
                  Query.from(latest),
                  Query.where(Query.eq(latest.machine_key, attachment.machineKey)),
                  Query.orderBy(latest.last_seen, "desc"),
                  Query.limit(1),
                ),
              ),
            ),
          ),
        ),
      );
      await this.invalidate(["device_tokens"]);
    }
    await this.broadcast(Option.some(ws));
  }

  private async invalidate(tables: ReadonlyArray<SnapshotTable>): Promise<void> {
    for (const table of tables) {
      this.cached.delete(table);
      const current = Option.getOrElse(Option.fromUndefinedOr(this.generations.get(table)), () => 0);
      this.generations.set(table, current + 1);
    }
    await this.ctx.storage.delete(tables.map(storageKey));
  }

  /**
   * The rows of each table named, from memory, else from this object's storage, else read from D1 in one batch. What
   * D1 returns is kept in both, so a hub woken from hibernation by a daemon's message reads D1 only for tables a write
   * has changed since.
   */
  private async tableRows(tables: ReadonlyArray<SnapshotTable>): Promise<Map<SnapshotTable, ReadonlyArray<unknown>>> {
    const started = new Map(tables.map((table) => [table, Option.getOrElse(Option.fromUndefinedOr(this.generations.get(table)), () => 0)]));
    const result = new Map<SnapshotTable, ReadonlyArray<unknown>>();
    const notInMemory: SnapshotTable[] = [];
    for (const table of tables) {
      const maybeHeld = Option.fromUndefinedOr(this.cached.get(table));
      if (Option.isNone(maybeHeld)) notInMemory.push(table);
      else result.set(table, maybeHeld.value);
    }
    const stored =
      notInMemory.length === 0 ? new Map<string, ReadonlyArray<unknown>>() : await this.ctx.storage.get<ReadonlyArray<unknown>>(notInMemory.map(storageKey));
    const missing: SnapshotTable[] = [];
    for (const table of notInMemory) {
      const maybeHeld = Option.fromUndefinedOr(stored.get(storageKey(table)));
      if (Option.isNone(maybeHeld)) {
        missing.push(table);
        continue;
      }
      result.set(table, maybeHeld.value);
      const currentGen = Option.getOrElse(Option.fromUndefinedOr(this.generations.get(table)), () => 0);
      if (currentGen === Option.getOrElse(Option.fromUndefinedOr(started.get(table)), () => 0)) {
        this.cached.set(table, maybeHeld.value);
      }
    }
    if (missing.length > 0) {
      const results = await Promise.all(missing.map((table) => readSnapshotTable(this.env, table)));
      // Which tables a wake or write cost, so what this cache saves shows in the logs.
      console.log(
        `snapshot tables read from D1: ${missing
          .map((table, index) => {
            const count = Option.match(Option.fromUndefinedOr(results[index]), { onNone: () => "?", onSome: (list) => String(list.length) });
            return `${table} (${count} rows returned)`;
          })
          .join(", ")}`,
      );
      const kept: Record<string, ReadonlyArray<unknown>> = {};
      missing.forEach((table, index) => {
        const read = Option.getOrElse(Option.fromUndefinedOr(results[index]), () => []);
        result.set(table, read);
        // A table written while it was being read is used once but not kept.
        const currentGen = Option.getOrElse(Option.fromUndefinedOr(this.generations.get(table)), () => 0);
        if (currentGen !== Option.getOrElse(Option.fromUndefinedOr(started.get(table)), () => 0)) return;
        this.cached.set(table, read);
        kept[storageKey(table)] = read;
      });
      try {
        if (Object.keys(kept).length > 0) await this.ctx.storage.put(kept);
      } catch (cause) {
        // Over the 8 MB a stored value may hold: kept in memory only, so it is read from D1 again after the next wake.
        console.error(`could not store the snapshot cache: ${cause instanceof Error ? cause.message : String(cause)}`);
      }
    }
    return result;
  }

  private toDaemons(maybeMachineKey: Option.Option<string>, message: HubToDaemon): void {
    const tag = Option.match(maybeMachineKey, { onNone: () => "daemon", onSome: (key) => `machine:${key}` });
    for (const ws of this.ctx.getWebSockets(tag)) send(ws, message);
  }

  /** `maybeClosing` is excluded: during its close handler a socket can still be listed. */
  private async broadcast(maybeClosing: Option.Option<WebSocket>): Promise<void> {
    const dashboards = this.ctx.getWebSockets("dashboard").filter((ws) => !Option.contains(maybeClosing, ws));
    if (dashboards.length === 0) return;
    const snapshot = await this.snapshot(maybeClosing);
    for (const ws of dashboards) send(ws, snapshot);
  }

  private async snapshot(maybeClosing: Option.Option<WebSocket>): Promise<Snapshot> {
    // Each online machine with what its daemon reported on its connection.
    const online = new Map<string, { readonly attachment: DaemonAttachment; readonly slack: ReturnType<typeof slackTarget> }>();
    for (const ws of this.ctx.getWebSockets("daemon")) {
      if (Option.contains(maybeClosing, ws) || ws.readyState !== WebSocket.OPEN) continue;
      const maybeAttachment = decodeAttachment(ws.deserializeAttachment());
      if (Option.isNone(maybeAttachment) || maybeAttachment.value.kind !== "daemon") continue;
      const attachment = maybeAttachment.value;
      online.set(attachment.machineKey, {
        attachment,
        slack: slackTarget({ ctx: this.ctx, machineKey: attachment.machineKey, maybeClosing }),
      });
    }
    const tableMap = await this.tableRows(SNAPSHOT_TABLES);
    const tokens = Option.getOrElse(SNAPSHOT_ROW_DECODERS.device_tokens(tableRowsOf(tableMap, "device_tokens")), () => []);
    const folderRows = Option.getOrElse(SNAPSHOT_ROW_DECODERS.folders(tableRowsOf(tableMap, "folders")), () => []);
    const skillRows = Option.getOrElse(SNAPSHOT_ROW_DECODERS.skills(tableRowsOf(tableMap, "skills")), () => []);
    const fileRows = Option.getOrElse(SNAPSHOT_ROW_DECODERS.files(tableRowsOf(tableMap, "files")), () => []);
    const machineRows = Option.getOrElse(SNAPSHOT_ROW_DECODERS.machines(tableRowsOf(tableMap, "machines")), () => []);
    const list = Option.getOrElse(SNAPSHOT_ROW_DECODERS.synced_skills(tableRowsOf(tableMap, "synced_skills")), () => []);
    const readings = Option.getOrElse(SNAPSHOT_ROW_DECODERS.account_readings(tableRowsOf(tableMap, "account_readings")), () => []);
    const firstReportRows = Option.getOrElse(SNAPSHOT_ROW_DECODERS.session_first_reports(tableRowsOf(tableMap, "session_first_reports")), () => []);

    // Checked again on the way out: a row from a daemon before 0.7.0 holds counts rather than sessions, and is left out.
    const accountReadingList: MachineAccountReading[] = readings.flatMap((row) =>
      accountsFrom([JSON.parse(row.usage)]).map((usage) => ({ machineKey: row.machine_key, reportedAt: row.reported_at, usage })),
    );
    const firstReports = new Map(firstReportRows.map((row) => [sessionKey({ tool: row.tool, id: row.session_id }), row.machine_key] as const));
    const syncedList = list.map((row) => row.skill);
    const onList = new Set(syncedList);
    const ids = machineIds(machineRows);

    const lastSeen = new Map(tokens.map((row) => [row.machine_key, Option.fromNullOr(row.last_seen)] as const));
    // A machine shows while it has a sign-in, folders or readings; every table references `machines`, so each has an ID.
    const machineKeys = [
      ...new Set([...lastSeen.keys(), ...folderRows.map((row) => row.machine_key), ...accountReadingList.map((row) => row.machineKey), ...online.keys()]),
    ]
      .filter((key) => ids.has(key))
      .sort((a, b) => {
        const aId = Option.getOrElse(Option.flatten(Option.fromUndefinedOr(ids.get(a))), () => "\uffff");
        const bId = Option.getOrElse(Option.flatten(Option.fromUndefinedOr(ids.get(b))), () => "\uffff");
        return aId.localeCompare(bId);
      });

    const defaultSlack = slackTarget({ ctx: { getWebSockets: () => [] }, machineKey: "", maybeClosing: Option.none() });
    const machineViews: MachineView[] = machineKeys.map((key) => {
      const maybeOnline = Option.fromUndefinedOr(online.get(key));
      const { maybeSlackConnection, ...slackBotField } = Option.match(maybeOnline, { onNone: () => defaultSlack, onSome: (entry) => entry.slack });
      const baseFields = encodeMachineViewOptionFields({
        id: Option.flatten(Option.fromUndefinedOr(ids.get(key))),
        daemonVersion: Option.flatMap(maybeOnline, (entry) => entry.attachment.version),
        discordBot: Option.flatMap(maybeOnline, (entry) => entry.attachment.discordBot),
        lastSeen: Option.flatten(Option.fromUndefinedOr(lastSeen.get(key))),
      });
      return {
        key,
        ...baseFields,
        online: Option.isSome(maybeOnline),
        ...slackBotField,
        ...Option.match(maybeSlackConnection, { onNone: () => ({}), onSome: (slackConnection) => ({ slackConnection }) }),
        folders: folderRows
          .filter((row) => row.machine_key === key)
          .map((row) => ({
            path: row.path,
            enabled: row.enabled === 1,
            state: row.state,
            ...encodeFolderViewNullable({ detail: row.detail, lastActivityAt: row.last_activity_at, lastActivity: row.last_activity }),
            skills: folderSkills(
              skillRows.filter((skill) => skill.machine_key === key && skill.folder === row.path),
              syncedList,
              onList,
            ),
          })),
      };
    });

    const synced = new Map<string, SyncedSkill["files"][number][]>();
    for (const row of fileRows) {
      const name = skillOf(row.path);
      synced.set(name, [
        ...Option.getOrElse(Option.fromUndefinedOr(synced.get(name)), () => []),
        { path: row.path, hash: row.hash, updatedByKey: row.updated_by_key, editedAt: row.edited_at },
      ]);
    }
    const machineIdsEntries: Record<string, Option.Option<string>> = Object.fromEntries(ids);
    return {
      type: "snapshot",
      version: this.env.CF_VERSION_METADATA.id,
      ...encodeSnapshotMeta({ publishedVersion: await this.publishedVersion() }),
      ...encodeMachineIdsField({ machineIds: machineIdsEntries }),
      skills: syncedList.map((name) => ({ name, files: Option.getOrElse(Option.fromUndefinedOr(synced.get(name)), () => []) })),
      machines: machineViews,
      accounts: groupAccounts(accountReadingList, firstReports),
    };
  }

  /** npm's `latest`. A failed lookup keeps the last answer it had. */
  private async publishedVersion(): Promise<Option.Option<string>> {
    if (Date.now() < this.published.nextCheckAt) return this.published.maybeVersion;
    try {
      const response = await fetch(DIST_TAGS_URL, { signal: AbortSignal.timeout(3_000) });
      if (!response.ok) throw new Error(`${response.status}`);
      const rawDistTags: unknown = await response.json();
      const maybeLatest = Option.map(Schema.decodeUnknownOption(Schema.Struct({ latest: Schema.String }))(rawDistTags), ({ latest }) => latest);
      this.published = { maybeVersion: maybeLatest, nextCheckAt: Date.now() + PUBLISHED_TTL_MS };
    } catch {
      this.published = { ...this.published, nextCheckAt: Date.now() + PUBLISHED_RETRY_MS };
    }
    return this.published.maybeVersion;
  }
}

/** One account in the log: its limits, and why a figure is missing or old, so a gap on the page can be traced. */
function describeUsage(account: AccountUsage): string {
  const { limits, local } = account;
  const limitsText =
    limits.state === "reading"
      ? `limits ${limits.source}${Option.match(Option.fromUndefinedOr(limits.cliFailure), { onNone: () => "", onSome: (failure) => ` (${failure})` })}`
      : `limits ${limits.state} (${limits.reason})`;
  const who = Option.match(Option.fromNullOr(account.identity), { onNone: () => "unidentified", onSome: (identity) => identity.email });
  return `${account.tool} ${account.home} ${who} ${limitsText} local ${local.state}${local.state === "unknown" ? ` (${local.reason})` : ""}`;
}

/**
 * A daemon's refinement report, if it has the shape the dashboard reads: a state, and for a running workflow its page data
 * and each workflow's figures. They are only displayed, and rendered as text, so their inside is not checked field by field.
 */
function refinementFrom(value: unknown): Option.Option<Refinement> {
  if (!Predicate.isObject(value) || !("state" in value)) return Option.none();
  if (value["state"] === "notRunning" && typeof value["reason"] === "string") {
    return Option.some({ state: "notRunning", reason: value["reason"].slice(0, 500) });
  }
  if (value["state"] !== "running" || !("data" in value)) return Option.none();
  const data: unknown = value["data"];
  if (!isRunningRefinementData(data)) return Option.none();
  return Option.some({ state: "running", data });
}

/** A daemon's Discord bot report, if it has the shape the dashboard reads; an application id is digits, as an invite link needs. */
function discordBotFrom(value: unknown): Option.Option<DiscordBot> {
  if (!Predicate.isObject(value) || !("state" in value)) return Option.none();
  if (value["state"] === "none") return Option.some({ state: "none" });
  if (value["state"] === "invalid" && typeof value["reason"] === "string") {
    return Option.some({ state: "invalid", reason: value["reason"].slice(0, 500) });
  }
  if (
    value["state"] === "valid" &&
    typeof value["name"] === "string" &&
    typeof value["applicationId"] === "string" &&
    /^\d{1,20}$/.test(value["applicationId"])
  ) {
    return Option.some({ state: "valid", name: value["name"].slice(0, 100), applicationId: value["applicationId"] });
  }
  return Option.none();
}

/**
 * One workflow's figures as the machine with ID `machineId` last reported them: what `WorkflowsDashboard` reads from its
 * `figuresUrl` when that workflow is opened. The page names machines by ID only. None when no machine has that ID, it has
 * no report, or its workflow is not running or not of that name.
 */
export async function refinementFigures(env: Env, machineId: string, workflow: string): Promise<Option.Option<object>> {
  const maybeRow = await firstRow(
    env.DB,
    Query.select({ refinement: machineRefinements.refinement }).pipe(
      Query.from(machineRefinements),
      Query.innerJoin(machines, Query.eq(machines.key, machineRefinements.machine_key)),
      Query.where(Query.and(Query.eq(machines.id, machineId), Query.eq(machines.needs_id, 0))),
    ),
  );
  if (Option.isNone(maybeRow)) return Option.none();
  const maybeRefinement = refinementFrom(JSON.parse(maybeRow.value.refinement));
  if (Option.isNone(maybeRefinement) || maybeRefinement.value.state !== "running") return Option.none();
  const { figures } = maybeRefinement.value.data;
  if (!Object.hasOwn(figures, workflow)) return Option.none();
  return Option.fromUndefinedOr(figures[workflow]);
}

/** Each machine's ID by its key, from the `machines` snapshot table; none for a machine with no ID. */
const machineIds = (machineRows: ReadonlyArray<typeof MachineRowSchema.Type>): Map<string, Option.Option<string>> =>
  new Map(machineRows.map((row) => [row.key, row.needs_id === 0 ? Option.some(row.id) : Option.none()] as const));

function send(ws: WebSocket, message: unknown): void {
  try {
    ws.send(JSON.stringify(message));
  } catch {
    // A socket that closed mid-broadcast; its close handler sends the next snapshot.
  }
}

/** A folder's skills on disk, plus each listed skill it does not have yet, which its daemon will pull. */
function folderSkills(skillRows: ReadonlyArray<SkillRow>, list: ReadonlyArray<string>, onList: ReadonlySet<string>): SkillView[] {
  const local = new Set(skillRows.map((row) => row.skill));
  return [
    ...skillRows.map((row) => ({ name: row.skill, synced: onList.has(row.skill), local: true, files: parseFiles(row.files) })),
    ...list.filter((skill) => !local.has(skill)).map((skill) => ({ name: skill, synced: true, local: false, files: [] })),
  ].sort((a, b) => a.name.localeCompare(b.name));
}

/** Daemons before 0.2.1 reported bare paths; a row from one shows without a hash until it re-registers. */
function parseFiles(rawJson: string): FileHash[] {
  const parsed = Option.getOrElse(Schema.decodeUnknownOption(Schema.Array(FileHashEntrySchema))(JSON.parse(rawJson)), () => []);
  return parsed.map((file) => (typeof file === "string" ? { path: file, hash: "" } : file));
}

/** `list` in runs of `size`, the last one shorter. */
const chunks = <A>(list: ReadonlyArray<A>, size: number): Array<[A, ...A[]]> => {
  const runs: Array<[A, ...A[]]> = [];
  for (let start = 0; start < list.length; start += size) {
    const slice = list.slice(start, start + size);
    const maybeFirst = Option.fromUndefinedOr(slice[0]);
    if (Option.isSome(maybeFirst)) runs.push([maybeFirst.value, ...slice.slice(1)]);
  }
  return runs;
};

const isNonEmpty = <A>(list: A[]): list is [A, ...A[]] => list.length > 0;
