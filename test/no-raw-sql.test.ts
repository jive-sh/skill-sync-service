import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import ts from "typescript";

/**
 * Every statement the service runs is an effect-qb plan (`src/database.ts`); only `migrations/` holds SQL written by
 * hand. This fails on any way back to hand-written SQL in `src/`: a `.prepare(` call, a `.batch(` or `.exec(` on a
 * database binding (`DB`, `db`, `sql`), or a string or template literal that reads as a SQL statement.
 */

const root = join(import.meta.dir, "..", "src");
const SQL_STATEMENT =
  /\bselect\b[\s\S]*\bfrom\b|\binsert\s+(or\s+\w+\s+)?into\b|\bupdate\s+["\w]+\s+set\b|\bdelete\s+from\b|\bcreate\s+(unique\s+)?(table|index)\b|\breplace\s+into\b/i;
const DATABASE_RECEIVER = /(^|\.)(DB|db|sql)$/;

const sourceFiles = (directory: string): string[] =>
  readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return entry.name === "migrations" ? [] : sourceFiles(path);
    return /\.(ts|tsx)$/.test(entry.name) ? [path] : [];
  });

/** Each place in `path` that runs or spells out SQL by hand, as "file:line: what". */
function rawSql(path: string, text: string): string[] {
  const file = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, path.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const found: string[] = [];
  const report = (node: ts.Node, what: string) =>
    found.push(`${relative(join(root, ".."), path)}:${file.getLineAndCharacterOfPosition(node.getStart()).line + 1}: ${what}`);
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      const method = node.expression.name.text;
      const receiver = node.expression.expression.getText(file);
      if (method === "prepare") report(node, `.prepare( on ${receiver}`);
      if ((method === "batch" || method === "exec") && DATABASE_RECEIVER.test(receiver)) report(node, `.${method}( on ${receiver}`);
    }
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
      if (SQL_STATEMENT.test(node.text)) report(node, `SQL in a string: ${JSON.stringify(node.text.slice(0, 80))}`);
    } else if (ts.isTemplateExpression(node)) {
      const literal = [node.head.text, ...node.templateSpans.map((span) => span.literal.text)].join(" ");
      if (SQL_STATEMENT.test(literal)) report(node, `SQL in a template: ${JSON.stringify(literal.slice(0, 80))}`);
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return found;
}

test("src/ runs no SQL written by hand: every statement is an effect-qb plan", () => {
  const found = sourceFiles(root).flatMap((path) => rawSql(path, readFileSync(path, "utf8")));
  expect(found).toEqual([]);
});

test("the check catches each way back to hand-written SQL", () => {
  const caught = (text: string) => rawSql(join(root, "example.ts"), text).length;
  expect(caught('env.DB.prepare("SELECT 1").first();')).toBe(1);
  expect(caught("await env.DB.batch([]);")).toBe(1);
  expect(caught("db.batch(statements);")).toBe(1);
  expect(caught('this.ctx.storage.sql.exec("x");')).toBe(1);
  expect(caught("const q = `DELETE FROM files WHERE path = ${path}`;")).toBe(1);
  expect(caught('const q = "insert or ignore into comment_events values (?)";')).toBe(1);
  expect(caught('const q = "CREATE INDEX IF NOT EXISTS i ON t(a)";')).toBe(1);
  // Not SQL: an HTTP method, a regular expression's exec, and the effect-qb D1 client's own batch.
  expect(caught('if (method === "DELETE") return;')).toBe(0);
  expect(caught("/^a$/.exec(path);")).toBe(0);
  expect(caught("client.batch(plans);")).toBe(0);
});
