import { Option } from "effect";
import { z } from "zod";

export const PipelineEventSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("PULL_REQUEST"),
    id: z.string().min(1),
    destinationBranch: z.string(),
  }),
  z.object({
    type: z.literal("COMMIT"),
  }),
  z.object({
    type: z.literal("DIRECT_WORKFLOW_RUN"),
  }),
]);

export const PipelineContextSchema = z.object({
  provider: z.enum(["Github", "Gitlab"]),
  repository: z.object({
    owner: z.string().min(1),
    name: z.string().min(1),
  }),
  sourceBranch: z.string(),
  sourceCommitSha: z.string().min(1),
  event: PipelineEventSchema,
});

export type PipelineContext = z.infer<typeof PipelineContextSchema>;

/** Parses and validates a required `JIVE_PIPELINE_CONTEXT` JSON string per `jive-sh/jive`'s `CICD_API.md`. */
export function parsePipelineContext(maybeRaw: Option.Option<string>): PipelineContext {
  if (Option.isNone(maybeRaw) || maybeRaw.value.trim() === "") {
    throw new Error("Missing JIVE_PIPELINE_CONTEXT environment variable.");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(maybeRaw.value);
  } catch (error) {
    throw new Error(`Invalid JIVE_PIPELINE_CONTEXT JSON: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
  const result = PipelineContextSchema.safeParse(parsed);
  if (!result.success) {
    const details = result.error.issues.map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`).join("; ");
    throw new Error(`Invalid JIVE_PIPELINE_CONTEXT schema: ${details}`);
  }
  return result.data;
}

/** Parses an optional `JIVE_PIPELINE_CONTEXT` JSON string, failing if present but malformed. */
export function parseOptionalPipelineContext(maybeRaw: Option.Option<string>): Option.Option<PipelineContext> {
  if (Option.isNone(maybeRaw) || maybeRaw.value.trim() === "") {
    return Option.none();
  }
  return Option.some(parsePipelineContext(maybeRaw));
}
