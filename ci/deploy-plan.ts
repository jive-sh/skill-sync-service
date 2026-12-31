import { Option } from "effect";
import { parsePipelineContext, type PipelineContext } from "./pipeline-context";

export interface DeployTask {
  readonly name: string;
  readonly environment: string;
  readonly url: string;
  readonly runsOn: string;
  readonly requiredSecrets: readonly string[];
}

export interface UnifiedDeployPlan {
  readonly tasks: readonly DeployTask[];
  readonly ordering: "parallel" | "sequential";
}

const PRODUCTION_URL = "https://skill-sync.jive.sh/";
const RUNS_ON = "ubuntu-latest";

/**
 * Computes the unified `UnifiedDeployPlan` for `@jive-sh/skill-sync-service`.
 * Only pushes and manual workflow runs on `main` schedule a Production deployment.
 */
export function deployPlan(context: PipelineContext): UnifiedDeployPlan {
  if ((context.event.type === "COMMIT" || context.event.type === "DIRECT_WORKFLOW_RUN") && context.sourceBranch === "main") {
    return {
      tasks: [
        {
          name: "Deploy to Production",
          environment: "Production",
          url: PRODUCTION_URL,
          runsOn: RUNS_ON,
          requiredSecrets: [],
        },
      ],
      ordering: "sequential",
    };
  }
  return { tasks: [], ordering: "sequential" };
}

if (import.meta.main) {
  try {
    const context = parsePipelineContext(Option.fromUndefinedOr(process.env["JIVE_PIPELINE_CONTEXT"]));
    process.stdout.write(`${JSON.stringify(deployPlan(context))}\n`);
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  }
}
