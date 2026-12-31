import { D1Client } from "@effect/sql-d1";
import { SqliteClient } from "@effect/sql-sqlite-do";
import { Cause, Effect, Exit } from "effect";
import { Column, PrimaryKey, Query, Table } from "effect-qb";
import { Executor, Query as SqliteQuery, Renderer } from "effect-qb/sqlite";

/**
 * The service's D1 tables, as `migrations/` builds them. Each statement the service runs is an effect-qb plan over these,
 * executed by effect-qb's SQLite executor on @effect/sql-d1. The migrations stay the only place SQL is written by hand.
 * A column with a DEFAULT in the migrations declares the same default, so an insert may leave it out as the SQL did.
 */

export const files = Table.make("files", {
  path: Column.text().pipe(Column.primaryKey),
  hash: Column.text().pipe(Column.nullable),
  seq: Column.int(),
  updated_at: Column.int(),
  updated_by_key: Column.text(),
  edited_at: Column.int().pipe(Column.default(Query.literal(0))),
});

export const credentials = Table.make("credentials", {
  credential_id: Column.text().pipe(Column.primaryKey),
  public_key: Column.text(),
  counter: Column.int(),
  created_at: Column.int(),
});

export const challenges = Table.make("challenges", {
  challenge: Column.text().pipe(Column.primaryKey),
  purpose: Column.text(),
  expires_at: Column.int(),
});

export const deviceTokens = Table.make("device_tokens", {
  token_hash: Column.text().pipe(Column.primaryKey),
  machine_key: Column.text(),
  created_at: Column.int(),
  last_seen: Column.int().pipe(Column.nullable),
});

const foldersColumns = Table.make("folders", {
  machine_key: Column.text(),
  path: Column.text(),
  enabled: Column.int().pipe(Column.default(Query.literal(0))),
  detected_at: Column.int(),
  state: Column.text().pipe(Column.default(Query.literal("idle"))),
  detail: Column.text().pipe(Column.nullable),
  last_activity_at: Column.int().pipe(Column.nullable),
  last_activity: Column.text().pipe(Column.nullable),
});
export const folders = PrimaryKey.make(foldersColumns, [foldersColumns.columns.machine_key, foldersColumns.columns.path]);

export const sessions = Table.make("sessions", {
  token_hash: Column.text().pipe(Column.primaryKey),
  created_at: Column.int(),
  expires_at: Column.int(),
});

export const syncedSkills = Table.make("synced_skills", {
  skill: Column.text().pipe(Column.primaryKey),
  added_at: Column.int(),
  deleted_at: Column.int().pipe(Column.nullable),
});

const skillsColumns = Table.make("skills", {
  machine_key: Column.text(),
  folder: Column.text(),
  skill: Column.text(),
  files: Column.text().pipe(Column.default(Query.literal("[]"))),
});
export const skills = PrimaryKey.make(skillsColumns, [skillsColumns.columns.machine_key, skillsColumns.columns.folder, skillsColumns.columns.skill]);

export const machines = Table.make("machines", {
  key: Column.text().pipe(Column.primaryKey),
  id: Column.text().pipe(Column.unique),
  created_at: Column.int(),
  needs_id: Column.int().pipe(Column.default(Query.literal(0))),
});

/**
 * `machines` once more, with `key` declared as a plain column: effect-qb never updates a primary key, and moving a
 * machine to the key it proved is the one update that must (its references follow by ON UPDATE CASCADE).
 */
export const machineKeys = Table.make("machines", {
  key: Column.text(),
});

const accountReadingsColumns = Table.make("account_readings", {
  machine_key: Column.text(),
  home: Column.text(),
  usage: Column.text(),
  reported_at: Column.int(),
});
export const accountReadings = PrimaryKey.make(accountReadingsColumns, [accountReadingsColumns.columns.machine_key, accountReadingsColumns.columns.home]);

const sessionFirstReportsColumns = Table.make("session_first_reports", {
  tool: Column.text(),
  session_id: Column.text(),
  machine_key: Column.text(),
  reported_at: Column.int(),
});
export const sessionFirstReports = PrimaryKey.make(sessionFirstReportsColumns, [sessionFirstReportsColumns.columns.tool, sessionFirstReportsColumns.columns.session_id]);

