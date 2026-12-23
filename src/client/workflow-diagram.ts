import { BpmnModdle } from "bpmn-moddle";
import { layOutBpmn } from "workflow-renderer/dashboard/layout.ts";
import type { WorkflowGraph } from "../workflow-graphs";

interface WorkflowDiagram {
  readonly xml: string;
  readonly steps: Map<string, WorkflowGraph["steps"][number]>;
  readonly edges: Map<string, WorkflowGraph["edges"][number]>;
}

// Moddle escapes text when writing XML. Replace only characters XML 1.0 cannot represent.
const label = (text: string) => text.replace(/[^\t\n\r\u0020-\ud7ff\ue000-\ufffd\u{10000}-\u{10ffff}]/gu, "�");

/** Adapt the daemon's step graph to the platform viewer. Only declared arrows have a condition to open in the panel. */
export async function workflowDiagram(graph: WorkflowGraph): Promise<WorkflowDiagram> {
  const model = new BpmnModdle();
  const nodes: unknown[] = [];
  const flows: unknown[] = [];
  const steps = new Map(graph.steps.map((step, index) => [`step_${index}`, step]));
  const edges = new Map(graph.edges.map((edge, index) => [`flow_${index}`, edge]));
  const node = ({ type, id, name, kind }: { type: string; id: string; name?: string; kind?: string }) => {
    const incoming: unknown[] = [];
    const outgoing: unknown[] = [];
    const element = model.create(type, {
      id, name: name === undefined ? undefined : label(name), incoming, outgoing,
      ...(kind === undefined ? {} : { "jive:kind": kind, "jive:export": id }),
    });
    nodes.push(element);
    return { element, incoming, outgoing };
  };
  type Node = ReturnType<typeof node>;
  const connect = ({ id, from, to, when }: { id: string; from: Node; to: Node; when?: string }) => {
    const flow = model.create("bpmn:SequenceFlow", {
      id, sourceRef: from.element, targetRef: to.element, name: when === undefined ? undefined : label(when),
    });
    from.outgoing.push(flow);
    to.incoming.push(flow);
    flows.push(flow);
  };

  // Keep the declaration order so the layout routes retries back to earlier steps.
  const starts = new Map<string, Node>();
  for (const [id, edge] of edges) {
    if (edge.from === "run starts") starts.set(id, node({ type: "bpmn:StartEvent", id: `start_${id}`, name: edge.when === "on its own trigger" ? "Own trigger" : edge.when || "Run starts" }));
  }

  // Child workflows supply tasks independently. One comment can create tasks in several queues.
  const handoffs = graph.steps.length > 0 && graph.steps.every((step) => step.workflow !== null);
  const entries = new Map<string, Node>();
  const exits = new Map<string, Node>();
  for (const [id, step] of steps) {
    const merge = !handoffs && graph.edges.filter((edge) => edge.to === step.name).length > 1;
    const branch = !handoffs && graph.edges.filter((edge) => edge.from === step.name).length > 1;
    const entry = merge ? node({ type: "bpmn:ExclusiveGateway", id: `merge_${id}` }) : undefined;
    const kind = step.workflow !== null ? "workflow" : step.kind === "agentic" ? "agent" : "code";
    const type = kind === "workflow" ? "bpmn:CallActivity" : kind === "agent" ? "bpmn:Task" : "bpmn:ServiceTask";
    const task = node({ type, id, name: step.name, kind });
    const exit = branch ? node({ type: "bpmn:ExclusiveGateway", id: `decision_${id}`, name: `${step.name}?` }) : undefined;
    if (entry) connect({ id: `enter_${id}`, from: entry, to: task });
    if (exit) connect({ id: `leave_${id}`, from: task, to: exit });
    entries.set(step.name, entry ?? task);
    exits.set(step.name, exit ?? task);
  }
  if (graph.edges.some((edge) => edge.from === "a step fails")) {
    exits.set("a step fails", node({ type: "bpmn:StartEvent", id: "failure", name: "Any step fails" }));
  }
  if (!handoffs && graph.edges.some((edge) => edge.to === "run ends")) {
    entries.set("run ends", node({ type: "bpmn:EndEvent", id: "end", name: "Run ends" }));
  }

  for (const [id, edge] of edges) {
    const from = starts.get(id) ?? exits.get(edge.from);
    const to = handoffs && edge.to === "run ends" ? node({ type: "bpmn:EndEvent", id: `end_${id}` }) : entries.get(edge.to);
    if (!from || !to) throw new Error("A workflow connection refers to a missing step.");
    const when = handoffs || starts.has(id) || edge.when === "always" ? undefined : edge.when;
    connect({ id, from, to, when });
  }

  const process = model.create("bpmn:Process", { id: "process", isExecutable: false, flowElements: [...nodes, ...flows] });
  const definitions = model.create("bpmn:Definitions", {
    id: "definitions", targetNamespace: "https://jive.sh/workflows", "xmlns:jive": "https://jive.sh/schema/workflow/1",
    rootElements: [process],
  });
  const document = await model.toXML(definitions);
  const layout = await layOutBpmn(document.xml, { reserveBadgeSpace: false });
  if (layout.shapes !== nodes.length || layout.lines !== flows.length) throw new Error("The diagram is missing a step or connection.");
  return { xml: layout.xml, steps, edges };
}
