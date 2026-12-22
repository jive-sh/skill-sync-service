import { z } from "zod";
import { COMPUTERS_SQL, describeComputers } from "./computers";

// The directory identifies the organization's server. Only that server receives
// the second identity token and checks this repository's grant on the Worker.
const directory = "https://api.jive.sh";
const organization = "jive-sh";
const worker = "jive-skill-sync";
const credentials = z.object({
  status: z.literal("issued"),
  expiresAt: z.number().int(),
  variables: z.object({
    CLOUDFLARE_ACCOUNT_ID: z.string().regex(/^[a-f0-9]{32}$/),
    CLOUDFLARE_API_TOKEN: z.string().regex(/^[\w-]+$/),
  }),
});

export async function deploymentCredentials(connection: string, environment: NodeJS.ProcessEnv, send = fetch) {
  if (!/^cloudflare:[a-z0-9]+$/.test(connection)) throw Error("No Jive Cloudflare connection configured.");
  const endpoint = environment.ACTIONS_ID_TOKEN_REQUEST_URL;
  const secret = environment.ACTIONS_ID_TOKEN_REQUEST_TOKEN;
  if (!endpoint || !secret) throw Error("Deploy from the signed GitHub Actions job.");
  async function request(url: URL, bearer: string, body?: object) {
    const response = await send(url, {
      redirect: "error", signal: AbortSignal.timeout(30000),
      headers: { Authorization: "Bearer " + bearer, "Content-Type": "application/json" },
      ...(body ? { method: "POST", body: JSON.stringify(body) } : {}),
    });
    if (!response.ok) throw Error("Deployment authorization failed at " + url.host + " (HTTP " + response.status + ").");
    return response.json() as Promise<unknown>;
  }
  async function identity(audience: string) {
    const url = new URL(endpoint!);
    url.searchParams.set("audience", audience);
    const response = z.object({ value: z.string().min(1) }).safeParse(await request(url, secret!));
    if (!response.success) throw Error("Missing GitHub Actions identity.");
    return response.data.value;
  }
  const record = z.object({ status: z.literal("success"), value: z.string().regex(/^https:\/\/[a-z0-9-]+\.convex\.cloud$/) })
    .safeParse(await request(new URL("/api/query", directory), await identity(directory), {
      path: "organizationBuildPlan:authenticatedUrl", args: { name: organization }, format: "convex_encoded_json",
    }));
  if (!record.success) throw Error("Jive could not resolve the organization server.");
  const url = new URL("/ci/connectors/issue", record.data.value.replace(/\.cloud$/, ".site"));
  const response = await request(url, await identity("jive-organization:" + organization), {
    connection, grant: { resourceType: "deployment", instance: worker, permission: "deploy" },
  });
  // The connector filters credentials from its refusal reasons. Never log the raw response.
  const failure = z.object({ status: z.enum(["refused", "unavailable"]), reason: z.string().max(512) }).safeParse(response);
  if (failure.success) throw Error("Jive deployment " + failure.data.status + " for " + worker + ". " + failure.data.reason.replace(/[\r\n]/g, " "));
  const issued = credentials.safeParse(response);
  if (!issued.success || issued.data.expiresAt <= Date.now()) throw Error("Jive did not issue a current deployment credential for " + worker + ".");
  return issued.data.variables;
}

/**
 * Waits until Cloudflare lets `token` query the D1 database, asking again every `intervalMs` until `timeoutMs` has
 * passed. A token the connector has just made can be refused by D1 for a few seconds (Authentication error 10000)
 * although it carries D1 Write, so applying migrations at once can fail.
 */
export async function waitForD1Access(input: {
  readonly accountId: string; readonly token: string; readonly databaseId: string;
  readonly timeoutMs: number; readonly intervalMs: number;
}, send = fetch, sleep = (ms: number) => Bun.sleep(ms), now = Date.now): Promise<void> {
  const url = `https://api.cloudflare.com/client/v4/accounts/${input.accountId}/d1/database/${input.databaseId}/query`;
  const deadline = now() + input.timeoutMs;
  for (;;) {
    const refusal = await send(url, {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(10000),
      headers: { Authorization: "Bearer " + input.token, "Content-Type": "application/json" },
      body: JSON.stringify({ sql: "SELECT 1" }),
    }).then((response) => response.ok ? undefined : "HTTP " + response.status, (cause: unknown) => String(cause));
    if (refusal === undefined) return;
    if (now() + input.intervalMs > deadline) {
      throw Error("The deploy token never became usable for D1: Cloudflare still refused it after " + input.timeoutMs / 1000 + " s (" + refusal + ").");
    }
    console.log("Cloudflare does not accept the new deploy token for D1 yet (" + refusal + "); asking again in " + input.intervalMs / 1000 + " s.");
    await sleep(input.intervalMs);
  }
}

if (import.meta.main) {
  // This ID selects the Jive account. Only the signed deploy job has a grant on this Worker.
  const variables = await deploymentCredentials("cloudflare:jd7bbgawdzscjkt4v8ne88b5r98mgeft", process.env);
  console.log("::add-mask::" + variables.CLOUDFLARE_API_TOKEN);
  const { default: wrangler } = await import("../wrangler.jsonc");
  const database = z.object({ d1_databases: z.array(z.object({ database_id: z.string() })).length(1) }).parse(wrangler).d1_databases[0]!;
  // Well inside the token's 5 minutes, leaving time for the migrations and the deploy.
  await waitForD1Access({ accountId: variables.CLOUDFLARE_ACCOUNT_ID, token: variables.CLOUDFLARE_API_TOKEN,
    databaseId: database.database_id, timeoutMs: 60_000, intervalMs: 2_000 });
  const env: NodeJS.ProcessEnv = { ...process.env, ...variables };
  delete env.ACTIONS_ID_TOKEN_REQUEST_TOKEN;
  delete env.ACTIONS_ID_TOKEN_REQUEST_URL;
  for (const command of [["bun", "run", "schema"], ["bun", "run", "wrangler", "deploy"]]) {
    const code = await Bun.spawn(command, { env, stdout: "inherit", stderr: "inherit" }).exited;
    if (code !== 0) process.exit(code);
  }
  // What the deploy is checked against afterwards: each computer's last sign of life. A failure here fails no deploy.
  const computers = await readComputers({ accountId: variables.CLOUDFLARE_ACCOUNT_ID, token: variables.CLOUDFLARE_API_TOKEN,
    databaseId: database.database_id }).catch((cause: unknown) => [`could not read the computers: ${String(cause)}`]);
  console.log(["Computers after this deploy:", ...computers].join("\n  "));
}

/** `describeComputers` for the rows D1 holds now, read with the deploy's token. */
export async function readComputers(input: { readonly accountId: string; readonly token: string; readonly databaseId: string }, send = fetch): Promise<string[]> {
  const response = await send(`https://api.cloudflare.com/client/v4/accounts/${input.accountId}/d1/database/${input.databaseId}/query`, {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(10000),
    headers: { Authorization: "Bearer " + input.token, "Content-Type": "application/json" },
    body: JSON.stringify({ sql: COMPUTERS_SQL }),
  });
  if (!response.ok) throw Error("HTTP " + response.status);
  const body = z.object({ result: z.array(z.object({ results: z.array(z.object({
    id: z.string(), key: z.string(), needs_id: z.number(), last_seen: z.number().nullable(), last_session: z.number().nullable(),
  })) })).length(1) }).parse(await response.json());
  return describeComputers(body.result[0]!.results);
}
