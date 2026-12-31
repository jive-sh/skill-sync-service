import { Option } from "effect";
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
  readonly assemble: Option.Option<AssembleConfig>;
}

const RUNS_ON = "ubuntu-latest";

/** Computes the plan-driven `BuildPlan` for `@jive-sh/skill-sync-service` across pushes, PRs, and manual runs. */
export function buildPlan(maybeContext: Option.Option<PipelineContext> = Option.none()): BuildPlan {
  if (
    Option.isSome(maybeContext) &&
    maybeContext.value.event.type !== "PULL_REQUEST" &&
    maybeContext.value.event.type !== "COMMIT" &&
    maybeContext.value.event.type !== "DIRECT_WORKFLOW_RUN"
  ) {
    return { tasks: [], ordering: "parallel", assemble: Option.none() };
  }
  return {
    tasks: [{ id: "base", runsOn: RUNS_ON, requiredSecrets: [] }],
    ordering: "parallel",
    assemble: Option.some({ runsOn: RUNS_ON, requiredSecrets: [] }),
  };
}

if (import.meta.main) {
  try {
    const maybeContext = parseOptionalPipelineContext(Option.fromUndefinedOr(process.env["JIVE_PIPELINE_CONTEXT"]));
    const plan = buildPlan(maybeContext);
    const serialized = {
      tasks: plan.tasks,
      ordering: plan.ordering,
      ...Option.match(plan.assemble, { onNone: () => ({}), onSome: (assemble) => ({ assemble }) }),
    };
    process.stdout.write(`${JSON.stringify(serialized)}\n`);
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  }
}
