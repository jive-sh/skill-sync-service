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

if (import.meta.main) {
  // This ID selects the Jive account. Only the signed deploy job has a grant on this Worker.
  const variables = await deploymentCredentials("cloudflare:jd7bbgawdzscjkt4v8ne88b5r98mgeft", process.env);
  console.log("::add-mask::" + variables.CLOUDFLARE_API_TOKEN);
  const env: NodeJS.ProcessEnv = { ...process.env, ...variables };
  delete env.ACTIONS_ID_TOKEN_REQUEST_TOKEN;
  delete env.ACTIONS_ID_TOKEN_REQUEST_URL;
  for (const command of [["bun", "run", "schema"], ["bun", "run", "wrangler", "deploy"]]) {
    const code = await Bun.spawn(command, { env, stdout: "inherit", stderr: "inherit" }).exited;
    if (code !== 0) process.exit(code);
  }
}
