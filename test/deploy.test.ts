import { expect, test } from "bun:test";
import { deploymentCredentials, readComputers, waitForD1Access } from "../ci/deploy";
import { COMPUTERS_SQL, describeComputers, type ComputerRow } from "../ci/computers";
import { migratedDatabase } from "./d1";

const env = { ACTIONS_ID_TOKEN_REQUEST_URL: "https://example.test/id?job=1", ACTIONS_ID_TOKEN_REQUEST_TOKEN: "job" };
const variables = { CLOUDFLARE_ACCOUNT_ID: "a".repeat(32), CLOUDFLARE_API_TOKEN: "test_value" };
const origin = "https://example-org.convex.cloud";
const issued = { status: "issued", variables, expiresAt: Date.now() + 300000 };
function fake(directory: string, grant: unknown) {
  const calls: Request[] = [];
  const send = async (url: URL, options: RequestInit) => {
    calls.push(new Request(url.href, options));
    return Response.json(url.host === "example.test" ? { value: url.searchParams.get("audience") }
      : url.host === "api.jive.sh" ? { status: "success", value: directory } : grant);
  };
  return { calls, run: () => deploymentCredentials("cloudflare:abc", env, send as typeof fetch) };
}

test("only the org server receives the deployment request, for this Worker", async () => {
  const { run, calls } = fake(origin, issued);
  expect(await run()).toEqual(variables);
  expect(calls).toHaveLength(4);
  expect(calls.every(r => r.redirect === "error")).toBeTrue();
  expect(calls[1]!.headers.get("authorization")).toBe("Bearer https://api.jive.sh");
  expect(calls[3]!.headers.get("authorization")).toBe("Bearer jive-organization:jive-sh");
  expect(calls[3]!.url).toBe("https://example-org.convex.site/ci/connectors/issue");
  expect(await calls[3]!.json()).toEqual({ connection: "cloudflare:abc",
    grant: { resourceType: "deployment", instance: "jive-skill-sync", permission: "deploy" } });
});

test("no static credential fallback, redirects to another host or exposure of rejected values", async () => {
  await expect(deploymentCredentials("cloudflare:abc", variables)).rejects.toThrow("signed");
  const invalid = fake(origin + ".example.test", issued);
  await expect(invalid.run()).rejects.toThrow("resolve");
  expect(invalid.calls).toHaveLength(2);
  for (const result of [{ status: "refused" }, { ...issued, expiresAt: 1 }, { ...issued, variables: {} }]) {
    await expect(fake(origin, result).run()).rejects.toThrow("did not issue");
  }
});

test("a connector refusal reports the reason without dumping the response", async () => {
  const denied = fake(origin, { status: "refused", reason: "No deployment grant", unrelated: "private" });
  await expect(denied.run()).rejects.toThrow(/^Jive deployment refused for jive-skill-sync\. No deployment grant$/);
});

/** Cloudflare's D1 query endpoint answering each request with the next status, on a clock only `sleep` moves. */
function cloudflare(statuses: number[]) {
  const calls: Request[] = [];
  const sleeps: number[] = [];
  let clock = 0;
  const wait = (timeoutMs: number) => waitForD1Access(
    { accountId: "a".repeat(32), token: "fresh", databaseId: "db-1", timeoutMs, intervalMs: 2000 },
    (async (url: string, options: RequestInit) => {
      calls.push(new Request(url, options));
      return new Response("{}", { status: statuses[Math.min(calls.length - 1, statuses.length - 1)] });
    }) as typeof fetch,
    async (ms) => { sleeps.push(ms); clock += ms; },
    () => clock);
  return { calls, sleeps, wait };
}

test("the deploy waits until Cloudflare accepts the new token for D1", async () => {
  const d1 = cloudflare([403, 403, 200]);
  await d1.wait(60000);
  expect(d1.calls).toHaveLength(3);
  expect(d1.sleeps).toEqual([2000, 2000]);
  expect(d1.calls[0]!.url).toBe(`https://api.cloudflare.com/client/v4/accounts/${"a".repeat(32)}/d1/database/db-1/query`);
  expect(d1.calls[0]!.headers.get("authorization")).toBe("Bearer fresh");
  expect(await d1.calls[0]!.json()).toEqual({ sql: "SELECT 1" });
});

test("a token D1 never accepts fails the deploy once the wait is over", async () => {
  const d1 = cloudflare([403]);
  await expect(d1.wait(6000)).rejects.toThrow("The deploy token never became usable for D1: Cloudflare still refused it after 6 s (HTTP 403).");
  expect(d1.calls).toHaveLength(4);
  expect(d1.sleeps).toEqual([2000, 2000, 2000]);
});

test("after a deploy, the log names each computer with its key's kind and last signs of life, never its key", () => {
  const db = migratedDatabase();
  const jiveKey = "B" + "a".repeat(86);
  db.run("INSERT INTO machines (key, id, created_at, needs_id) VALUES (?, 'panda', 1, 0), ('legacy:fox', 'fox', 1, 0), (?, 'machine-3', 1, 1)",
    [jiveKey, "c".repeat(43)]);
  db.run("INSERT INTO device_tokens (token_hash, machine_key, created_at, last_seen) VALUES ('t1', ?, 1, 1766300000000), ('t2', ?, 1, 1766390000000), ('t3', 'legacy:fox', 1, 1765000000000)",
    [jiveKey, jiveKey]);
  db.run("INSERT INTO machine_sessions (session_hash, token_hash, created_at) VALUES ('s1', 't2', 1766380000000)");
  const lines = describeComputers(db.query(COMPUTERS_SQL).all() as ComputerRow[]);
  expect(lines).toEqual([
    "fox: no key yet (skill-sync 0.31 or older, or not signed in since); last seen 2025-12-06T05:46:40.000Z; last session never",
    "No ID: Ed25519 key (skill-sync 0.32 or 0.33); last seen never; last session never",
    "panda: Jive machine key (skill-sync 0.34 or later); last seen 2025-12-22T07:53:20.000Z; last session 2025-12-22T05:06:40.000Z",
  ]);
  expect(lines.join("\n")).not.toContain(jiveKey);
});

test("the computers are read with the deploy's token, and a D1 refusal is an error the deploy only logs", async () => {
  const sent: Array<{ url: string; body: unknown; auth: string | null }> = [];
  const answer = (response: Response) => (async (url: string | URL | Request, init?: RequestInit) => {
    sent.push({ url: String(url), body: JSON.parse(String(init?.body)), auth: (init?.headers as Record<string, string>).Authorization ?? null });
    return response;
  }) as typeof fetch;
  const input = { accountId: "acc", token: "tok", databaseId: "db" };
  const ok = Response.json({ result: [{ results: [{ id: "panda", key: "B" + "a".repeat(86), needs_id: 0, last_seen: null, last_session: null }] }] });
  expect(await readComputers(input, answer(ok))).toEqual(["panda: Jive machine key (skill-sync 0.34 or later); last seen never; last session never"]);
  expect(sent[0]).toEqual({ url: "https://api.cloudflare.com/client/v4/accounts/acc/d1/database/db/query", body: { sql: COMPUTERS_SQL }, auth: "Bearer tok" });
  await expect(readComputers(input, answer(new Response("", { status: 403 })))).rejects.toThrow("HTTP 403");
});