export const signInRequests = Table.make("sign_in_requests", {
  request_id: Column.text().pipe(Column.primaryKey),
  claim_hash: Column.text().pipe(Column.unique),
  machine_key: Column.text(),
  machine_id: Column.text(),
  approved_at: Column.int().pipe(Column.nullable),
  expires_at: Column.int(),
});

export const machineRefinements = Table.make("machine_refinements", {
  machine_key: Column.text().pipe(Column.primaryKey),
  refinement: Column.text(),
  reported_at: Column.int(),
});

export const mcpClients = Table.make("mcp_clients", {
  id: Column.text().pipe(Column.primaryKey),
  token_hash: Column.text().pipe(Column.unique),
  name: Column.text(),
  access: Column.text(),
  created_at: Column.int(),
});

const mcpClientWorkflowsColumns = Table.make("mcp_client_workflows", {
  client_id: Column.text(),
  machine_key: Column.text(),
  workflow: Column.text(),
  device_hash: Column.text(),
});
export const mcpClientWorkflows = PrimaryKey.make(mcpClientWorkflowsColumns, [mcpClientWorkflowsColumns.columns.client_id, mcpClientWorkflowsColumns.columns.machine_key, mcpClientWorkflowsColumns.columns.workflow]);

export const sessionChallenges = Table.make("session_challenges", {
  challenge_hash: Column.text().pipe(Column.primaryKey),
  token_hash: Column.text(),
  expires_at: Column.int(),
});

export const machineSessions = Table.make("machine_sessions", {
  session_hash: Column.text().pipe(Column.primaryKey),
  token_hash: Column.text(),
  created_at: Column.int(),
  ended_at: Column.int().pipe(Column.nullable),
});

/** The latest commit of each skills repository, as daemons reported it (`skills-repository.ts`). */
export const skillsRepositoryHeads = Table.make("skills_repository_heads", {
  repository: Column.text().pipe(Column.primaryKey),
  sha: Column.text(),
  reported_at: Column.int(),
  reported_by_key: Column.text(),
});

/*
 * The hub's own tables, in its Durable Object's SQLite storage. The hub creates them as it starts, from these
 * declarations (`Query.createTable`), since a Durable Object has no migrations.
 */

/** Kept apart from the MCP catalogue. Diagrams are for the signed-in dashboard alone. */
export const workflowDiagrams = Table.make("workflow_diagrams", {
  connection: Column.text().pipe(Column.primaryKey),
  graphs: Column.text(),
});

/** Each open daemon connection's workflow catalogue (`WorkflowHub`). */
export const workflowCatalogs = Table.make("workflow_catalogs", {
  connection: Column.text().pipe(Column.primaryKey),
  entries: Column.text(),
});

/** Each comment event to deliver, and each delivered one's id for a week after, so a replay is not delivered twice (`CommentDelivery`). */
export const commentEvents = Table.make("comment_events", {
  id: Column.text().pipe(Column.primaryKey),
  scope: Column.text(),
  event: Column.text().pipe(Column.nullable),
  sent_to: Column.text().pipe(Column.nullable),
  last_activity: Column.int(),
});

/** `comment_events` with SQLite's own `rowid`, for reading events in the order they were stored. Never created. */
export const commentEventsByRow = Table.make("comment_events", {
  rowid: Column.int(),
  id: Column.text(),
  scope: Column.text(),
  event: Column.text().pipe(Column.nullable),
  last_activity: Column.int(),
});

const executor = Executor.make();
const renderer = Renderer.make();

/** A plan the SQLite executor accepts. */
type Plan = Query.QueryPlan<any, any, any, any, any, any, any, any, any, any>;
type Rows<P extends Plan> = Query.ResultRows<P>;
/** `P` if SQLite can run it, else effect-qb's error naming why; for a list of plans, checked one by one. */
type SqlitePlan<P> = P extends Plan ? Query.DialectCompatiblePlan<P, "sqlite"> : never;

/**
 * Runs `effect` to a Promise for the service's Promise-based handlers, failing with an `Error` that carries the
 * database's own message ("UNIQUE constraint failed: machines.id"), as D1's own API threw.
 */
