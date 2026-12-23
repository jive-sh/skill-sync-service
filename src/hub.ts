import { WorkflowHub } from "./mcp";
import { CommentDelivery } from "./comments/delivery";
import { DurableObject } from "cloudflare:workers";
import {
  DAEMON_VERSION_HEADER, isDiscordBotToken, skillOf, type AccountUsage, type AddSkillResponse, type MachineAccountReading, type DaemonMessage, type DiscordBot, type DiscordBotTokenNotDelivered, type FileHash, type DashboardMessage, type FolderState, type HubToDaemon, type ListSkillsResponse,
  type MachineRefinement, type MachineRenameRefused, type MachineView, type Refinement, type SkillView, type SlackBot, type SlackTokensNotDelivered, type Snapshot, type SyncedSkill,
} from "@jive-sh/skill-sync";
import { Function, Query, Table } from "effect-qb";
import {
  accountReadings, batch, deviceTokens, files, firstRow, folders, machineRefinements, machines, onConflictDoNothing, rows, sessionFirstReports,
  skills, sqlOf, syncedSkills,
} from "./database";
import type { Env } from "./env";
import { renameMachine } from "./machines";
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

/**
 * `version` is what the daemon said it runs when it connected; absent from daemons before 0.4.6. `discordBot` is the Discord
 * bot it last reported, kept on its connection alone, so nothing of it outlives the connection; absent before 0.25.0.
 */
