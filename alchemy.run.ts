import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Alchemy from "alchemy";
import * as Provider from "alchemy/Provider";
import { Config, Effect, Layer, Option, Schema } from "effect";
import { registerDiscoveredWorkers, resolveBackendStateLayer } from "jive-abstract-backend-cloudflare";

export const CONTENT_BUCKET_NAME = "jive-skill-sync-content";

const UnmanagedR2AttrsSchema = Schema.Struct({
  location: Schema.OptionFromUndefinedOr(Schema.Never),
  locks: Schema.OptionFromUndefinedOr(Schema.Never),
  localUploads: Schema.OptionFromUndefinedOr(Schema.Never),
  publicDomain: Schema.OptionFromUndefinedOr(Schema.Never),
});

const unmanagedR2Attrs = Schema.encodeSync(UnmanagedR2AttrsSchema)({
  location: Option.none(),
  locks: Option.none(),
  localUploads: Option.none(),
  publicDomain: Option.none(),
});

const readAccountId = Config.String("CLOUDFLARE_ACCOUNT_ID").pipe(Config.withDefault("local"), Effect.orDie);

function resolveBucketName(maybeProps: Option.Option<Cloudflare.R2.BucketProps>, maybeOutput: Option.Option<Cloudflare.R2.Bucket["Attributes"]>): string {
  return Option.getOrElse(
    Option.orElse(
      Option.flatMap(maybeProps, (props) => Option.fromUndefinedOr(props.name)),
      () => Option.map(maybeOutput, (output) => output.bucketName),
    ),
    () => CONTENT_BUCKET_NAME,
  );
}

function makeBucketAttrs(bucketName: string, accountId: string): Cloudflare.R2.Bucket["Attributes"] {
  return {
    bucketName,
    storageClass: "Standard",
    jurisdiction: "default",
    accountId,
    domains: [],
    lifecycleRules: [],
    cors: [],
    ...unmanagedR2Attrs,
  };
}

/**
 * Binding-only provider for the pre-existing R2 bucket (`jive-skill-sync-content`).
 * The Jive Cloudflare OIDC deploy token is least-privilege (`Workers Scripts Write` + `D1 Write`) and intentionally
 * carries no R2 bucket-management permission, so Alchemy emits the `r2_bucket` Worker binding identically to Wrangler
 * without calling `/accounts/{id}/r2/buckets/...`.
 */
export const bindingOnlyR2BucketProvider = Provider.succeed(Cloudflare.R2.Bucket, {
  stables: ["bucketName", "accountId"],
  read: (input) =>
    Effect.map(readAccountId, (accountId) =>
      makeBucketAttrs(resolveBucketName(Option.fromUndefinedOr(input.olds), Option.fromUndefinedOr(input.output)), accountId),
    ),
  reconcile: (input) =>
    Effect.map(readAccountId, (accountId) =>
      makeBucketAttrs(resolveBucketName(Option.fromUndefinedOr(input.news), Option.fromUndefinedOr(input.output)), accountId),
    ),
  lookup: (props) => Effect.map(readAccountId, (accountId) => makeBucketAttrs(props.name, accountId)),
  delete: () => Effect.void,
});

const providers = Layer.merge(Cloudflare.providers(), bindingOnlyR2BucketProvider);
const state = resolveBackendStateLayer(Option.none(), Option.none());

export default Alchemy.Stack(
  "jive-skill-sync",
  { providers, state },
  Effect.gen(function* () {
    const db = yield* Cloudflare.D1.Database("SkillSyncDb", {
      name: "jive-skill-sync-db",
      migrations: "./migrations",
    });

    const content = yield* Cloudflare.R2.Bucket("ContentBucket", {
      name: CONTENT_BUCKET_NAME,
    });

    const workers = yield* registerDiscoveredWorkers({
      maybeRootDir: Option.none(),
      maybeWorkersDir: Option.none(),
      mode: "auto",
      workerProps: {
        "jive-skill-sync": {
          name: "jive-skill-sync",
          compatibility: {
            date: "2026-09-01",
          },
          observability: {
            enabled: true,
          },
          workersDev: false,
          assets: "./public",
          // `domain` is intentionally omitted: Alchemy leaves live custom-domain attachments (`skill-sync.jive.sh`)
          // untouched when `domain` is unset (`WorkerProvider.js`), avoiding `/zones` lookups outside the deploy
          // token's least-privilege `["Workers Scripts Write", "D1 Write"]` scope.
          env: {
            DB: db,
            CONTENT: content,
            HUB: Cloudflare.DurableObject("Hub", { storage: "sqlite" }),
            CF_VERSION_METADATA: Cloudflare.Workers.VersionMetadata(),
            SKILLS_REPOSITORY: "ozyman42/skills",
            SKILLS_REPOSITORY_ORGANIZATION: "ozyman42",
          },
        },
      },
    });

    return {
      dbId: db.databaseId,
      bucketName: content.bucketName,
      workers,
    };
  }),
);
