import { describe, expect, test } from "bun:test";
import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Alchemist from "alchemy/Alchemist";
import * as Provider from "alchemy/Provider";
import { Effect, Option, Record, Schema } from "effect";
import {
  DEFAULT_D1_READINESS_INTERVAL_MS,
  DEFAULT_D1_READINESS_TIMEOUT_MS,
  JIVE_ALCHEMY_OFFLINE_STATE_ENV,
  PackageJsonSchema,
  computeBuildPlan,
  computeDeployPlan,
  resolveCloudflareConfig,
  resolveD1ReadinessConfig,
  resolveDeploymentName,
} from "jive-abstract-backend-cloudflare";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const D1_DATABASE_ID = "dfdfeddf-7624-4bb9-84f5-4044c2518736";

const WorkerPlannedPropsSchema = Schema.Struct({
  name: Schema.String,
  workersDev: Schema.Boolean,
  assets: Schema.String,
  domain: Schema.OptionFromOptionalKey(Schema.Unknown),
  env: Schema.Record(Schema.String, Schema.Unknown),
});

describe("alchemy.run.ts Cloudflare stack", () => {
  test("configures jive.cloudflare organization, connection, deploymentName, D1 readiness, URL, and Production adopt in package.json", () => {
    const rawPkg = readFileSync(resolve(import.meta.dir, "..", "package.json"), "utf8");
    const pkg = Schema.decodeUnknownSync(Schema.fromJsonString(PackageJsonSchema))(rawPkg);
    const cloudflare = resolveCloudflareConfig(pkg);

    expect(cloudflare.organization).toEqual(Option.some("jive-sh"));
    expect(cloudflare.connection).toEqual(Option.some("cloudflare:jd7bbgawdzscjkt4v8ne88b5r98mgeft"));
    expect(cloudflare.deploymentName).toEqual(Option.some("jive-skill-sync"));
    expect(cloudflare.d1DatabaseId).toEqual(Option.some(D1_DATABASE_ID));
    expect(cloudflare.url).toEqual(Option.some("https://skill-sync.jive.sh/"));

    const maybeProdAdopt = Option.flatMap(cloudflare.environments, (envs) => Option.flatMap(Record.get(envs, "Production"), (cfg) => cfg.adopt));
    expect(maybeProdAdopt).toEqual(Option.some(true));
    expect(
      resolveDeploymentName({
        packageName: pkg.name,
        cloudflare,
        environment: "Production",
      }),
    ).toBe("jive-skill-sync");

    const d1Readiness = Effect.runSync(
      resolveD1ReadinessConfig({
        cloudflare,
        environment: "Production",
        env: {},
      }),
    );
    expect(d1Readiness).toEqual({
      databaseIds: [D1_DATABASE_ID],
      timeoutMs: DEFAULT_D1_READINESS_TIMEOUT_MS,
      intervalMs: DEFAULT_D1_READINESS_INTERVAL_MS,
    });

    const buildPlan = computeBuildPlan({ cloudflare, maybeContext: Option.none() });
    expect(buildPlan).toEqual({
      tasks: [{ id: "base", runsOn: "ubuntu-latest", requiredSecrets: [] }],
      ordering: "parallel",
    });

    const mainDeployPlan = computeDeployPlan({
      packageName: pkg.name,
      cloudflare,
      context: {
        provider: "Github",
        repository: { owner: "jive-sh", name: "skill-sync-service" },
        sourceBranch: "main",
        sourceCommitSha: "3dfa5a4",
        event: { type: "COMMIT" },
      },
    });
    expect(mainDeployPlan).toEqual({
      tasks: [
        {
          name: "Deploy to Production",
          environment: "Production",
          url: "https://skill-sync.jive.sh/",
          runsOn: "ubuntu-latest",
          requiredSecrets: [],
        },
      ],
      ordering: "sequential",
    });

    const branchDeployPlan = computeDeployPlan({
      packageName: pkg.name,
      cloudflare,
      context: {
        provider: "Github",
        repository: { owner: "jive-sh", name: "skill-sync-service" },
        sourceBranch: "ci/alchemy-040-migration",
        sourceCommitSha: "3dfa5a4",
        event: { type: "COMMIT" },
      },
    });
    expect(branchDeployPlan).toEqual({
      tasks: [],
      ordering: "sequential",
    });
  });

  test("resolves the binding-only R2 bucket provider without Cloudflare R2 API calls", async () => {
    process.env[JIVE_ALCHEMY_OFFLINE_STATE_ENV] = "1";
    const { CONTENT_BUCKET_NAME, bindingOnlyR2BucketProvider } = await import("../alchemy.run");
    const maybeAttrs = await Effect.runPromise(
      Effect.gen(function* () {
        const provider = yield* Provider.findProvider(Cloudflare.R2.Bucket);
        const maybeLookup = Option.fromUndefinedOr(provider.lookup);
        return Option.isSome(maybeLookup) ? Option.fromUndefinedOr(yield* maybeLookup.value({ name: CONTENT_BUCKET_NAME })) : Option.none();
      }).pipe(Effect.provide(bindingOnlyR2BucketProvider)),
    );

    const bucket = Option.getOrThrow(maybeAttrs);
    expect(bucket.bucketName).toBe(CONTENT_BUCKET_NAME);
    expect(bucket.storageClass).toBe("Standard");
    expect(bucket.jurisdiction).toBe("default");
  });

  test("plans SkillSyncDb, ContentBucket, and the jive-skill-sync Worker offline with omitted domain", async () => {
    process.env[JIVE_ALCHEMY_OFFLINE_STATE_ENV] = "1";
    const entrypoint = resolve(import.meta.dir, "..", "alchemy.run.ts");
    const planned = await Effect.runPromise(
      Effect.gen(function* () {
        const stack = yield* Alchemist.importStack(entrypoint);
        return yield* Alchemist.plan({
          stack,
          operation: "deploy",
          stage: "test",
          dev: true,
        });
      }).pipe(Effect.scoped, Effect.provide(Alchemist.layer())),
    );

    expect(planned.stack).toEqual({ name: "jive-skill-sync", stage: "test" });
    expect(planned.resources.map((resource) => resource.fqn).sort()).toEqual(["ContentBucket", "JiveSkillSync", "SkillSyncDb"]);

    const maybeWorker = Option.fromUndefinedOr(planned.resources.find((resource) => resource.fqn === "JiveSkillSync"));
    expect(Option.isSome(maybeWorker)).toBeTrue();
    const rawWorker: unknown = Option.getOrThrow(maybeWorker);
    const maybeProps = Schema.decodeUnknownOption(Schema.Struct({ props: WorkerPlannedPropsSchema }))(rawWorker);
    if (Option.isSome(maybeProps)) {
      expect(maybeProps.value.props.name).toBe("jive-skill-sync");
      expect(maybeProps.value.props.workersDev).toBe(false);
      expect(maybeProps.value.props.assets).toBe("./public");
      expect(Option.isNone(maybeProps.value.props.domain)).toBeTrue();
      expect(Object.keys(maybeProps.value.props.env).sort()).toEqual([
        "CF_VERSION_METADATA",
        "CONTENT",
        "DB",
        "HUB",
        "SKILLS_REPOSITORY",
        "SKILLS_REPOSITORY_ORGANIZATION",
      ]);
    }
  });
});
