import { Option, Record as Rec } from "effect";
import { z } from "zod";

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

export async function deploymentCredentials(connection: string, environment: Readonly<Record<string, string>>, send = fetch) {
  if (!/^cloudflare:[a-z0-9]+$/.test(connection)) throw Error("No Jive Cloudflare connection configured.");
  const maybeEndpoint = Option.filter(Rec.get(environment, "ACTIONS_ID_TOKEN_REQUEST_URL"), (value) => value.length > 0);
  const maybeSecret = Option.filter(Rec.get(environment, "ACTIONS_ID_TOKEN_REQUEST_TOKEN"), (value) => value.length > 0);
  if (Option.isNone(maybeEndpoint) || Option.isNone(maybeSecret)) throw Error("Deploy from the signed GitHub Actions job.");
  const endpoint = maybeEndpoint.value;
  const secret = maybeSecret.value;
  async function request(url: URL, bearer: string, maybeBody: Option.Option<object> = Option.none()): Promise<unknown> {
    const response = await send(url, {
      redirect: "error",
      signal: AbortSignal.timeout(30000),
      headers: { Authorization: "Bearer " + bearer, "Content-Type": "application/json" },
      ...Option.match(maybeBody, {
        onNone: () => ({}),
        onSome: (body) => ({ method: "POST", body: JSON.stringify(body) }),
      }),
    });
    if (!response.ok) throw Error("Deployment authorization failed at " + url.host + " (HTTP " + response.status + ").");
    return response.json();
  }
  async function identity(audience: string): Promise<string> {
    const url = new URL(endpoint);
    url.searchParams.set("audience", audience);
    const response = z.object({ value: z.string().min(1) }).safeParse(await request(url, secret));
    if (!response.success) throw Error("Missing GitHub Actions identity.");
    return response.data.value;
  }
  const record = z.object({ status: z.literal("success"), value: z.string().regex(/^https:\/\/[a-z0-9-]+\.convex\.cloud$/) }).safeParse(
    await request(
      new URL("/api/query", directory),
      await identity(directory),
      Option.some({
        path: "organizationBuildPlan:authenticatedUrl",
        args: { name: organization },
        format: "convex_encoded_json",
      }),
    ),
  );
  if (!record.success) throw Error("Jive could not resolve the organization server.");
  const url = new URL("/ci/connectors/issue", record.data.value.replace(/\.cloud$/, ".site"));
  const response = await request(
    url,
    await identity("jive-organization:" + organization),
    Option.some({
      connection,
      grant: { resourceType: "deployment", instance: worker, permission: "deploy" },
    }),
  );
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
export async function waitForD1Access(
  input: {
    readonly accountId: string;
    readonly token: string;
    readonly databaseId: string;
    readonly timeoutMs: number;
    readonly intervalMs: number;
  },
  send = fetch,
  sleep = (ms: number) => Bun.sleep(ms),
  now = Date.now,
): Promise<void> {
  const url = `https://api.cloudflare.com/client/v4/accounts/${input.accountId}/d1/database/${input.databaseId}/query`;
  const deadline = now() + input.timeoutMs;
  for (;;) {
    const maybeRefusal: Option.Option<string> = await send(url, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(10000),
      headers: { Authorization: "Bearer " + input.token, "Content-Type": "application/json" },
      body: JSON.stringify({ sql: "SELECT 1" }),
    }).then(
      (response) => (response.ok ? Option.none() : Option.some("HTTP " + response.status)),
      (cause: unknown) => Option.some(String(cause)),
    );
    if (Option.isNone(maybeRefusal)) return;
    if (now() + input.intervalMs > deadline) {
      throw Error(
        "The deploy token never became usable for D1: Cloudflare still refused it after " + input.timeoutMs / 1000 + " s (" + maybeRefusal.value + ").",
      );
    }
    console.log("Cloudflare does not accept the new deploy token for D1 yet (" + maybeRefusal.value + "); asking again in " + input.intervalMs / 1000 + " s.");
    await sleep(input.intervalMs);
  }
}

/**
 * Formats a GitHub Actions `::add-mask::` workflow command for `value`. A command ends with its line, so `%`, `\r`, and
 * `\n` are escaped the same way GitHub's toolkit and `jive-sh/jive`'s `setup-secrets` action do; otherwise a line break
 * would leak subsequent lines to the job log or inject another workflow command.
 */
export function maskSecretCommand(value: string): string {
  return `::add-mask::${value.replaceAll("%", "%25").replaceAll("\r", "%0D").replaceAll("\n", "%0A")}`;
}

function readProcessEnv(): Record<string, string> {
  return Rec.getSomes(Rec.map(process.env, Option.fromUndefinedOr));
}

if (import.meta.main) {
  // This ID selects the Jive account. Only the signed deploy job has a grant on this Worker.
  const baseEnv = readProcessEnv();
  const variables = await deploymentCredentials("cloudflare:jd7bbgawdzscjkt4v8ne88b5r98mgeft", baseEnv);
  process.stdout.write(`${maskSecretCommand(variables.CLOUDFLARE_API_TOKEN)}\n`);
  const wranglerModule: unknown = await import("../wrangler.jsonc");
  const parsed = z.object({ default: z.object({ d1_databases: z.array(z.object({ database_id: z.string() })).length(1) }) }).parse(wranglerModule).default;
  const maybeDatabase = Option.fromUndefinedOr(parsed.d1_databases[0]);
  if (Option.isNone(maybeDatabase)) throw Error("No D1 database configured in wrangler.jsonc.");
  // Well inside the token's 5 minutes, leaving time for the migrations and the deploy.
  await waitForD1Access({
    accountId: variables.CLOUDFLARE_ACCOUNT_ID,
    token: variables.CLOUDFLARE_API_TOKEN,
    databaseId: maybeDatabase.value.database_id,
    timeoutMs: 60_000,
    intervalMs: 2_000,
  });
  const mergedEnv: Record<string, string> = { ...baseEnv, ...variables };
  const env = Rec.remove(Rec.remove(mergedEnv, "ACTIONS_ID_TOKEN_REQUEST_TOKEN"), "ACTIONS_ID_TOKEN_REQUEST_URL");
  for (const command of [
    ["bun", "run", "schema"],
    ["bun", "run", "wrangler", "deploy"],
  ]) {
    const code = await Bun.spawn(command, { env, stdout: "inherit", stderr: "inherit" }).exited;
    if (code !== 0) process.exit(code);
  }
}
