import { parseOptionalPipelineContext, type PipelineContext } from "./pipeline-context";

export interface BuildTask {
  readonly id: string;
  readonly runsOn: string;
  readonly requiredSecrets: readonly string[];
}

export interface AssembleConfig {
  readonly runsOn: string;
  readonly requiredSecrets: readonly string[];
}

export interface BuildPlan {
  readonly tasks: readonly BuildTask[];
  readonly ordering: "parallel" | "sequential";
  readonly assemble?: AssembleConfig;
}

const RUNS_ON = "ubuntu-latest";

/** Computes the plan-driven `BuildPlan` for `@jive-sh/skill-sync-service` across pushes, PRs, and manual runs. */
export function buildPlan(context?: PipelineContext): BuildPlan {
  if (
    context !== undefined &&
    context.event.type !== "PULL_REQUEST" &&
    context.event.type !== "COMMIT" &&
    context.event.type !== "DIRECT_WORKFLOW_RUN"
  ) {
    return { tasks: [], ordering: "parallel" };
  }
  return {
    tasks: [{ id: "base", runsOn: RUNS_ON, requiredSecrets: [] }],
    ordering: "parallel",
    assemble: { runsOn: RUNS_ON, requiredSecrets: [] },
  };
}

if (import.meta.main) {
  try {
    const context = parseOptionalPipelineContext(process.env.JIVE_PIPELINE_CONTEXT);
    process.stdout.write(`${JSON.stringify(buildPlan(context))}\n`);
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  }
}
