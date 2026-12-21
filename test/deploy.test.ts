import { expect, test } from "bun:test";
import { deploymentCredentials } from "../ci/deploy";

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
