import { Database, type SQLQueryBindings } from "bun:sqlite";
import { Option, Predicate, Schema } from "effect";
import { readdirSync, readFileSync } from "node:fs";

const MIGRATIONS = new URL("../migrations/", import.meta.url);

export interface MigrationHook {
  readonly migration: string;
  readonly sql: string;
}

/** A statement the service ran, with how many rows it changed: what a test counts to see what a request costs. */
export interface ExecutedStatement {
  readonly sql: string;
  readonly changes: number;
}

/**
 * The service's database in memory, built as `wrangler d1 migrations apply` builds it: every migration in
 * `migrations/`, in order, each in one transaction, with foreign keys enforced, as D1 enforces them.
 * `maybeBefore` runs SQL just before the named migration, so a test can hold rows in the shape the earlier ones left.
 */
export function migratedDatabase(input: { readonly maybeBefore: Option.Option<MigrationHook> } = { maybeBefore: Option.none() }): Database {
  const db = new Database(":memory:");
  db.run("PRAGMA foreign_keys = ON");
  for (const file of readdirSync(MIGRATIONS)
    .filter((name) => name.endsWith(".sql"))
    .sort()) {
    if (Option.isSome(input.maybeBefore) && input.maybeBefore.value.migration === file) {
      db.run(input.maybeBefore.value.sql);
    }
    const sql = readFileSync(new URL(file, MIGRATIONS), "utf8");
    db.transaction(() => db.run(sql))();
  }
  return db;
}

const TotalChangesSchema = Schema.Struct({ n: Schema.Number });
const encodeNullBindingList = Schema.encodeSync(Schema.Array(Schema.OptionFromNullOr(Schema.String)));

function toBindings(values: ReadonlyArray<unknown>): Array<SQLQueryBindings> {
  const bindings: Array<SQLQueryBindings> = [];
  for (const value of values) {
    if (typeof value === "string" || typeof value === "number" || typeof value === "boolean" || typeof value === "bigint" || value instanceof Uint8Array) {
      bindings.push(value);
    } else {
      bindings.push(...encodeNullBindingList([Option.none()]));
    }
  }
  return bindings;
}

function makeMeta(changes: number): D1Meta & Record<string, unknown> {
  return {
    duration: 0,
    size_after: 0,
    rows_read: 0,
    rows_written: changes,
    last_row_id: 0,
    changed_db: changes > 0,
    changes,
  };
}

interface FakeStatement extends D1PreparedStatement {
  readonly execute: () => D1Result<Record<string, unknown>>;
}

const statementExecutions = new WeakMap<D1PreparedStatement, () => D1Result<Record<string, unknown>>>();

function makeStatement(
  db: Database,
  sql: string,
  values: ReadonlyArray<SQLQueryBindings> = [],
  maybeOnExecuted: Option.Option<(statement: ExecutedStatement) => void> = Option.none(),
): FakeStatement {
  const total = (): number => Schema.decodeUnknownSync(TotalChangesSchema)(db.query("SELECT total_changes() AS n").get()).n;
  const execute = (): D1Result<Record<string, unknown>> => {
    const before = total();
    const rawResults: unknown[] = db.query(sql).all(...values);
    const changes = total() - before;
    if (Option.isSome(maybeOnExecuted)) maybeOnExecuted.value({ sql, changes });
    const results: Array<Record<string, unknown>> = rawResults.map((row) => (Predicate.isObject(row) ? { ...row } : {}));
    return { results, success: true, meta: makeMeta(changes) };
  };
  const statement: FakeStatement = {
    execute,
    bind: (...nextValues) => makeStatement(db, sql, toBindings(nextValues), maybeOnExecuted),
    run: async () => JSON.parse(JSON.stringify(execute())),
    all: async () => JSON.parse(JSON.stringify(execute())),
    first: async (...args: ReadonlyArray<string>) => {
      const result = execute();
      const maybeRow = Option.fromUndefinedOr(result.results[0]);
      if (Option.isNone(maybeRow)) return JSON.parse("null");
      const maybeCol = Option.fromUndefinedOr(args[0]);
      if (Option.isSome(maybeCol)) {
        const row = maybeRow.value;
        return maybeCol.value in row ? JSON.parse(JSON.stringify(row[maybeCol.value])) : JSON.parse("null");
      }
      return JSON.parse(JSON.stringify(maybeRow.value));
    },
    raw: async (options) => {
      const query = db.query(sql);
      const rawRows: unknown[][] = query.values(...values);
      const includeNames = Option.exists(Option.fromUndefinedOr(options), (opts) => Option.contains(Option.fromUndefinedOr(opts.columnNames), true));
      return JSON.parse(JSON.stringify(includeNames ? [query.columnNames, ...rawRows] : rawRows));
    },
  };
  statementExecutions.set(statement, execute);
  return statement;
}

/**
 * The part of a Durable Object's `storage.sql` the service uses, over `db`: `exec` with its rows as arrays (`raw`) and
 * their column names, which @effect/sql-sqlite-do reads, and as objects (`toArray`).
 */
export function storageSql(db: Database) {
  return {
    exec: (sql: string, ...params: SQLQueryBindings[]) => {
      const query = db.query(sql);
      const rows: ReadonlyArray<ReadonlyArray<unknown>> = query.values(...params);
      const columnNames = query.columnNames;
      return {
        columnNames,
        raw: () => rows[Symbol.iterator](),
        toArray: () => rows.map((row) => Object.fromEntries(columnNames.map((name, index) => [name, row[index]]))),
      };
    },
  };
}

/**
 * The part of D1's API the service uses, over `db`. A batch runs in one transaction and rolls back whole, as D1's does.
 * `maybeOnExecuted` is told of every statement run.
 */
export function d1(db: Database, maybeOnExecuted: Option.Option<(statement: ExecutedStatement) => void> = Option.none()): D1Database {
  const database: D1Database = {
    prepare: (sql: string) => makeStatement(db, sql, [], maybeOnExecuted),
    batch: async (statements) =>
      db.transaction(() =>
        statements.map((statement) => {
          const maybeExec = Option.fromUndefinedOr(statementExecutions.get(statement));
          if (Option.isNone(maybeExec)) throw new Error("Expected Statement created by d1()");
          return JSON.parse(JSON.stringify(maybeExec.value()));
        }),
      )(),
    exec: async (query: string) => {
      db.run(query);
      return { count: 1, duration: 0 };
    },
    dump: async () => new ArrayBuffer(0),
    withSession: () => ({
      prepare: (sql: string) => database.prepare(sql),
      batch: (statements) => database.batch(statements),
      getBookmark: () => JSON.parse("null"),
    }),
  };
  return database;
}