async function settle<A>(effect: Effect.Effect<A, unknown>): Promise<A> {
  const exit = await Effect.runPromiseExit(effect);
  if (Exit.isSuccess(exit)) return exit.value;
  throw failureOf(Cause.squash(exit.cause));
}

/**
 * An `Error` with the database's own message. effect/sql wraps what D1 or SQLite threw as an `SqlError` whose `reason`
 * holds it as `cause` ("Failed to execute batch" → "UNIQUE constraint failed: machines.id"), so this follows `reason`
 * and `cause` down to the innermost failure and takes its message.
 */
function failureOf(failure: unknown): Error {
  let innermost = failure;
  for (let depth = 0; depth < 10; depth++) {
    if (typeof innermost !== "object" || innermost === null) break;
    const next = "reason" in innermost && innermost.reason !== undefined ? innermost.reason
      : "cause" in innermost && innermost.cause !== undefined ? innermost.cause : undefined;
    if (next === undefined || next === innermost) break;
    innermost = next;
  }
  const message = typeof innermost === "object" && innermost !== null && "message" in innermost ? String(innermost.message) : String(innermost);
  return new Error(message, { cause: failure });
}

const onD1 = <A, E>(db: D1Database, effect: Effect.Effect<A, E, D1Client.D1Client>) =>
  settle(Effect.provide(effect, D1Client.layer({ db })));

/** The rows `plan` reads (or returns) on D1. */
export const rows = <P extends Plan>(db: D1Database, plan: Query.DialectCompatiblePlan<P, "sqlite">): Promise<Rows<P>> =>
  onD1(db, executor.execute(plan) as Effect.Effect<Rows<P>, unknown, D1Client.D1Client>);

/** The first row `plan` reads (or returns) on D1, or undefined. */
export const firstRow = async <P extends Plan>(db: D1Database, plan: Query.DialectCompatiblePlan<P, "sqlite">): Promise<Rows<P>[number] | undefined> =>
  (await rows<P>(db, plan))[0];

/**
 * Runs `plans` on D1 as one batch, which D1 applies atomically: all of them or none. Returns how many rows each returned,
 * so a plan with `Query.returning` reports how many rows it changed.
 */
export const batch = <const Plans extends ReadonlyArray<Plan>>(db: D1Database, plans: { readonly [K in keyof Plans]: SqlitePlan<Plans[K]> }): Promise<ReadonlyArray<number>> =>
  onD1(db, Effect.gen(function* () {
    const client = yield* D1Client.D1Client;
    const results = yield* client.batch(plans.map((plan) => {
      const rendered = renderer.render(plan);
      return client.unsafe(rendered.sql, [...rendered.params]);
    }));
    return results.map((result) => result.length);
  }));

/**
 * `ON CONFLICT (columns) DO NOTHING` on an insert. effect-qb 0.26.1 builds it (`Query.onConflict(columns)`), but types the
 * result with no dialect when no update is given, so the SQLite executor refuses it; the insert keeps its own type here.
 * For an insert of one row, `Query.upsert(table, row, columns)` says the same and needs nothing of this.
 */
export const onConflictDoNothing = (columns: readonly [string, ...string[]]) =>
  <P extends Plan>(plan: P): P => (SqliteQuery.onConflict as (target: readonly string[]) => (plan: P) => P)(columns)(plan);

/** The SQL `plan` renders to: what the hub keys its stored snapshot of a table by. */
export const sqlOf = <P extends Plan>(plan: Query.DialectCompatiblePlan<P, "sqlite">): string => renderer.render(plan).sql;

/**
 * The rows `plan` reads (or returns) in a Durable Object's own SQLite storage. Synchronous, as that storage is, so a
 * Durable Object's statements keep running without an await between them.
 */
export const storageRows = <P extends Plan>(sql: SqlStorage, plan: Query.DialectCompatiblePlan<P, "sqlite">): Rows<P> => {
  const exit = Effect.runSyncExit(Effect.provide(executor.execute(plan), SqliteClient.layer({ db: sql })));
  if (Exit.isSuccess(exit)) return exit.value as Rows<P>;
  throw failureOf(Cause.squash(exit.cause));
};
