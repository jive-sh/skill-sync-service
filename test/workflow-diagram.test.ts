import { expect, test } from "bun:test";
import { BpmnModdle } from "bpmn-moddle";
import { workflowDiagram } from "../src/client/workflow-diagram";
import type { WorkflowGraph } from "../src/workflow-graphs";

interface Element {
  readonly id: string;
  readonly $type: string;
  readonly name?: string;
  readonly $attrs: Record<string, string>;
  readonly incoming?: Element[];
  readonly outgoing?: Element[];
  readonly sourceRef?: Element;
  readonly targetRef?: Element;
}

async function render(graph: WorkflowGraph) {
  const { xml, steps, edges } = await workflowDiagram(graph);
  const { rootElement, warnings } = await new BpmnModdle().fromXML(xml);
  expect(warnings).toEqual([]);
  const model = rootElement as {
    rootElements: [{ flowElements: Element[] }];
    diagrams: [{ plane: { planeElement: Array<{ bpmnElement: Element; waypoint?: unknown[] }> } }];
  };
  const elements = model.rootElements[0].flowElements;
  const drawn = new Map(model.diagrams[0].plane.planeElement.map((shape) => [shape.bpmnElement.id, shape]));
  expect([...steps.values()]).toEqual(graph.steps);
  expect([...edges.values()]).toEqual(graph.edges);
  for (const [id, step] of steps) {
    const task = drawn.get(id)!.bpmnElement;
    expect(task.$attrs["jive:export"]).toBe(id);
    expect(task.name).toBe(step.name);
  }
  for (const id of edges.keys()) {
    const line = drawn.get(id)!;
    expect(line.waypoint!.length).toBeGreaterThanOrEqual(2);
    expect(line.bpmnElement.sourceRef?.outgoing?.some((flow) => flow.id === id)).toBe(true);
    expect(line.bpmnElement.targetRef?.incoming?.some((flow) => flow.id === id)).toBe(true);
  }
  return { elements, steps, edges, xml };
}

test("independent child workflows can feed several queues, with a separate trigger and exit for each path", async () => {
  const { elements, steps, edges } = await render({
    name: "Comment watch", description: "",
    steps: ["Find", "Remind", "Deliver", "Feedback"].map((name) => ({
      name, kind: "code", description: "", workflow: name + " comments",
    })),
    edges: [
      { from: "run starts", to: "Find", when: "on its own trigger" },
      { from: "run starts", to: "Remind", when: "on its own trigger" },
      { from: "Find", to: "Deliver", when: "a reply is due" },
      { from: "Find", to: "Feedback", when: "there is feedback" },
      { from: "Remind", to: "Deliver", when: "a reply is overdue" },
      { from: "Feedback", to: "run ends", when: "handed over" },
      { from: "Deliver", to: "run ends", when: "delivered" },
    ],
  });
  expect(elements.filter((e) => e.$type === "bpmn:StartEvent")).toHaveLength(2);
  expect(elements.filter((e) => e.$type === "bpmn:EndEvent")).toHaveLength(2);
  expect(elements.some((e) => e.$type === "bpmn:ExclusiveGateway")).toBe(false);
  const find = elements.find((e) => e.name === "Find")!;
  expect(find.$type).toBe("bpmn:CallActivity");
  expect(steps.get(find.id)?.workflow).toBe("Find comments");
  expect(find.outgoing!.map((line) => line.targetRef?.name)).toEqual(["Deliver", "Feedback"]);
  expect(find.outgoing!.map((line) => edges.get(line.id)?.when)).toEqual(["a reply is due", "there is feedback"]);
});

test("two triggers, a retry and a wildcard failure keep their own conditions and destinations", async () => {
  const { elements } = await render({
    name: "Review", description: "",
    steps: [
      { name: "Pick", kind: "code", description: "", workflow: null },
      { name: "Review", kind: "agentic", description: "", workflow: null },
    ],
    edges: [
      { from: "run starts", to: "Pick", when: "poll due" },
      { from: "run starts", to: "Pick", when: "request received" },
      { from: "Pick", to: "Review", when: "always" },
      { from: "Review", to: "Review", when: "try again" },
      { from: "Review", to: "run ends", when: "approved" },
      { from: "a step fails", to: "run ends", when: "retry with fresh inputs" },
    ],
  });
  expect(elements.filter((e) => e.$type === "bpmn:StartEvent").map((e) => e.name))
    .toEqual(["poll due", "request received", "Any step fails"]);
  expect(elements.find((e) => e.name === "Pick")?.$type).toBe("bpmn:ServiceTask");
  const review = elements.find((e) => e.name === "Review")!;
  expect(review.$type).toBe("bpmn:Task");
  const decision = review.outgoing![0]!.targetRef!;
  expect(decision.$type).toBe("bpmn:ExclusiveGateway");
  expect(decision.outgoing!.map((line) => line.name)).toEqual(["try again", "approved"]);
  const merge = decision.outgoing![0]!.targetRef!;
  expect(merge.$type).toBe("bpmn:ExclusiveGateway");
  expect(merge.outgoing![0]!.targetRef?.id).toBe(review.id);
  const failure = elements.find((e) => e.name === "Any step fails")!.outgoing![0]!;
  expect(failure.name).toBe("retry with fresh inputs");
  expect(failure.targetRef?.$type).toBe("bpmn:EndEvent");
});

test("untrusted labels remain text even when they resemble XML, renderer IDs or each other", async () => {
  const label = 'A & "B" /><bpmn:task id="injected"/> 🦊';
  const { elements, xml } = await render({
    name: label, description: "",
    steps: [label, "A B", "A-B", "flow_0"].map((name) => ({ name, kind: "code", description: "", workflow: null })),
    edges: [
      { from: "run starts", to: label, when: label },
      { from: label, to: "A B", when: label },
      { from: "A B", to: "A-B", when: "always" },
      { from: "A-B", to: "flow_0", when: "always" },
      { from: "flow_0", to: "run ends", when: "done\u0000\ud800" },
    ],
  });
  expect(elements.filter((e) => e.name === label).map((e) => e.$type))
    .toEqual(["bpmn:StartEvent", "bpmn:ServiceTask", "bpmn:SequenceFlow"]);
  expect(elements.some((e) => e.id === "injected")).toBe(false);
  expect(xml).not.toMatch(/[\u0000\ud800]/u);
});
