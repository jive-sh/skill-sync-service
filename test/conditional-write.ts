/**
 * Run against the fresh local Wrangler setup described in e2e.ts.
 * bun test ./test/conditional-write.ts
 */
import { expect, test } from "bun:test";
import { Option, Schema } from "effect";

const endpoint = "http://127.0.0.1:8799";
const headers = {
  authorization: "Bearer devtok",
  "content-type": "application/json",
  "x-skill-sync-machine-key": "w".repeat(43),
};
const hashOf = (text: string) => new Bun.CryptoHasher("sha256").update(text).digest("hex");
const newPath = () => `conditional-${crypto.randomUUID()}/SKILL.md`;

type Condition = { readonly kind: "unconditional" } | { readonly kind: "absent" } | { readonly kind: "hash"; readonly value: string };

const PutBodySchema = Schema.Struct({
  path: Schema.String,
  editedAt: Schema.Number,
  hash: Schema.OptionFromNullOr(Schema.String),
  content: Schema.OptionFromNullOr(Schema.String),
});

const ConditionalPutBodySchema = Schema.Struct({
  ...PutBodySchema.fields,
  ifHash: Schema.OptionFromNullOr(Schema.String),
});

const HeldFileSchema = Schema.Struct({
  path: Schema.String,
  hash: Schema.OptionFromNullOr(Schema.String),
  editedAt: Schema.Number,
});

const HeldResponseSchema = Schema.fromJsonString(
  Schema.Struct({
    cursor: Schema.Number,
    files: Schema.Array(HeldFileSchema),
  }),
);

const ConflictSchema = Schema.fromJsonString(
  Schema.Struct({
    currentHash: Schema.OptionFromNullOr(Schema.String),
    currentEditedAt: Schema.Number,
  }),
);

function put(path: string, maybeText: Option.Option<string>, editedAt: number, condition: Condition = { kind: "unconditional" }) {
  const base = {
    path,
    editedAt,
    hash: Option.map(maybeText, hashOf),
    content: Option.map(maybeText, (text) => btoa(String.fromCharCode(...new TextEncoder().encode(text)))),
  };
  const body =
    condition.kind === "unconditional"
      ? Schema.encodeSync(PutBodySchema)(base)
      : Schema.encodeSync(ConditionalPutBodySchema)({
          ...base,
          ifHash: condition.kind === "hash" ? Option.some(condition.value) : Option.none(),
        });
  return fetch(`${endpoint}/files`, { method: "PUT", headers, body: JSON.stringify(body) });
}

async function held(path: string) {
  const response = await fetch(`${endpoint}/files?since=0`, { headers });
  expect(response.status).toBe(200);
  const { cursor, files } = Schema.decodeUnknownSync(HeldResponseSchema)(await response.text());
  return { cursor, maybeFile: Option.fromUndefinedOr(files.find((file) => file.path === path)) };
}

test("a conditional update compares the hash and advances edit time and sequence", async () => {
  const path = newPath();
  expect((await put(path, Option.some("original"), 100, { kind: "absent" })).status).toBe(200);
  const original = await held(path);
  expect((await put(path, Option.some("updated"), 90, { kind: "hash", value: hashOf("original") })).status).toBe(200);
  const updated = await held(path);
  const updatedFile = Option.getOrThrow(updated.maybeFile);
  expect(updatedFile).toMatchObject({ hash: Option.some(hashOf("updated")), editedAt: 101 });
  expect(updated.cursor).toBeGreaterThan(original.cursor);
  const content = await fetch(`${endpoint}/content/${Option.getOrThrow(updatedFile.hash)}`, { headers });
  expect(content.status).toBe(200);
  expect(await content.text()).toBe("updated");
});

test("a stale hash and an absent-only write both return the version held without changing the index", async () => {
  const path = newPath();
  expect((await put(path, Option.some("current"), 100)).status).toBe(200);
  const before = await held(path);
  const staleConditions: ReadonlyArray<Condition> = [{ kind: "hash", value: hashOf("earlier") }, { kind: "absent" }];
  for (const condition of staleConditions) {
    const response = await put(path, Option.some("stale candidate"), 1000, condition);
    expect(response.status).toBe(409);
    expect(Schema.decodeUnknownSync(ConflictSchema)(await response.text())).toMatchObject({
      currentHash: Option.some(hashOf("current")),
      currentEditedAt: 100,
    });
  }
  expect(await held(path)).toEqual(before);
});

test("only one of two writes against the same hash can win", async () => {
  const path = newPath();
  expect((await put(path, Option.some("base"), 100)).status).toBe(200);
  const responses = await Promise.all(["first", "second"].map((text) => put(path, Option.some(text), 200, { kind: "hash", value: hashOf("base") })));
  expect(responses.map((response) => response.status).sort()).toEqual([200, 409]);
  const firstResponse = Option.getOrThrow(Option.fromUndefinedOr(responses[0]));
  const winner = firstResponse.status === 200 ? "first" : "second";
  const loser = Option.getOrThrow(Option.fromUndefinedOr(responses.find((response) => response.status === 409)));
  expect(Schema.decodeUnknownSync(ConflictSchema)(await loser.text())).toMatchObject({
    currentHash: Option.some(hashOf(winner)),
    currentEditedAt: 200,
  });
  expect(Option.getOrThrow((await held(path)).maybeFile)).toMatchObject({ hash: Option.some(hashOf(winner)) });
});

test("legacy writes still compare edit times and conditional create can replace a tombstone", async () => {
  const path = newPath();
  expect((await put(path, Option.some("legacy"), 100)).status).toBe(200);
  expect((await put(path, Option.some("older"), 90)).status).toBe(409);
  expect((await put(path, Option.none(), 110)).status).toBe(200);
  expect(Option.getOrThrow((await held(path)).maybeFile)).toMatchObject({ hash: Option.none(), editedAt: 110 });
  expect((await put(path, Option.some("recreated"), 50, { kind: "absent" })).status).toBe(200);
  expect(Option.getOrThrow((await held(path)).maybeFile)).toMatchObject({ hash: Option.some(hashOf("recreated")), editedAt: 111 });
});

test("an invalid hash condition is refused before changing a file", async () => {
  const path = newPath();
  expect((await put(path, Option.some("invalid"), 100, { kind: "hash", value: "not-a-hash" })).status).toBe(400);
  expect(Option.isNone((await held(path)).maybeFile)).toBeTrue();
});