type DaemonAttachment = {
  readonly kind: "daemon";
  readonly machineKey: string;
  readonly deviceHash: string;
  readonly connection: string;
  readonly version?: string;
  readonly discordBot?: DiscordBot;
  readonly slackBot?: SlackBot;
};
export type Attachment = DaemonAttachment | { readonly kind: "dashboard"; readonly sessionHash: string };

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
    Query.from(deviceTokens), Query.groupBy(deviceTokens.machine_key)),
  folders: Query.select({
    machine_key: folders.machine_key, path: folders.path, enabled: folders.enabled, state: folders.state, detail: folders.detail,
    last_activity_at: folders.last_activity_at, last_activity: folders.last_activity,
  }).pipe(Query.from(folders), Query.orderBy(folders.machine_key), Query.orderBy(folders.path)),
  skills: Query.select({ machine_key: skills.machine_key, folder: skills.folder, skill: skills.skill, files: skills.files }).pipe(
    Query.from(skills), Query.orderBy(skills.skill)),
  files: Query.select({ path: files.path, hash: files.hash, updated_by_key: files.updated_by_key, edited_at: files.edited_at }).pipe(
    Query.from(files), Query.where(Query.isNotNull(files.hash)), Query.orderBy(files.path)),
  // A machine with no ID (`needs_id`) has a placeholder in `id` that nothing shows: null here.
  machines: Query.select({ key: machines.key, id: Query.case().when(Query.eq(machines.needs_id, 0), machines.id).else(null) }).pipe(
    Query.from(machines)),
  // Deleted skills stay in the table so daemons delete their copies, but are no longer on the list.
  synced_skills: Query.select({ skill: syncedSkills.skill }).pipe(
    Query.from(syncedSkills), Query.where(Query.isNull(syncedSkills.deleted_at)), Query.orderBy(syncedSkills.skill)),
  account_readings: Query.select({ machine_key: accountReadings.machine_key, usage: accountReadings.usage, reported_at: accountReadings.reported_at }).pipe(
    Query.from(accountReadings)),
  session_first_reports: Query.select({
    tool: sessionFirstReports.tool, session_id: sessionFirstReports.session_id, machine_key: sessionFirstReports.machine_key,
  }).pipe(Query.from(sessionFirstReports)),
};
export type SnapshotTable = keyof typeof SNAPSHOT_QUERIES;
const SNAPSHOT_TABLES = Object.keys(SNAPSHOT_QUERIES) as SnapshotTable[];
/** The rows of one snapshot table, read from D1. */
const readSnapshotTable = async (env: Env, table: SnapshotTable): Promise<ReadonlyArray<unknown>> => {
  switch (table) {
    case "device_tokens": return await rows(env.DB, SNAPSHOT_QUERIES.device_tokens);
    case "folders": return await rows(env.DB, SNAPSHOT_QUERIES.folders);
    case "skills": return await rows(env.DB, SNAPSHOT_QUERIES.skills);
    case "files": return await rows(env.DB, SNAPSHOT_QUERIES.files);
    case "machines": return await rows(env.DB, SNAPSHOT_QUERIES.machines);
    case "synced_skills": return await rows(env.DB, SNAPSHOT_QUERIES.synced_skills);
    case "account_readings": return await rows(env.DB, SNAPSHOT_QUERIES.account_readings);
    case "session_first_reports": return await rows(env.DB, SNAPSHOT_QUERIES.session_first_reports);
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
type TableRows = Record<SnapshotTable, ReadonlyArray<unknown>>;

interface FolderRow {
  readonly machine_key: string;
  readonly path: string;
  readonly enabled: number;
  readonly state: FolderState;
  readonly detail: string | null;
  readonly last_activity_at: number | null;
  readonly last_activity: string | null;
}

interface SkillRow {
  readonly machine_key: string;
  readonly folder: string;
  readonly skill: string;
  readonly files: string;
}

export class Hub extends DurableObject<Env> {
  /** The last answer from npm and when to ask again; kept in memory only, so a hub that wakes asks again. */
  private published: { readonly version: string | null; readonly nextCheckAt: number } = { version: null, nextCheckAt: 0 };
  /**
   * Each snapshot table's rows as last read, until a write to it drops them. Also kept in this object's storage
   * (`storageKey`), because hibernation clears memory and every daemon message wakes the hub: with a dashboard open, a
   * memory-only cache re-read every table from D1 on nearly every message, 5.6 million rows on 2026-12-08, over D1's
   * free daily limit. `generations` counts the drops, so a read that was under way when its table changed is used
   * once but not kept.
   */
  private cached: Partial<TableRows> = {};
  private readonly generations = new Map<SnapshotTable, number>();
  /** Words in each SKILL.md content `list` has counted, by its hash: content never changes under a hash, so a count never goes stale. */
  private readonly wordCounts = new Map<string, number>();

  private readonly workflows: WorkflowHub;
  private readonly comments: CommentDelivery;

  override async alarm() { await this.comments.alarm(); }

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.workflows = new WorkflowHub(ctx, env);
    this.comments = new CommentDelivery(ctx, env);
    this.ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
  }

  override async fetch(request: Request): Promise<Response> {
    const path = new URL(request.url).pathname;
    if (path === "/mcp" || path === "/dashboard/mcp" || path === "/dashboard/workflows") {
      try { return await (path === "/mcp" ? this.workflows.mcp(request) : this.workflows.dashboard(request)); }
      catch { return Response.json({ error: "Workflow service unavailable" }, { status: 503 }); }
    }
    if (path.startsWith("/comments/")) return this.comments.receive(request);
    if (path === "/changed") {
      this.toDaemons(undefined, { type: "changed" });
      return new Response(null, { status: 204 });
    }
    if (path === "/refresh") {
      const { tables } = await request.json() as { tables?: unknown };
      await this.invalidate(Array.isArray(tables) ? SNAPSHOT_TABLES.filter((table) => tables.includes(table)) : SNAPSHOT_TABLES);
      await this.broadcast();
      return new Response(null, { status: 204 });
    }
    if (path === "/add-skill") {
      const { skill } = await request.json() as { skill: string };
      const response: AddSkillResponse = { added: await this.setSkill(skill, true) };
      return Response.json(response);
    }
    if (path === "/list-skills") return Response.json(await this.listSkills());
    if (path === "/connect") return await this.accept(request);
    return new Response("not found", { status: 404 });
  }

  /** The synced list with each skill's live file count, SKILL.md word count and latest edit, for `skill-sync list`, from the snapshot's tables. */
  private async listSkills(): Promise<ListSkillsResponse> {
    const { synced_skills: list, files, machines } = await this.tableRows(["synced_skills", "files", "machines"]);
    const ids = machineIds(machines);
    const bySkill = new Map<string, { path: string; hash: string; edited_at: number; updated_by_key: string }[]>();
    for (const row of files as { path: string; hash: string; updated_by_key: string; edited_at: number }[]) {
      bySkill.set(skillOf(row.path), [...(bySkill.get(skillOf(row.path)) ?? []), row]);
    }
    return {
      skills: await Promise.all((list as { skill: string }[]).map(async ({ skill }) => {
        const rows = bySkill.get(skill) ?? [];
        const latest = rows.reduce<(typeof rows)[number] | undefined>((a, b) => (a === undefined || b.edited_at > a.edited_at ? b : a), undefined);
        const skillFile = rows.find((row) => row.path === `${skill}/SKILL.md`);
        return {
          name: skill,
          files: rows.length,
          words: skillFile === undefined ? null : await this.wordsIn(skillFile.hash),
          editedAt: latest?.edited_at ?? null,
          editedBy: latest === undefined ? null : ids.get(latest.updated_by_key) ?? null,
        };
      })),
    };
  }

  /** Whitespace-separated words in the content held under `hash`, read from R2 the first time and remembered after; null if R2 has no such content. */
  private async wordsIn(hash: string): Promise<number | null> {
    const known = this.wordCounts.get(hash);
    if (known !== undefined) return known;
    const object = await this.env.CONTENT.get(hash);
    if (object === null) return null;
    const words = (await object.text()).split(/\s+/).filter((word) => word !== "").length;
    this.wordCounts.set(hash, words);
    return words;
  }

  private async accept(request: Request): Promise<Response> {
    const kind = request.headers.get("x-hub-kind");
    const machineKey = request.headers.get("x-hub-machine-key");
    // Reported by the daemon itself and only ever displayed, so it is shortened rather than checked.
    const version = request.headers.get(DAEMON_VERSION_HEADER)?.slice(0, 64);
    // A socket can outlive its sign-in. Keep only the lookup hash for the check at Slack delivery. A daemon's is its
    // device token's, which the worker found from the session token it authorized (`toHub`), so routes bound to a
    // sign-in survive the daemon's next session.
    const cookie = kind === "dashboard" ? readCookie(request) : undefined;
    const deviceHash = request.headers.get("x-hub-device-hash");
    const attachment: Attachment | undefined = kind === "dashboard" && cookie ? { kind: "dashboard", sessionHash: await sha256Hex(cookie) }
      : kind === "daemon" && machineKey && deviceHash ? { kind: "daemon", machineKey, deviceHash, connection: crypto.randomUUID(), ...(version ? { version } : {}) }
      : undefined;
    if (attachment === undefined) return new Response("bad connection", { status: 400 });

    const [client, server] = Object.values(new WebSocketPair()) as [WebSocket, WebSocket];
    this.ctx.acceptWebSocket(server, attachment.kind === "daemon" ? ["daemon", `machine:${attachment.machineKey}`] : ["dashboard"]);
    server.serializeAttachment(attachment);

    if (attachment.kind === "daemon") {
      // Preferences may have changed while this machine was away; it gets them before anything else.
      send(server, { type: "prefs", folders: await prefsFor(this.env, attachment.machineKey) });
      this.ctx.waitUntil(this.comments.start(attachment));
      // A machine that just signed in has its first token row now.
      await this.invalidate(["device_tokens"]);
      await this.broadcast();
    } else {
      // A page being opened reads everything, so nothing a write forgot to name can stay stale past a reload.
      await this.invalidate(SNAPSHOT_TABLES);
      send(server, await this.snapshot());
      for (const refinement of await this.refinements()) send(server, refinement);
    }
    return new Response(null, { status: 101, webSocket: client });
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
    const before = await firstRow(this.env.DB, Query.select({ deleted_at: syncedSkills.deleted_at }).pipe(
      Query.from(syncedSkills), Query.where(Query.eq(syncedSkills.skill, skill))));
    if (synced && before !== undefined && before.deleted_at === null) return false;
    if (synced) {
      await rows(this.env.DB, Query.upsert(syncedSkills, { skill, added_at: Date.now() }, ["skill"], { deleted_at: null }));
    } else {
      await rows(this.env.DB, Query.delete(syncedSkills).pipe(Query.where(Query.eq(syncedSkills.skill, skill))));
    }
    await this.invalidate(["synced_skills"]);
    // The list is the same for every machine, so every connected daemon gets it.
    for (const machineKey of this.connectedMachines()) {
      this.toDaemons(machineKey, { type: "prefs", folders: await prefsFor(this.env, machineKey) });
    }
    await this.broadcast();
    return true;
  }

  override async webSocketMessage(ws: WebSocket, raw: string | ArrayBuffer): Promise<void> {
    const attachment = ws.deserializeAttachment() as Attachment;
    const message = JSON.parse(typeof raw === "string" ? raw : new TextDecoder().decode(raw)) as unknown;

    if (attachment.kind === "daemon") {
      if (this.workflows.receive(attachment, message)) {
        if (message && typeof message === "object" && "type" in message && message.type === "workflowCatalog") {
          for (const dashboard of this.ctx.getWebSockets("dashboard")) {
            send(dashboard, { type: "workflowCatalogChanged", machineKey: attachment.machineKey });
          }
        }
        return;
      }
      if (message && typeof message === "object" && "type" in message && message.type === "commentAck" && "id" in message && typeof message.id === "string") {
        await this.comments.acknowledge(attachment, message.id);
        return;
      }
      const status = message as DaemonMessage;
      if (status.type === "usage") {
        const usage = accountsFrom(status.accounts);
        const sent = Array.isArray(status.accounts) ? status.accounts.length : 0;
        const { firstReportsChanged, newSessions } = await this.saveUsage(attachment.machineKey, usage);
        // What was kept and dropped, so whether a daemon's accounts reach the dashboard shows in the logs.
        console.log(`usage from the machine with key ${attachment.machineKey} (${attachment.version ?? "version unknown"}): ${usage.length} accounts kept, ${sent - usage.length} dropped, `
          + `${newSessions} sessions not recorded before; ` + usage.map(describeUsage).join(", "));
        await this.invalidate(firstReportsChanged ? ["account_readings", "session_first_reports"] : ["account_readings"]);
        await this.broadcast();
        return;
      }
      if (status.type === "refinement") {
        const refinement = refinementFrom(status.refinement);
        if (refinement === undefined) return;
        const reported: MachineRefinement = { type: "refinement", machineKey: attachment.machineKey, reportedAt: Date.now(), refinement };
        await rows(this.env.DB, Query.upsert(machineRefinements,
          { machine_key: attachment.machineKey, refinement: JSON.stringify(refinement), reported_at: reported.reportedAt }, ["machine_key"],
          { refinement: Query.excluded(machineRefinements.refinement), reported_at: Query.excluded(machineRefinements.reported_at) }));
        // Only this machine's part changed, so dashboards get it alone, not a new snapshot.
        for (const ws of this.ctx.getWebSockets("dashboard")) send(ws, reported);
        return;
      }
      if (status.type === "slackBot") {
        const bot = slackBotFrom(status.bot);
        if (bot === undefined) return;
        ws.serializeAttachment({ ...attachment, slackBot: bot } satisfies DaemonAttachment);
        await this.broadcast();
        return;
      }
      if (status.type === "discordBot") {
        const bot = discordBotFrom(status.bot);
        if (bot === undefined) return;
        ws.serializeAttachment({ ...attachment, discordBot: bot } satisfies DaemonAttachment);
        await this.broadcast();
        return;
      }
      if (status.type !== "status") return;
      // A status with no activity keeps the folder's last one and when it was.
      const folder = Query.and(Query.eq(folders.machine_key, attachment.machineKey), Query.eq(folders.path, status.folder));
      const detail = status.detail ?? null;
      await rows(this.env.DB, status.activity === undefined || status.activity === null
        ? Query.update(folders, { state: status.state, detail }).pipe(Query.where(folder))
        : Query.update(folders, { state: status.state, detail, last_activity_at: Date.now(), last_activity: status.activity }).pipe(Query.where(folder)));
      await this.invalidate(["folders"]);
      await this.broadcast();
      return;
    }

    const change = message as DashboardMessage;
    if (change.type === "setFolder") {
      await rows(this.env.DB, Query.update(folders, { enabled: change.enabled ? 1 : 0 }).pipe(
        Query.where(Query.and(Query.eq(folders.machine_key, change.machineKey), Query.eq(folders.path, change.path)))));
      await this.invalidate(["folders"]);
      this.toDaemons(change.machineKey, { type: "prefs", folders: await prefsFor(this.env, change.machineKey) });
    } else if (change.type === "setSkill") {
      await this.setSkill(change.skill, change.synced);
      return;
    } else if (change.type === "setLimit") {
      // The daemon applies it and reports its limits again, which is what the dashboard then shows.
      this.toDaemons(change.machineKey, { type: "setLimit", workflow: change.workflow, limit: change.limit, value: change.value });
      return;
    } else if (change.type === "setSlackTokens") {
      if (typeof change.machineKey !== "string" || !change.machineKey) return;
      const reason = await forwardSlackTokens({ change, dashboard: ws, ctx: this.ctx, db: this.env.DB });
      if (reason) send(ws, { type: "slackTokensNotDelivered", machineKey: change.machineKey, reason } satisfies SlackTokensNotDelivered);
      return;
    } else if (change.type === "setDiscordBotToken") {
      // Passed straight to the machine's daemon and kept nowhere: not in D1, this object's storage or a log.
      const daemons = this.ctx.getWebSockets(`machine:${change.machineKey}`);
      const token = typeof change.token === "string" ? change.token.trim() : "";
      const refusal = !isDiscordBotToken(token) ? "that is not a Discord bot token: copy it from the Bot page of the application"
        : daemons.length === 0 ? "the machine is offline, so the token was not sent and nothing kept it: set it again once its daemon is running"
        // A daemon that takes tokens says which bot it has as it connects; one that never said would drop it.
        : !daemons.some((d) => (d.deserializeAttachment() as DaemonAttachment).discordBot !== undefined) ? "its daemon runs a version before 0.25.0, which takes no Discord bot token: it updates itself within minutes"
        : null;
      if (refusal !== null) {
        send(ws, { type: "discordBotTokenNotDelivered", machineKey: change.machineKey, reason: refusal } satisfies DiscordBotTokenNotDelivered);
        return;
      }
      this.toDaemons(change.machineKey, { type: "setDiscordBotToken", token });
      return;
    } else if (change.type === "renameMachine") {
      // Everything is stored under the machine's key, so a rename changes `machines` alone. The daemon is told the new ID,
      // which it names itself by from then on, the skill refinement worker's label included.
      const id = typeof change.id === "string" ? change.id.trim() : "";
      const { refused } = await renameMachine(this.env, { key: change.machineKey, id });
      if (refused !== undefined) {
        send(ws, { type: "machineRenameRefused", machineKey: change.machineKey, reason: refused } satisfies MachineRenameRefused);
        return;
      }
      this.toDaemons(change.machineKey, { type: "renamed", id });
      await this.invalidate(["machines"]);
      await this.broadcast();
      return;
    } else {
      return;
    }
    await this.broadcast();
  }

  /**
   * The machine's latest reading of each account, replacing the last one; a folder it no longer sends is
   * gone from the machine, so its row goes too. Each session it is the first to report is recorded as
   * first reported by it, which decides where a session copied to another machine counts (`groupAccounts`).
   *
   * Only sessions not yet recorded are sent to D1: a daemon reports every session of the last 30 days each time a
   * figure changes, and checking each against the table cost a row read per session per report.
   */
  private async saveUsage(machineKey: string, usage: ReadonlyArray<AccountUsage>): Promise<{ readonly firstReportsChanged: boolean; readonly newSessions: number }> {
    const now = Date.now();
    const { session_first_reports: recorded } = await this.tableRows(["session_first_reports"]);
    const known = new Set((recorded as { tool: AccountUsage["tool"]; session_id: string }[])
      .map((row) => sessionKey({ tool: row.tool, id: row.session_id })));
    const sessions = usage.flatMap((account) => account.local.state === "spend" || account.local.state === "tokens"
      ? account.local.sessions.map((session) => ({ tool: account.tool, id: session.id }))
      : []).filter((session) => !known.has(sessionKey(session)));
    // Several sessions to a statement, as many as D1's limit of 100 bound parameters takes at 4 a row.
    const firstReportRows = sessions.map((session) => ({ tool: session.tool, session_id: session.id, machine_key: machineKey, reported_at: now }));
    const firstReports = [
      ...chunks(firstReportRows, FIRST_REPORTS_PER_STATEMENT).map((chunk) => Query.insert(sessionFirstReports).pipe(
        Query.from(Query.values(chunk)), onConflictDoNothing(["tool", "session_id"]), Query.returning({ tool: sessionFirstReports.tool }))),
      // Past every tool's period, a session counts nowhere, so who reported it first no longer matters.
      Query.delete(sessionFirstReports).pipe(
        Query.where(Query.lt(sessionFirstReports.reported_at, now - SESSION_FIRST_REPORT_KEPT_MS)), Query.returning({ tool: sessionFirstReports.tool })),
    ];
    // At most `MAX_ACCOUNTS` homes, so the list of them fits in one statement.
    const homes = usage.map((account) => account.home);
    const changed = await batch(this.env.DB, [
      ...firstReports,
      isNonEmpty(homes)
        ? Query.delete(accountReadings).pipe(Query.where(Query.and(Query.eq(accountReadings.machine_key, machineKey), Query.notIn(accountReadings.home, ...homes))))
        : Query.delete(accountReadings).pipe(Query.where(Query.eq(accountReadings.machine_key, machineKey))),
      ...usage.map((account) => Query.upsert(accountReadings,
        { machine_key: machineKey, home: account.home, usage: JSON.stringify(account), reported_at: now }, ["machine_key", "home"],
        { usage: Query.excluded(accountReadings.usage), reported_at: Query.excluded(accountReadings.reported_at) })),
    ]);
    return { firstReportsChanged: changed.slice(0, firstReports.length).some((count) => count > 0), newSessions: sessions.length };
  }

  /** Every machine's last refinement report, as dashboards are sent them. */
  private async refinements(): Promise<ReadonlyArray<MachineRefinement>> {
    const reports = await rows(this.env.DB, Query.select({
      machine_key: machineRefinements.machine_key, refinement: machineRefinements.refinement, reported_at: machineRefinements.reported_at,
    }).pipe(Query.from(machineRefinements), Query.orderBy(machineRefinements.machine_key)));
    return reports.flatMap((row) => {
      const refinement = refinementFrom(JSON.parse(row.refinement));
      return refinement === undefined ? [] : [{ type: "refinement" as const, machineKey: row.machine_key, reportedAt: row.reported_at, refinement }];
    });
  }

  private connectedMachines(): Set<string> {
    return new Set(this.ctx.getWebSockets("daemon")
      .map((ws) => (ws.deserializeAttachment() as DaemonAttachment).machineKey));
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
    const attachment = ws.deserializeAttachment() as Attachment;
    if (attachment.kind === "daemon") {
      this.workflows.disconnected(attachment);
      const latest = Table.alias(deviceTokens, "latest");
      await rows(this.env.DB, Query.update(deviceTokens, { last_seen: Date.now() }).pipe(Query.where(Query.eq(deviceTokens.token_hash,
        Query.scalar(Query.select({ token_hash: latest.token_hash }).pipe(
          Query.from(latest), Query.where(Query.eq(latest.machine_key, attachment.machineKey)), Query.orderBy(latest.last_seen, "desc"), Query.limit(1)))))));
      await this.invalidate(["device_tokens"]);
    }
    await this.broadcast(ws);
  }

  private async invalidate(tables: ReadonlyArray<SnapshotTable>): Promise<void> {
    for (const table of tables) {
      delete this.cached[table];
      this.generations.set(table, (this.generations.get(table) ?? 0) + 1);
    }
    await this.ctx.storage.delete(tables.map(storageKey));
  }

  /**
   * The rows of each table named, from memory, else from this object's storage, else read from D1 in one batch. What
   * D1 returns is kept in both, so a hub woken from hibernation by a daemon's message reads D1 only for tables a write
   * has changed since.
   */
  private async tableRows<T extends SnapshotTable>(tables: ReadonlyArray<T>): Promise<Pick<TableRows, T>> {
    const started = new Map(tables.map((table) => [table, this.generations.get(table) ?? 0]));
    const rows: Partial<TableRows> = {};
    const notInMemory: T[] = [];
    for (const table of tables) {
      const held = this.cached[table];
      if (held === undefined) notInMemory.push(table);
      else rows[table] = held;
    }
    const stored = notInMemory.length === 0 ? new Map<string, ReadonlyArray<unknown>>()
      : await this.ctx.storage.get<ReadonlyArray<unknown>>(notInMemory.map(storageKey));
    const missing: T[] = [];
    for (const table of notInMemory) {
      const held = stored.get(storageKey(table));
      if (held === undefined) {
        missing.push(table);
        continue;
      }
      rows[table] = held;
      if (this.generations.get(table) === started.get(table)) this.cached[table] = held;
    }
    if (missing.length > 0) {
      const results = await Promise.all(missing.map((table) => readSnapshotTable(this.env, table)));
      // Which tables a wake or write cost, so what this cache saves shows in the logs.
      console.log(`snapshot tables read from D1: ${missing.map((table, index) => `${table} (${results[index]?.length ?? "?"} rows returned)`).join(", ")}`);
      const kept: Record<string, ReadonlyArray<unknown>> = {};
      missing.forEach((table, index) => {
        const read = results[index] ?? [];
        rows[table] = read;
        // A table written while it was being read is used once but not kept.
        if (this.generations.get(table) !== started.get(table)) return;
        this.cached[table] = read;
        kept[storageKey(table)] = read;
      });
      try {
        if (Object.keys(kept).length > 0) await this.ctx.storage.put(kept);
      } catch (cause) {
        // Over the 8 MB a stored value may hold: kept in memory only, so it is read from D1 again after the next wake.
        console.error(`could not store the snapshot cache: ${cause instanceof Error ? cause.message : String(cause)}`);
      }
    }
    return rows as Pick<TableRows, T>;
  }

  private toDaemons(machineKey: string | undefined, message: HubToDaemon): void {
    for (const ws of this.ctx.getWebSockets(machineKey === undefined ? "daemon" : `machine:${machineKey}`)) send(ws, message);
  }

  /** `closing` is excluded: during its close handler a socket can still be listed. */
  private async broadcast(closing?: WebSocket): Promise<void> {
    const dashboards = this.ctx.getWebSockets("dashboard").filter((ws) => ws !== closing);
    if (dashboards.length === 0) return;
    const snapshot = await this.snapshot(closing);
    for (const ws of dashboards) send(ws, snapshot);
  }

  private async snapshot(closing?: WebSocket): Promise<Snapshot> {
    // Each online machine with what its daemon reported on its connection.
    const online = new Map(
      this.ctx.getWebSockets("daemon")
        .filter((ws) => ws !== closing && ws.readyState === WebSocket.OPEN)
        .map((ws) => ws.deserializeAttachment() as DaemonAttachment)
        .map((attachment) => [attachment.machineKey, {
          ...attachment, ...slackTarget({ ctx: this.ctx, machineKey: attachment.machineKey, closing }),
        }] as const),
    );
    const { device_tokens: tokens, folders, skills, files, machines: machineRows, synced_skills: list, account_readings: readings, session_first_reports: sessionFirstReports } = await this.tableRows(SNAPSHOT_TABLES);
    // Checked again on the way out: a row from a daemon before 0.7.0 holds counts rather than sessions, and is left out.
    const accountReadings: MachineAccountReading[] = (readings as { machine_key: string; usage: string; reported_at: number }[])
      .flatMap((row) => accountsFrom([JSON.parse(row.usage)]).map((usage) => ({ machineKey: row.machine_key, reportedAt: row.reported_at, usage })));
    const firstReports = new Map((sessionFirstReports as { tool: AccountUsage["tool"]; session_id: string; machine_key: string }[])
      .map((row) => [sessionKey({ tool: row.tool, id: row.session_id }), row.machine_key] as const));
    const syncedList = (list as { skill: string }[]).map((row) => row.skill);
    const onList = new Set(syncedList);
    const ids = machineIds(machineRows);

    const lastSeen = new Map((tokens as { machine_key: string; last_seen: number | null }[])
      .map((row) => [row.machine_key, row.last_seen]));
    const folderRows = folders as FolderRow[];
    const skillRows = skills as SkillRow[];
    // A machine shows while it has a sign-in, folders or readings; every table references `machines`, so each has an ID.
    const machineKeys = [...new Set([
      ...lastSeen.keys(), ...folderRows.map((row) => row.machine_key), ...accountReadings.map((row) => row.machineKey), ...online.keys(),
    ])].filter((key) => ids.has(key)).sort((a, b) => (ids.get(a) ?? "\uffff").localeCompare(ids.get(b) ?? "\uffff"));

    const machines: MachineView[] = machineKeys.map((key) => ({
      key,
      id: ids.get(key) ?? null,
      online: online.has(key),
      daemonVersion: online.get(key)?.version ?? null,
      discordBot: online.get(key)?.discordBot ?? null,
      slackBot: online.get(key)?.slackBot ?? null,
      slackConnection: online.get(key)?.slackConnection,
      lastSeen: lastSeen.get(key) ?? null,
      folders: folderRows.filter((row) => row.machine_key === key).map((row) => ({
        path: row.path,
        enabled: row.enabled === 1,
        state: row.state,
        detail: row.detail,
        lastActivityAt: row.last_activity_at,
        lastActivity: row.last_activity,
        skills: folderSkills(skillRows.filter((skill) => skill.machine_key === key && skill.folder === row.path), syncedList, onList),
      })),
    }));

    const synced = new Map<string, SyncedSkill["files"][number][]>();
    for (const row of files as { path: string; hash: string; updated_by_key: string; edited_at: number }[]) {
      const name = skillOf(row.path);
      synced.set(name, [...(synced.get(name) ?? []), { path: row.path, hash: row.hash, updatedByKey: row.updated_by_key, editedAt: row.edited_at }]);
    }
    return {
      type: "snapshot",
      version: this.env.CF_VERSION_METADATA.id,
      publishedVersion: await this.publishedVersion(),
      machineIds: Object.fromEntries(ids),
      skills: syncedList.map((name) => ({ name, files: synced.get(name) ?? [] })),
      machines,
      accounts: groupAccounts(accountReadings, firstReports),
    };
  }

  /** npm's `latest`. A failed lookup keeps the last answer it had. */
  private async publishedVersion(): Promise<string | null> {
    if (Date.now() < this.published.nextCheckAt) return this.published.version;
    try {
      const response = await fetch(DIST_TAGS_URL, { signal: AbortSignal.timeout(3_000) });
      if (!response.ok) throw new Error(`${response.status}`);
      const latest = (await response.json() as Record<string, unknown>)["latest"];
      this.published = { version: typeof latest === "string" ? latest : null, nextCheckAt: Date.now() + PUBLISHED_TTL_MS };
    } catch {
      this.published = { ...this.published, nextCheckAt: Date.now() + PUBLISHED_RETRY_MS };
    }
    return this.published.version;
  }
}

/** One account in the log: its limits, and why a figure is missing or old, so a gap on the page can be traced. */
function describeUsage(account: AccountUsage): string {
  const { limits, local } = account;
  const limitsText = limits.state === "reading"
    ? `limits ${limits.source}${limits.cliFailure === undefined ? "" : ` (${limits.cliFailure})`}`
    : `limits ${limits.state} (${limits.reason})`;
  const who = account.identity === null ? "unidentified" : account.identity.email;
  return `${account.tool} ${account.home} ${who} ${limitsText} local ${local.state}${local.state === "unknown" ? ` (${local.reason})` : ""}`;
}

/**
 * A daemon's refinement report, if it has the shape the dashboard reads: a state, and for a running workflow its page data
 * and each workflow's figures. They are only displayed, and rendered as text, so their inside is not checked field by field.
 */
function refinementFrom(value: unknown): Refinement | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const r = value as { state?: unknown; reason?: unknown; data?: unknown };
  if (r.state === "notRunning" && typeof r.reason === "string") return { state: "notRunning", reason: r.reason.slice(0, 500) };
  if (r.state !== "running") return undefined;
  const d = r.data as { view?: unknown; runsNow?: unknown; figures?: unknown; cpu?: unknown } | null | undefined;
  if (typeof d !== "object" || d === null || typeof d.view !== "object" || d.view === null || !Array.isArray(d.runsNow)
    || typeof d.figures !== "object" || d.figures === null || typeof d.cpu !== "object" || d.cpu === null) return undefined;
  return { state: "running", data: r.data as Extract<Refinement, { state: "running" }>["data"] };
}

