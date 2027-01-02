import { expect, test } from "bun:test";
import { Option, Schema } from "effect";
import { decodeWorkflowGraphs, WorkflowGraphs } from "../src/workflow-graphs";

const nullWorkflow = Schema.encodeSync(Schema.Struct({ workflow: Schema.OptionFromNullOr(Schema.Never) }))({ workflow: Option.none() });
type Step = (typeof WorkflowGraphs.Encoded)[number]["steps"][number];
const step: Step = { name: "Read", description: "", kind: "code", ...nullWorkflow };
const edge = { from: "run starts", to: step.name, when: "" };
const graph = { name: "Inbox", description: "", steps: [step], edges: [edge] };

test("graph declarations round-trip null and named workflows, retries and failure paths", () => {
  const review: Step = { name: "Review", description: "Check the message", kind: "agentic", workflow: "Triage" };
  const input = [
    {
      ...graph,
      steps: [step, review],
      edges: [
        edge,
        { from: step.name, to: review.name, when: "ready" },
        { from: review.name, to: step.name, when: "retry" },
        { from: "a step fails", to: step.name, when: "recover" },
        { from: review.name, to: "run ends", when: "done" },
      ],
    },
    { ...graph, name: "Triage" },
  ];
  const decoded = Option.getOrThrow(decodeWorkflowGraphs(input));
  expect(Schema.encodeSync(WorkflowGraphs)(decoded)).toEqual(input);
  expect(decodeWorkflowGraphs([])).toEqual(Option.some([]));
});

const tooLong = "x".repeat(257);
test.each([
  { reason: "extra graph key", input: { ...graph, task: "private" } },
  { reason: "extra step key", input: { ...graph, steps: [{ ...step, args: {} }] } },
  { reason: "extra edge key", input: { ...graph, edges: [{ ...edge, source: "private" }] } },
  { reason: "empty graph name", input: { ...graph, name: "" } },
  { reason: "long graph name", input: { ...graph, name: tooLong } },
  { reason: "empty step name", input: { ...graph, steps: [{ ...step, name: "" }], edges: [] } },
  { reason: "long step name", input: { ...graph, steps: [{ ...step, name: tooLong }], edges: [] } },
  { reason: "unknown kind", input: { ...graph, steps: [{ ...step, kind: "agent" }] } },
  { reason: "missing workflow", input: { ...graph, steps: [{ name: step.name, description: "", kind: "code" }] } },
  { reason: "empty workflow", input: { ...graph, steps: [{ ...step, workflow: "" }] } },
  { reason: "long workflow", input: { ...graph, steps: [{ ...step, workflow: tooLong }] } },
  { reason: "duplicate step name", input: { ...graph, steps: [step, { ...step, description: "Different" }] } },
  { reason: "non-string condition", input: { ...graph, edges: [{ ...edge, when: false }] } },
  { reason: "unknown source", input: { ...graph, edges: [{ ...edge, from: "Missing" }] } },
  { reason: "unknown target", input: { ...graph, edges: [{ ...edge, to: "Missing" }] } },
  { reason: "end as source", input: { ...graph, edges: [{ ...edge, from: "run ends" }] } },
  { reason: "start as target", input: { ...graph, edges: [{ ...edge, to: "run starts" }] } },
  { reason: "failure as target", input: { ...graph, edges: [{ ...edge, to: "a step fails" }] } },
])("rejects $reason", ({ input }) => {
  expect(Option.isNone(decodeWorkflowGraphs([input]))).toBeTrue();
});

test.each([{ name: "run starts" }, { name: "run ends" }, { name: "a step fails" }])("reserves $name as a step name", ({ name }) => {
  expect(Option.isNone(decodeWorkflowGraphs([{ ...graph, steps: [{ ...step, name }], edges: [] }]))).toBeTrue();
});

test("workflow names are unique even when the declarations differ", () => {
  expect(Option.isNone(decodeWorkflowGraphs([graph, { ...graph, description: "Other" }]))).toBeTrue();
});

test("accepts the exact declaration limits and rejects the next workflow, step or edge", () => {
  const name = "🦊".repeat(128);
  const steps = [{ ...step, name, workflow: name }, ...Array.from({ length: 255 }, (_, index) => ({ ...step, name: String(index) }))];
  const edges = Array.from({ length: 1024 }, () => ({ from: name, to: name, when: "" }));
  const full = { name, description: "", steps, edges };
  const graphs = Array.from({ length: 256 }, (_, index) => ({ name: String(index), description: "", steps: [], edges: [] }));
  expect(Option.isSome(decodeWorkflowGraphs(graphs))).toBeTrue();
  expect(Option.isSome(decodeWorkflowGraphs([full]))).toBeTrue();
  expect(Option.isNone(decodeWorkflowGraphs([...graphs, graph]))).toBeTrue();
  expect(Option.isNone(decodeWorkflowGraphs([{ ...full, steps: [...steps, step] }]))).toBeTrue();
  expect(Option.isNone(decodeWorkflowGraphs([{ ...full, edges: [...edges, { ...edge, to: name }] }]))).toBeTrue();
});
