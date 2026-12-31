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
 * Provider for the pre-existing R2 bucket (`jive-skill-sync-content`), which this stack no longer declares or binds: skill
 * files sync through the GitHub repository and the service holds none. It stays registered because Alchemy deletes a
 * resource whose declaration is gone through the provider registered for its type, and Cloudflare's own R2 provider would
 * call `/accounts/{id}/r2/buckets/...` to delete the bucket. The Jive Cloudflare OIDC deploy token is least-privilege
 * (`Workers Scripts Write` + `D1 Write`) and carries no R2 permission. This provider's `delete` does nothing, so the deploy
 * that drops `ContentBucket` only forgets it. Emptying and deleting the bucket is a step of its own, outside every deploy.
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
      workers,
    };
  }),
);
