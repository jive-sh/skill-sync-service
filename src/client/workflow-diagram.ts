import type { ActivityData } from "workflow-renderer/dashboard/activity.ts";
import type { WorkflowGraph } from "../workflow-graphs";

type Workflow = ActivityData["workflow"];

/** Older daemons report only a graph. Keep every declared path, including retries and wildcard failures. */
export function workflowDiagram(graph: WorkflowGraph): Workflow {
  const inputs: Workflow["inputs"][number][] = [];
  const steps = graph.steps.map((step, index): Workflow["steps"][number] => {
    const node = { id: "step-" + index, title: step.name, description: step.description };
    if (step.workflow !== null) return { ...node, kind: "subworkflow", workflow: step.workflow };
    return { ...node, kind: step.kind === "agentic" ? "agent" : "code" };
  });
  const byName = new Map(steps.map(step => [step.title, step.id]));
  const edges = graph.edges.map(({ from, to, when }, index) => {
    let source = byName.get(from);
    if (!source) {
      source = "input-" + index;
      const failure = from === "a step fails";
      inputs.push({ id: source, name: "event", resource: failure ? "workflow.step" : "workflow.run",
        eventTypes: [failure ? "failed" : "started"] });
    }
    return { id: "edge-" + index, from: source, to: byName.get(to) ?? "end", ...(when && when !== "always" && { guard: when }) };
  });
  const ends = edges.some(edge => edge.to === "end") ? [{ id: "end", title: "End" }] : [];
  return { id: graph.name, title: graph.name, inputs, steps, edges, ends };
}
