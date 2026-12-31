import { Database, type SQLQueryBindings } from "bun:sqlite";
import { readdirSync, readFileSync } from "node:fs";

const MIGRATIONS = new URL("../migrations/", import.meta.url);

/**
 * The service's database in memory, built as `wrangler d1 migrations apply` builds it: every migration in
 * `migrations/`, in order, each in one transaction, with foreign keys enforced, as D1 enforces them.
 * `before` runs SQL just before the named migration, so a test can hold rows in the shape the earlier ones left.
 */
export function migratedDatabase(input: { readonly before?: { readonly migration: string; readonly sql: string } } = {}): Database {
  const db = new Database(":memory:");
  db.run("PRAGMA foreign_keys = ON");
  for (const file of readdirSync(MIGRATIONS).filter((name) => name.endsWith(".sql")).sort()) {
    if (input.before?.migration === file) db.run(input.before.sql);
    const sql = readFileSync(new URL(file, MIGRATIONS), "utf8");
    db.transaction(() => db.run(sql))();
  }
  return db;
}

type Result = { readonly results: unknown[]; readonly meta: { readonly changes: number } };

/** A statement the service ran, with how many rows it changed: what a test counts to see what a request costs. */
export interface ExecutedStatement {
  readonly sql: string;
  readonly changes: number;
}

/** One statement, with its bound values. */
class Statement {
  constructor(
    private readonly db: Database, private readonly sql: string, private readonly values: SQLQueryBindings[] = [],
    private readonly onExecuted?: (statement: ExecutedStatement) => void,
  ) {}

  bind(...values: SQLQueryBindings[]): Statement {
    return new Statement(this.db, this.sql, values, this.onExecuted);
  }

  /** Its rows, and how many rows it changed, as D1 reports a statement. */
  execute(): Result {
    const before = this.total();
    const results = this.db.query(this.sql).all(...this.values);
    const changes = this.total() - before;
    this.onExecuted?.({ sql: this.sql, changes });
    return { results, meta: { changes } };
  }

  async run(): Promise<Result> { return this.execute(); }
  async all<T>(): Promise<{ results: T[]; meta: { changes: number } }> { return this.execute() as { results: T[]; meta: { changes: number } }; }
  async first<T>(): Promise<T | null> { return (this.execute().results[0] as T | undefined) ?? null; }

  private total(): number {
    return (this.db.query("SELECT total_changes() AS n").get() as { n: number }).n;
  }
}

/**
 * The part of a Durable Object's `storage.sql` the service uses, over `db`: `exec` with its rows as arrays (`raw`) and
 * their column names, which @effect/sql-sqlite-do reads, and as objects (`toArray`).
 */
export function storageSql(db: Database) {
  return {
    exec: (sql: string, ...params: SQLQueryBindings[]) => {
      const query = db.query(sql);
      const rows = (query.values(...params) ?? []) as unknown[][];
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
 * `onExecuted` is told of every statement run.
 */
export function d1(db: Database, onExecuted?: (statement: ExecutedStatement) => void) {
  return {
    prepare: (sql: string) => new Statement(db, sql, [], onExecuted),
    batch: async (statements: ReadonlyArray<Statement>): Promise<Result[]> =>
      db.transaction(() => statements.map((statement) => statement.execute()))(),
  };
}
