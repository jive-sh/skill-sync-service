import { expect, test } from "bun:test";
import { Option } from "effect";
import { deploymentCredentials, maskSecretCommand, waitForD1Access } from "../ci/deploy";

const env = { ACTIONS_ID_TOKEN_REQUEST_URL: "https://example.test/id?job=1", ACTIONS_ID_TOKEN_REQUEST_TOKEN: "job" };
const variables = { CLOUDFLARE_ACCOUNT_ID: "a".repeat(32), CLOUDFLARE_API_TOKEN: "test_value" };
const origin = "https://example-org.convex.cloud";
const issued = { status: "issued", variables, expiresAt: Date.now() + 300000 };

function makeFetch(handler: (input: string | URL | Request, maybeInit: Option.Option<RequestInit>) => Promise<Response>): typeof fetch {
  const send: typeof fetch = Object.assign(
    (input: string | URL | Request, init: RequestInit = {}) => handler(input, Object.keys(init).length === 0 ? Option.none() : Option.some(init)),
    { preconnect: fetch.preconnect },
  );
  return send;
}

function fake(directory: string, grant: unknown) {
  const calls: Request[] = [];
  const send = makeFetch(async (input, maybeInit) => {
    const url = input instanceof URL ? input : new URL(typeof input === "string" ? input : input.url);
    calls.push(Option.match(maybeInit, { onNone: () => new Request(url.href), onSome: (init) => new Request(url.href, init) }));
    return Response.json(
      url.host === "example.test"
        ? { value: Option.getOrElse(Option.fromNullOr(url.searchParams.get("audience")), () => "") }
        : url.host === "api.jive.sh"
          ? { status: "success", value: directory }
          : grant,
    );
  });
  return { calls, run: () => deploymentCredentials("cloudflare:abc", env, send) };
}

test("only the org server receives the deployment request, for this Worker", async () => {
  const { run, calls } = fake(origin, issued);
  expect(await run()).toEqual(variables);
  expect(calls).toHaveLength(4);
  expect(calls.every((r) => r.redirect === "error")).toBeTrue();
  const second = Option.getOrThrow(Option.fromUndefinedOr(calls[1]));
  const fourth = Option.getOrThrow(Option.fromUndefinedOr(calls[3]));
  expect(Option.fromNullOr(second.headers.get("authorization"))).toEqual(Option.some("Bearer https://api.jive.sh"));
  expect(Option.fromNullOr(fourth.headers.get("authorization"))).toEqual(Option.some("Bearer jive-organization:jive-sh"));
  expect(fourth.url).toBe("https://example-org.convex.site/ci/connectors/issue");
  expect(JSON.parse(await fourth.text())).toEqual({
    connection: "cloudflare:abc",
    grant: { resourceType: "deployment", instance: "jive-skill-sync", permission: "deploy" },
  });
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
  const wait = (timeoutMs: number) =>
    waitForD1Access(
      { accountId: "a".repeat(32), token: "fresh", databaseId: "db-1", timeoutMs, intervalMs: 2000 },
      makeFetch(async (input, maybeInit) => {
        const url = input instanceof URL ? input.href : typeof input === "string" ? input : input.url;
        calls.push(Option.match(maybeInit, { onNone: () => new Request(url), onSome: (init) => new Request(url, init) }));
        const status = Option.getOrElse(Option.fromUndefinedOr(statuses[Math.min(calls.length - 1, statuses.length - 1)]), () => 500);
        return new Response("{}", { status });
      }),
      async (ms) => {
        sleeps.push(ms);
        clock += ms;
      },
      () => clock,
    );
  return { calls, sleeps, wait };
}

test("the deploy waits until Cloudflare accepts the new token for D1", async () => {
  const d1 = cloudflare([403, 403, 200]);
  await d1.wait(60000);
  expect(d1.calls).toHaveLength(3);
  expect(d1.sleeps).toEqual([2000, 2000]);
  const first = Option.getOrThrow(Option.fromUndefinedOr(d1.calls[0]));
  expect(first.url).toBe(`https://api.cloudflare.com/client/v4/accounts/${"a".repeat(32)}/d1/database/db-1/query`);
  expect(Option.fromNullOr(first.headers.get("authorization"))).toEqual(Option.some("Bearer fresh"));
  expect(JSON.parse(await first.text())).toEqual({ sql: "SELECT 1" });
});

test("a token D1 never accepts fails the deploy once the wait is over", async () => {
  const d1 = cloudflare([403]);
  await expect(d1.wait(6000)).rejects.toThrow("The deploy token never became usable for D1: Cloudflare still refused it after 6 s (HTTP 403).");
  expect(d1.calls).toHaveLength(4);
  expect(d1.sleeps).toEqual([2000, 2000, 2000]);
});

test("maskSecretCommand formats single-line secrets as a GitHub Actions mask command", () => {
  expect(maskSecretCommand("cf_token-123")).toBe("::add-mask::cf_token-123");
});

test("maskSecretCommand escapes CR, LF, CRLF, and percent characters without double-escaping", () => {
  expect(maskSecretCommand("first line\nsecond line\n")).toBe("::add-mask::first line%0Asecond line%0A");
  expect(maskSecretCommand("first\r\nsecond")).toBe("::add-mask::first%0D%0Asecond");
  expect(maskSecretCommand("first\rsecond")).toBe("::add-mask::first%0Dsecond");
  expect(maskSecretCommand("100%0A%0D%25")).toBe("::add-mask::100%250A%250D%2525");
  expect(maskSecretCommand("50%\n100%")).toBe("::add-mask::50%25%0A100%25");
});

test("maskSecretCommand keeps embedded workflow command injection attempts on one escaped line", () => {
  const lfInjected = maskSecretCommand("secret\n::error::injected");
  expect(lfInjected).toBe("::add-mask::secret%0A::error::injected");
  expect(lfInjected).not.toMatch(/[\r\n]/);

  const crlfInjected = maskSecretCommand("secret%25\r\n::error::injected\r::warning::second");
  expect(crlfInjected).toBe("::add-mask::secret%2525%0D%0A::error::injected%0D::warning::second");
  expect(crlfInjected).not.toMatch(/[\r\n]/);
});
