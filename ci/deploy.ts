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

/** The R2 actions the skills bucket's notification rule sends: R2's `object-create` and `object-delete` event types. */
const BUCKET_CHANGE_ACTIONS = ["PutObject", "CopyObject", "CompleteMultipartUpload", "DeleteObject", "LifecycleDeletion"] as const;
const cloudflareAnswer = z.object({ success: z.boolean(), result: z.unknown() });

/**
 * Creates the queue `queue` when it is missing, then checks that the R2 bucket `bucket` exists and that a rule sends every
 * change to it to `queue`, through Cloudflare's API with `token`. This service creates neither the bucket nor the rule.
 * Anything missing, or a check the token is refused, fails the deploy with what is missing, before anything is migrated
 * or deployed. A queue created by a deploy that then stopped is found by the next one.
 * https://developers.cloudflare.com/api/resources/queues/methods/create/
 * https://developers.cloudflare.com/api/resources/r2/subresources/buckets/methods/get/
 * https://developers.cloudflare.com/api/resources/r2/subresources/buckets/subresources/event_notifications/methods/get/
 */
export async function ensureBucketChanges(input: {
  readonly accountId: string; readonly token: string; readonly bucket: string; readonly queue: string;
}, send = fetch): Promise<void> {
  const account = `https://api.cloudflare.com/client/v4/accounts/${input.accountId}`;
  async function call(request: {
    readonly doing: string; readonly permission: string; readonly url: string; readonly body?: object;
  }): Promise<{ readonly found: boolean; readonly result: unknown }> {
    const response = await send(request.url, {
      method: request.body === undefined ? "GET" : "POST", redirect: "error", signal: AbortSignal.timeout(30000),
      headers: { Authorization: "Bearer " + input.token, "Content-Type": "application/json" },
      ...(request.body === undefined ? {} : { body: JSON.stringify(request.body) }),
    });
    if (response.status === 401 || response.status === 403) {
      throw Error(`The deploy credential may not ${request.doing}: Cloudflare refused it (HTTP ${response.status}), `
        + `as a token without the "${request.permission}" permission group is refused. Nothing was migrated or deployed.`);
    }
    if (response.status === 404 && request.body === undefined) return { found: false, result: null };
    const answer = cloudflareAnswer.safeParse(await response.json().catch(() => null));
    if (!response.ok || !answer.success || !answer.data.success) throw Error(`Cloudflare failed to ${request.doing} (HTTP ${response.status}).`);
    return { found: true, result: answer.data.result };
  }

  const queueRecord = z.object({ queue_id: z.string().min(1), queue_name: z.string() });
  const listed = await call({ doing: `list the queue ${input.queue}`, permission: "Workers Scripts Write", url: `${account}/queues?name=${encodeURIComponent(input.queue)}` });
  const maybeQueue = z.array(queueRecord).parse(listed.result).find((queue) => queue.queue_name === input.queue);
  const queueId = maybeQueue !== undefined ? maybeQueue.queue_id : queueRecord.parse((await call({
    doing: `create the queue ${input.queue}`, permission: "Workers Scripts Write", url: `${account}/queues`, body: { queue_name: input.queue },
  })).result).queue_id;
  console.log(`Queue ${input.queue} ${maybeQueue !== undefined ? "exists" : "created"}.`);

  const bucket = await call({ doing: `read the R2 bucket ${input.bucket}`, permission: "Workers R2 Storage Read", url: `${account}/r2/buckets/${input.bucket}` });
  if (!bucket.found) throw Error(`The R2 bucket ${input.bucket} does not exist; this deploy does not create it. Nothing was migrated or deployed.`);
  const configured = await call({
    doing: `read the notification rules of ${input.bucket}`, permission: "Workers R2 Storage Read",
    url: `${account}/event_notifications/r2/${input.bucket}/configuration/queues/${queueId}`,
  });
  const rules = z.object({ rules: z.array(z.object({ actions: z.array(z.string()), prefix: z.string().optional(), suffix: z.string().optional() })).optional() })
    .parse(configured.found ? configured.result : {}).rules ?? [];
  // A rule with a prefix or suffix sends only some keys' changes, so only a rule for every key counts.
  const sent = new Set(rules.filter((rule) => !rule.prefix && !rule.suffix).flatMap((rule) => rule.actions));
  const unsent = BUCKET_CHANGE_ACTIONS.filter((action) => !sent.has(action));
  if (unsent.length > 0) {
    throw Error(`No notification rule sends ${unsent.join(", ")} on the R2 bucket ${input.bucket} to the queue ${input.queue}; `
      + `this deploy does not create it. Nothing was migrated or deployed.`);
  }
  console.log(`R2 bucket ${input.bucket} exists and sends every change to ${input.queue}.`);
}

if (import.meta.main) {
  // This ID selects the Jive account. Only the signed deploy job has a grant on this Worker.
  const variables = await deploymentCredentials("cloudflare:jd7bbgawdzscjkt4v8ne88b5r98mgeft", process.env);
  console.log("::add-mask::" + variables.CLOUDFLARE_API_TOKEN);
  const { default: wrangler } = await import("../wrangler.jsonc");
  const config = z.object({
    d1_databases: z.array(z.object({ database_id: z.string() })).length(1),
    r2_buckets: z.array(z.object({ binding: z.string(), bucket_name: z.string() })),
    queues: z.object({ consumers: z.array(z.object({ queue: z.string() })).length(1) }),
  }).parse(wrangler);
  const database = config.d1_databases[0]!;
  // Well inside the token's 5 minutes, leaving time for the migrations and the deploy.
  await waitForD1Access({ accountId: variables.CLOUDFLARE_ACCOUNT_ID, token: variables.CLOUDFLARE_API_TOKEN,
    databaseId: database.database_id, timeoutMs: 60_000, intervalMs: 2_000 });
  const skills = config.r2_buckets.find((bucket) => bucket.binding === "SKILLS");
  if (skills === undefined) throw Error("wrangler.jsonc binds no SKILLS bucket.");
  await ensureBucketChanges({ accountId: variables.CLOUDFLARE_ACCOUNT_ID, token: variables.CLOUDFLARE_API_TOKEN,
    bucket: skills.bucket_name, queue: config.queues.consumers[0]!.queue });
  const env: NodeJS.ProcessEnv = { ...process.env, ...variables };
  delete env.ACTIONS_ID_TOKEN_REQUEST_TOKEN;
  delete env.ACTIONS_ID_TOKEN_REQUEST_URL;
  for (const command of [["bun", "run", "schema"], ["bun", "run", "wrangler", "deploy"]]) {
    const code = await Bun.spawn(command, { env, stdout: "inherit", stderr: "inherit" }).exited;
    if (code !== 0) process.exit(code);
  }
}
