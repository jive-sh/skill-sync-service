import { expect, test } from "bun:test";
import { workflowDiagram } from "../src/client/workflow-diagram";
import { decodeActivity } from "../src/workflow-activity";
import { Option } from "effect";
import { activity } from "./activity-fixture";

test("a legacy diagram keeps distinct triggers, retries, branches, child links, failures and labels", () => {
  const label = '<img src=x onerror="alert(1)"> & 🦊';
  const diagram = workflowDiagram({
    name: "Review", description: "",
    steps: [
      { name: "input-0", description: "", workflow: null, kind: "code" },
      { name: label, description: label, workflow: null, kind: "agentic" },
      { name: "end", description: "", workflow: "Inbox", kind: "code" },
    ],
    edges: [
      { from: "run starts", to: "input-0", when: "poll due" },
      { from: "run starts", to: "input-0", when: "new request" },
      { from: "input-0", to: label, when: "always" },
      { from: label, to: label, when: "retry" },
      { from: label, to: "end", when: "done" },
      { from: "end", to: "run ends", when: "done" },
      { from: "a step fails", to: "run ends", when: "try again" },
    ],
  });
  expect(diagram.inputs).toEqual([
    { id: "input-0", name: "event", resource: "workflow.run", eventTypes: ["started"] },
    { id: "input-1", name: "event", resource: "workflow.run", eventTypes: ["started"] },
    { id: "input-6", name: "event", resource: "workflow.step", eventTypes: ["failed"] },
  ]);
  expect(diagram.steps).toEqual([
    { id: "step-0", title: "input-0", description: "", kind: "code" },
    { id: "step-1", title: label, description: label, kind: "agent" },
    { id: "step-2", title: "end", description: "", kind: "subworkflow", workflow: "Inbox" },
  ]);
  expect(diagram.edges.map(({ from, to, guard }) => [from, to, guard])).toEqual([
    ["input-0", "step-0", "poll due"], ["input-1", "step-0", "new request"],
    ["step-0", "step-1", undefined], ["step-1", "step-1", "retry"],
    ["step-1", "step-2", "done"], ["step-2", "end", "done"], ["input-6", "end", "try again"],
  ]);
  expect(diagram.ends).toEqual([{ id: "end", title: "End" }]);
});

test("all three windows round trip and percentage measurements require a subscription and quota window", () => {
  const decoded = decodeActivity(JSON.parse(JSON.stringify(activity)));
  expect(Option.getOrThrow(decoded)).toEqual(activity);
  const unsafe = JSON.parse(JSON.stringify(activity));
  delete unsafe.runtime.workflow.windows["24"].usage[1].subscription;
  expect(Option.isNone(decodeActivity(unsafe))).toBeTrue();
});

test("a finished visit count can be omitted, unavailable or zero and must be a nonnegative integer when measured", () => {
  const snapshot = JSON.parse(JSON.stringify(activity));
  const window = snapshot.runtime.steps.Find.windows["24"];
  for (const valid of [null, 0, 2]) {
    window.finishedThrough = valid;
    expect(Option.getOrThrow(decodeActivity(snapshot))).toEqual(snapshot);
  }
  delete window.finishedThrough;
  expect(Option.getOrThrow(decodeActivity(snapshot))).toEqual(snapshot);
  for (const invalid of [-1, 1.5, "1"]) {
    window.finishedThrough = invalid;
    expect(Option.isNone(decodeActivity(snapshot))).toBeTrue();
  }
});

test("the renderer receives only valid endpoints and measurements for declared nodes", () => {
  const { workflow, runtime } = activity;
  for (const input of [
    { workflow: { ...workflow, steps: [...workflow.steps, ...workflow.steps] }, runtime },
    { workflow: { ...workflow, edges: [{ id: "orphan", from: "Find", to: "unknown" }] }, runtime },
    { workflow, runtime: { ...runtime, steps: { Unknown: runtime.workflow } } },
    { workflow, runtime: { ...runtime, workflow: { ...runtime.workflow, queued: [
      { id: "/Users/private/task", title: "Task", since: 0 },
    ] } } },
  ]) expect(Option.isNone(decodeActivity(input))).toBeTrue();
});
