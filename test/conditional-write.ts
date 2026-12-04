/**
 * Run against the fresh local Wrangler setup described in e2e.ts.
 * bun test ./test/conditional-write.ts
 */
import type { PutFileRequest } from "@jive-sh/skill-sync";
import { expect, test } from "bun:test";

const endpoint = "http://127.0.0.1:8799";
const headers = {
  authorization: "Bearer devtok",
  "content-type": "application/json",
  "x-skill-sync-machine": "conditional-write-test",
};
const hashOf = (text: string) => new Bun.CryptoHasher("sha256").update(text).digest("hex");
const newPath = () => `conditional-${crypto.randomUUID()}/SKILL.md`;

function put(path: string, text: string | null, editedAt: number, ifHash?: string | null) {
  const body: PutFileRequest & { ifHash?: string | null } = {
    path,
    editedAt,
    hash: text === null ? null : hashOf(text),
    content: text === null ? null : Buffer.from(text).toString("base64"),
    ifHash,
  };
  return fetch(`${endpoint}/files`, { method: "PUT", headers, body: JSON.stringify(body) });
}

async function held(path: string) {
  const response = await fetch(`${endpoint}/files?since=0`, { headers });
  expect(response.status).toBe(200);
  const { cursor, files } = await response.json() as {
    cursor: number;
    files: { path: string; hash: string | null; editedAt: number }[];
  };
  return { cursor, file: files.find((file) => file.path === path) };
}

test("a conditional update compares the hash and advances edit time and sequence", async () => {
  const path = newPath();
  expect((await put(path, "original", 100, null)).status).toBe(200);
  const original = await held(path);
  expect((await put(path, "updated", 90, hashOf("original"))).status).toBe(200);
  const updated = await held(path);
  expect(updated.file).toMatchObject({ hash: hashOf("updated"), editedAt: 101 });
  expect(updated.cursor).toBeGreaterThan(original.cursor);
  const content = await fetch(`${endpoint}/content/${updated.file!.hash}`, { headers });
  expect(content.status).toBe(200);
  expect(await content.text()).toBe("updated");
});

test("a stale hash and an absent-only write both return the version held without changing the index", async () => {
  const path = newPath();
  expect((await put(path, "current", 100)).status).toBe(200);
  const before = await held(path);
  for (const ifHash of [hashOf("earlier"), null]) {
    const response = await put(path, "stale candidate", 1000, ifHash);
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ currentHash: hashOf("current"), currentEditedAt: 100 });
  }
  expect(await held(path)).toEqual(before);
});

test("only one of two writes against the same hash can win", async () => {
  const path = newPath();
  expect((await put(path, "base", 100)).status).toBe(200);
  const responses = await Promise.all(["first", "second"].map((text) => put(path, text, 200, hashOf("base"))));
  expect(responses.map((response) => response.status).sort()).toEqual([200, 409]);
  const winner = responses[0]!.status === 200 ? "first" : "second";
  const loser = responses.find((response) => response.status === 409)!;
  expect(await loser.json()).toMatchObject({ currentHash: hashOf(winner), currentEditedAt: 200 });
  expect((await held(path)).file).toMatchObject({ hash: hashOf(winner) });
});

test("legacy writes still compare edit times and conditional create can replace a tombstone", async () => {
  const path = newPath();
  expect((await put(path, "legacy", 100)).status).toBe(200);
  expect((await put(path, "older", 90)).status).toBe(409);
  expect((await put(path, null, 110)).status).toBe(200);
  expect((await held(path)).file).toMatchObject({ hash: null, editedAt: 110 });
  expect((await put(path, "recreated", 50, null)).status).toBe(200);
  expect((await held(path)).file).toMatchObject({ hash: hashOf("recreated"), editedAt: 111 });
});

test("an invalid hash condition is refused before changing a file", async () => {
  const path = newPath();
  expect((await put(path, "invalid", 100, "not-a-hash")).status).toBe(400);
  expect((await held(path)).file).toBeUndefined();
});
