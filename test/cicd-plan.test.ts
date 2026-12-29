import { expect, test } from "bun:test";
import { join } from "node:path";
import { buildPlan, type BuildPlan } from "../ci/build-plan";
import { deployPlan, type UnifiedDeployPlan } from "../ci/deploy-plan";
import { parseOptionalPipelineContext, parsePipelineContext, type PipelineContext } from "../ci/pipeline-context";

const repoRoot = join(import.meta.dir, "..");

function makeContext(overrides: Partial<PipelineContext> = {}): PipelineContext {
  return {
    provider: "Github",
    repository: { owner: "jive-sh", name: "skill-sync-service" },
    sourceBranch: "main",
    sourceCommitSha: "9c95f486de24aad77249904701147ccdc1959797",
    event: { type: "COMMIT" },
    ...overrides,
  };
}

function runScript(script: string, pipelineContext?: string) {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && key !== "JIVE_PIPELINE_CONTEXT") {
      env[key] = value;
    }
  }
  if (pipelineContext !== undefined) {
    env.JIVE_PIPELINE_CONTEXT = pipelineContext;
  }
  const result = Bun.spawnSync(["bun", script], {
    cwd: repoRoot,
    env,
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    exitCode: result.exitCode,
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
  };
}

const expectedBuildPlan: BuildPlan = {
  tasks: [{ id: "base", runsOn: "ubuntu-latest", requiredSecrets: [] }],
  ordering: "parallel",
  assemble: { runsOn: "ubuntu-latest", requiredSecrets: [] },
};

const expectedProductionDeployPlan: UnifiedDeployPlan = {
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
};

const expectedEmptyDeployPlan: UnifiedDeployPlan = {
  tasks: [],
  ordering: "sequential",
};

test("buildPlan returns the single base task for COMMIT, DIRECT_WORKFLOW_RUN, PULL_REQUEST, and local runs", () => {
  expect(buildPlan(makeContext({ sourceBranch: "main", event: { type: "COMMIT" } }))).toEqual(expectedBuildPlan);
  expect(buildPlan(makeContext({ sourceBranch: "main", event: { type: "DIRECT_WORKFLOW_RUN" } }))).toEqual(expectedBuildPlan);
  expect(buildPlan(makeContext({ sourceBranch: "verify/build-plan-aot", event: { type: "COMMIT" } }))).toEqual(expectedBuildPlan);
  expect(
    buildPlan(
      makeContext({
        sourceBranch: "feature/example",
        event: { type: "PULL_REQUEST", id: "42", destinationBranch: "main" },
      }),
    ),
  ).toEqual(expectedBuildPlan);
  expect(buildPlan(undefined)).toEqual(expectedBuildPlan);
});

test("ci/build-plan.ts emits pure JSON on stdout and rejects malformed context on stderr", () => {
  const localRun = runScript("ci/build-plan.ts");
  expect(localRun.exitCode).toBe(0);
  expect(localRun.stderr).toBe("");
  expect(JSON.parse(localRun.stdout)).toEqual(expectedBuildPlan);
  expect(localRun.stdout).toBe(`${JSON.stringify(expectedBuildPlan)}\n`);

  const prContext = JSON.stringify(
    makeContext({
      sourceBranch: "verify/build-plan-aot",
      event: { type: "PULL_REQUEST", id: "10", destinationBranch: "main" },
    }),
  );
  const prRun = runScript("ci/build-plan.ts", prContext);
  expect(prRun.exitCode).toBe(0);
  expect(prRun.stderr).toBe("");
  expect(JSON.parse(prRun.stdout)).toEqual(expectedBuildPlan);

  const invalidJsonRun = runScript("ci/build-plan.ts", "{not-json");
  expect(invalidJsonRun.exitCode).toBe(1);
  expect(invalidJsonRun.stdout).toBe("");
  expect(invalidJsonRun.stderr).toContain("Invalid JIVE_PIPELINE_CONTEXT JSON");

  const invalidSchemaRun = runScript(
    "ci/build-plan.ts",
    JSON.stringify({ ...makeContext(), event: { type: "TAG_PUSH" } }),
  );
  expect(invalidSchemaRun.exitCode).toBe(1);
  expect(invalidSchemaRun.stdout).toBe("");
  expect(invalidSchemaRun.stderr).toContain("Invalid JIVE_PIPELINE_CONTEXT schema");
});

