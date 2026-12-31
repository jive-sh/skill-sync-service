import { Option } from "effect";
import type { ActivityData } from "workflow-renderer/dashboard/activity.ts";
import type { WorkflowGraph } from "../workflow-graphs";

type Workflow = ActivityData["workflow"];

/** Older daemons report only a graph. Keep every declared path, including retries and wildcard failures. */
export function workflowDiagram(graph: WorkflowGraph): Workflow {
  const inputs: Workflow["inputs"][number][] = [];
  const steps = graph.steps.map((step, index): Workflow["steps"][number] => {
    const node = { id: "step-" + index, title: step.name, description: step.description };
    const maybeSubworkflow = Option.fromNullOr(step.workflow);
    if (Option.isSome(maybeSubworkflow)) return { ...node, kind: "subworkflow", workflow: maybeSubworkflow.value };
    return { ...node, kind: step.kind === "agentic" ? "agent" : "code" };
  });
  const byName = new Map(steps.map((step) => [step.title, step.id]));
  const edges = graph.edges.map(({ from, to, when }, index) => {
    const maybeSource = Option.fromUndefinedOr(byName.get(from));
    let source: string;
    if (Option.isNone(maybeSource)) {
      source = "input-" + index;
      const failure = from === "a step fails";
      inputs.push({
        id: source,
        name: "event",
        resource: failure ? "workflow.step" : "workflow.run",
        eventTypes: [failure ? "failed" : "started"],
      });
    } else {
      source = maybeSource.value;
    }
    const target = Option.getOrElse(Option.fromUndefinedOr(byName.get(to)), () => "end");
    return { id: "edge-" + index, from: source, to: target, ...(when.length > 0 && when !== "always" ? { guard: when } : {}) };
  });
  const ends = edges.some((edge) => edge.to === "end") ? [{ id: "end", title: "End" }] : [];
  return { id: graph.name, title: graph.name, inputs, steps, edges, ends };
}
