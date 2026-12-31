import { Option, Schema } from "effect";
import type { Hub } from "./hub";

export interface Env {
  readonly DB: D1Database;
  readonly HUB: DurableObjectNamespace<Hub>;
  readonly CF_VERSION_METADATA: WorkerVersionMetadata;
  readonly CONTENT: R2Bucket;
}

const CommentSourcesEnv = Schema.Struct({ COMMENT_SOURCES: Schema.String });
const DevTokenEnv = Schema.Struct({ DEV_TOKEN: Schema.NonEmptyString });
const SkillsRepositoryEnv = Schema.Struct({ SKILLS_REPOSITORY: Schema.String });
const SkillsRepositoryOrgEnv = Schema.Struct({ SKILLS_REPOSITORY_ORGANIZATION: Schema.String });

/** Worker secret. Only operations can bind an organization source to a device. */
export const commentSourcesOf = (env: Env): Option.Option<string> =>
  Option.map(Schema.decodeUnknownOption(CommentSourcesEnv)(env), ({ COMMENT_SOURCES }) => COMMENT_SOURCES);

/**
 * Only set in `.dev.vars`, never in a deployment. A passkey ceremony needs a real browser and a real
 * authenticator, so without an escape hatch the service would be untestable locally — and weakening
 * the real auth path to make tests pass is how the real auth path stops being real.
 */
export const devTokenOf = (env: Env): Option.Option<string> => Option.map(Schema.decodeUnknownOption(DevTokenEnv)(env), ({ DEV_TOKEN }) => DEV_TOKEN);

/**
 * Worker variables, in `wrangler.jsonc`: the GitHub repository (`<owner>/<name>`) daemons sync skills through, and the
 * Jive organization whose key reaches it over SSH (`skills-repository.ts`). Unset, daemons sync files through this service.
 */
export const skillsRepositoryVarsOf = (env: Env): { readonly maybeRepository: Option.Option<string>; readonly maybeOrganization: Option.Option<string> } => ({
  maybeRepository: Option.map(Schema.decodeUnknownOption(SkillsRepositoryEnv)(env), ({ SKILLS_REPOSITORY }) => SKILLS_REPOSITORY),
  maybeOrganization: Option.map(
    Schema.decodeUnknownOption(SkillsRepositoryOrgEnv)(env),
    ({ SKILLS_REPOSITORY_ORGANIZATION }) => SKILLS_REPOSITORY_ORGANIZATION,
  ),
});

const FigmaAppEnv = Schema.Struct({ FIGMA_CLIENT_ID: Schema.NonEmptyString, FIGMA_CLIENT_SECRET: Schema.NonEmptyString });

/**
 * Worker secrets: the client ID and secret of the private Figma OAuth app the comment watch signs in with
 * (`oauth/figma.ts`). Figma needs the secret to give and renew tokens, so it stays here and no daemon holds it. Unset,
 * Figma sign-in says it is not set up.
 */
export const figmaAppOf = (env: Env): Option.Option<{ readonly clientId: string; readonly clientSecret: string }> =>
  Option.map(Schema.decodeUnknownOption(FigmaAppEnv)(env), ({ FIGMA_CLIENT_ID, FIGMA_CLIENT_SECRET }) => ({
    clientId: FIGMA_CLIENT_ID,
    clientSecret: FIGMA_CLIENT_SECRET,
  }));