test("deployPlan schedules Production only for main COMMIT and main DIRECT_WORKFLOW_RUN", () => {
  expect(deployPlan(makeContext({ sourceBranch: "main", event: { type: "COMMIT" } }))).toEqual(expectedProductionDeployPlan);
  expect(deployPlan(makeContext({ sourceBranch: "main", event: { type: "DIRECT_WORKFLOW_RUN" } }))).toEqual(expectedProductionDeployPlan);

  expect(deployPlan(makeContext({ sourceBranch: "verify/build-plan-aot", event: { type: "COMMIT" } }))).toEqual(expectedEmptyDeployPlan);
  expect(deployPlan(makeContext({ sourceBranch: "verify/build-plan-aot", event: { type: "DIRECT_WORKFLOW_RUN" } }))).toEqual(
    expectedEmptyDeployPlan,
  );
  expect(
    deployPlan(
      makeContext({
        sourceBranch: "verify/build-plan-aot",
        event: { type: "PULL_REQUEST", id: "42", destinationBranch: "main" },
      }),
    ),
  ).toEqual(expectedEmptyDeployPlan);
  expect(
    deployPlan(
      makeContext({
        sourceBranch: "main",
        event: { type: "PULL_REQUEST", id: "43", destinationBranch: "main" },
      }),
    ),
  ).toEqual(expectedEmptyDeployPlan);
});

test("ci/deploy-plan.ts emits pure JSON for valid contexts and fails closed on missing or invalid context", () => {
  const mainCommitRun = runScript(
    "ci/deploy-plan.ts",
    JSON.stringify(makeContext({ sourceBranch: "main", event: { type: "COMMIT" } })),
  );
  expect(mainCommitRun.exitCode).toBe(0);
  expect(mainCommitRun.stderr).toBe("");
  expect(mainCommitRun.stdout).toBe(`${JSON.stringify(expectedProductionDeployPlan)}\n`);

  const mainDispatchRun = runScript(
    "ci/deploy-plan.ts",
    JSON.stringify(makeContext({ sourceBranch: "main", event: { type: "DIRECT_WORKFLOW_RUN" } })),
  );
  expect(mainDispatchRun.exitCode).toBe(0);
  expect(mainDispatchRun.stderr).toBe("");
  expect(mainDispatchRun.stdout).toBe(`${JSON.stringify(expectedProductionDeployPlan)}\n`);

  const branchRun = runScript(
    "ci/deploy-plan.ts",
    JSON.stringify(makeContext({ sourceBranch: "verify/build-plan-aot", event: { type: "COMMIT" } })),
  );
  expect(branchRun.exitCode).toBe(0);
  expect(branchRun.stderr).toBe("");
  expect(branchRun.stdout).toBe(`${JSON.stringify(expectedEmptyDeployPlan)}\n`);

  const prRun = runScript(
    "ci/deploy-plan.ts",
    JSON.stringify(
      makeContext({
        sourceBranch: "feature/test",
        event: { type: "PULL_REQUEST", id: "10", destinationBranch: "main" },
      }),
    ),
  );
  expect(prRun.exitCode).toBe(0);
  expect(prRun.stderr).toBe("");
  expect(prRun.stdout).toBe(`${JSON.stringify(expectedEmptyDeployPlan)}\n`);

  const missingRun = runScript("ci/deploy-plan.ts");
  expect(missingRun.exitCode).toBe(1);
  expect(missingRun.stdout).toBe("");
  expect(missingRun.stderr).toContain("Missing JIVE_PIPELINE_CONTEXT");

  const invalidRun = runScript("ci/deploy-plan.ts", "{bad");
  expect(invalidRun.exitCode).toBe(1);
  expect(invalidRun.stdout).toBe("");
  expect(invalidRun.stderr).toContain("Invalid JIVE_PIPELINE_CONTEXT JSON");
});

test("pipeline context parsers validate required and optional contexts", () => {
  expect(parseOptionalPipelineContext(undefined)).toBeUndefined();
  expect(parseOptionalPipelineContext("   ")).toBeUndefined();
  expect(() => parsePipelineContext(undefined)).toThrow("Missing JIVE_PIPELINE_CONTEXT");
  expect(() => parsePipelineContext("")).toThrow("Missing JIVE_PIPELINE_CONTEXT");
  expect(() => parsePipelineContext("{")).toThrow("Invalid JIVE_PIPELINE_CONTEXT JSON");
  expect(() => parsePipelineContext(JSON.stringify({ provider: "Github" }))).toThrow("Invalid JIVE_PIPELINE_CONTEXT schema");
  expect(parsePipelineContext(JSON.stringify(makeContext()))).toEqual(makeContext());
});
