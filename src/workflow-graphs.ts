import { Schema } from "effect";

// Only declaration metadata crosses the dashboard boundary. The hub also limits the whole
// catalogue to 64 KiB. Never accept XML, markup, task data or a source URL from a computer.
const name = Schema.NonEmptyString.check(Schema.isMaxLength(256));
const Step = Schema.Struct({
  name,
  description: Schema.String,
  kind: Schema.Literals(["agentic", "code"]),
  workflow: Schema.NullOr(name),
});
const Edge = Schema.Struct({ from: name, to: name, when: Schema.String });
const WorkflowGraph = Schema.Struct({
  name,
  description: Schema.String,
  steps: Schema.Array(Step).check(Schema.isMaxLength(256)),
  edges: Schema.Array(Edge).check(Schema.isMaxLength(1024)),
}).check(
  Schema.makeFilter(({ steps, edges }) => {
    const names = new Set(steps.map((step) => step.name));
    return (
      names.size === steps.length &&
      !["run starts", "run ends", "a step fails"].some((key) => names.has(key)) &&
      edges.every(({ from, to }) => (names.has(from) || from === "run starts" || from === "a step fails") && (names.has(to) || to === "run ends"))
    );
  }),
);
export type WorkflowGraph = typeof WorkflowGraph.Type;
export const WorkflowGraphs = Schema.Array(WorkflowGraph).check(
  Schema.isMaxLength(256),
  Schema.makeFilter((graphs) => new Set(graphs.map((graph) => graph.name)).size === graphs.length),
);
export const decodeWorkflowGraphs = Schema.decodeUnknownOption(WorkflowGraphs, { onExcessProperty: "error" });