/** A daemon's Discord bot report, if it has the shape the dashboard reads; an application id is digits, as an invite link needs. */
function discordBotFrom(value: unknown): DiscordBot | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const b = value as { state?: unknown; name?: unknown; applicationId?: unknown; reason?: unknown };
  if (b.state === "none") return { state: "none" };
  if (b.state === "invalid" && typeof b.reason === "string") return { state: "invalid", reason: b.reason.slice(0, 500) };
  if (b.state === "valid" && typeof b.name === "string" && typeof b.applicationId === "string" && /^\d{1,20}$/.test(b.applicationId)) {
    return { state: "valid", name: b.name.slice(0, 100), applicationId: b.applicationId };
  }
  return undefined;
}

/**
 * One workflow's figures as the machine with ID `machineId` last reported them: what `WorkflowsDashboard` reads from its
 * `figuresUrl` when that workflow is opened. The page names machines by ID only. None when no machine has that ID, it has
 * no report, or its workflow is not running or not of that name.
 */
export async function refinementFigures(env: Env, machineId: string, workflow: string): Promise<object | undefined> {
  const row = await firstRow(env.DB, Query.select({ refinement: machineRefinements.refinement }).pipe(
    Query.from(machineRefinements),
    Query.innerJoin(machines, Query.eq(machines.key, machineRefinements.machine_key)),
    Query.where(Query.and(Query.eq(machines.id, machineId), Query.eq(machines.needs_id, 0)))));
  if (row === undefined) return undefined;
  const refinement = refinementFrom(JSON.parse(row.refinement));
  return refinement?.state === "running" && Object.hasOwn(refinement.data.figures, workflow) ? refinement.data.figures[workflow] : undefined;
}

/** Each machine's ID by its key, from the `machines` snapshot table; null for a machine with no ID. */
const machineIds = (rows: ReadonlyArray<unknown>): Map<string, string | null> =>
  new Map((rows as { key: string; id: string | null }[]).map((row) => [row.key, row.id]));

function send(ws: WebSocket, message: unknown): void {
  try {
    ws.send(JSON.stringify(message));
  } catch {
    // A socket that closed mid-broadcast; its close handler sends the next snapshot.
  }
}

/** A folder's skills on disk, plus each listed skill it does not have yet, which its daemon will pull. */
function folderSkills(rows: ReadonlyArray<SkillRow>, list: ReadonlyArray<string>, onList: ReadonlySet<string>): SkillView[] {
  const local = new Set(rows.map((row) => row.skill));
  return [
    ...rows.map((row) => ({ name: row.skill, synced: onList.has(row.skill), local: true, files: parseFiles(row.files) })),
    ...list.filter((skill) => !local.has(skill)).map((skill) => ({ name: skill, synced: true, local: false, files: [] })),
  ].sort((a, b) => a.name.localeCompare(b.name));
}

/** Daemons before 0.2.1 reported bare paths; a row from one shows without a hash until it re-registers. */
function parseFiles(json: string): FileHash[] {
  return (JSON.parse(json) as (string | FileHash)[])
    .map((file) => (typeof file === "string" ? { path: file, hash: "" } : file));
}

/** `list` in runs of `size`, the last one shorter. */
const chunks = <A>(list: ReadonlyArray<A>, size: number): Array<[A, ...A[]]> => {
  const runs: Array<[A, ...A[]]> = [];
  for (let start = 0; start < list.length; start += size) runs.push(list.slice(start, start + size) as [A, ...A[]]);
  return runs;
};

const isNonEmpty = <A>(list: A[]): list is [A, ...A[]] => list.length > 0;
