import { expect, test } from "bun:test";
import { Option, Schema } from "effect";
import { workflowDiagram } from "../../src/client/workflow-diagram";
import { decodeActivity } from "../../src/workflow-activity";
import { activity, groupedActivity, modelReadings } from "./activity-fixture";

const nullWorkflow = Schema.encodeSync(Schema.Struct({ workflow: Schema.OptionFromNullOr(Schema.String) }))({ workflow: Option.none() });
const nullValue = (): unknown => JSON.parse("null");

test("a legacy diagram keeps distinct triggers, retries, branches, child links, failures and labels", () => {
  const label = '<img src=x onerror="alert(1)"> & 🦊';
  const diagram = workflowDiagram({
    name: "Review",
    description: "",
    steps: [
      { name: "input-0", description: "", ...nullWorkflow, kind: "code" },
      { name: label, description: label, ...nullWorkflow, kind: "agentic" },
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
  expect(diagram.edges.map((edge) => [edge.from, edge.to, Option.fromUndefinedOr(edge.guard)])).toEqual([
    ["input-0", "step-0", Option.some("poll due")],
    ["input-1", "step-0", Option.some("new request")],
    ["step-0", "step-1", Option.none()],
    ["step-1", "step-1", Option.some("retry")],
    ["step-1", "step-2", Option.some("done")],
    ["step-2", "end", Option.some("done")],
    ["input-6", "end", Option.some("try again")],
  ]);
  expect(Option.fromUndefinedOr(diagram.ends)).toEqual(Option.some([{ id: "end", title: "End" }]));
});

test("all three windows round trip and percentage measurements require a subscription and quota window", () => {
  const maybeDecoded = decodeActivity(JSON.parse(JSON.stringify(activity)));
  expect(Option.getOrThrow(maybeDecoded)).toEqual(activity);
  const unsafe = structuredClone(activity);
  const { subscription: _dropped, ...usageWithoutSubscription } = unsafe.runtime.workflow.windows[24].usage[1];
  const mutated = {
    ...unsafe,
    runtime: {
      ...unsafe.runtime,
      workflow: {
        ...unsafe.runtime.workflow,
        windows: {
          ...unsafe.runtime.workflow.windows,
          24: {
            ...unsafe.runtime.workflow.windows[24],
            usage: [unsafe.runtime.workflow.windows[24].usage[0], usageWithoutSubscription],
          },
        },
      },
    },
  };
  expect(Option.isNone(decodeActivity(mutated))).toBeTrue();
});

test("group assignments, observed averages and public model readings survive the wire", () => {
  const { workflow, runtime } = groupedActivity;
  const writing = modelReadings.writing;
  for (const snapshot of [
    groupedActivity,
    { workflow, runtime: activity.runtime },
    {
      workflow,
      runtime: {
        ...runtime,
        modelGroups: {
          writing: {
            active: 0,
            choices: [
              {
                ...writing.choices[0],
                subscription: { id: 0, plan: "Claude Max" },
                windows: [{ window: "5h", remainingPercent: 28, resetsAt: 1_800_000_000_000 }],
              },
              { ...writing.choices[1], subscription: { id: 1 } },
            ],
          },
        },
      },
    },
    {
      workflow,
      runtime: {
        ...runtime,
        modelGroups: {
          writing: {
            active: nullValue(),
            choices: [
              { ...writing.choices[0], windows: nullValue() },
              { icon: "", name: writing.choices[1].name },
            ],
          },
        },
      },
    },
    {
      workflow: {
        ...workflow,
        steps: [
          { ...workflow.steps[0], models: [{ ...modelReadings.screening.choices[0], kind: "classification" }] },
          { ...workflow.steps[1], models: writing.choices },
        ],
      },
      runtime,
    },
  ]) {
    expect(Option.getOrThrow(decodeActivity(JSON.parse(JSON.stringify(snapshot))))).toEqual(JSON.parse(JSON.stringify(snapshot)));
  }
});

test("averages are optional, finite and nonnegative, including account measurements", () => {
  const { workflow, runtime } = groupedActivity;
  const day = runtime.workflow.windows[24];
  for (const average of [0, 0.25, nullValue(), -1, Infinity, Number.NaN, "0"]) {
    for (const reading of [
      { ...day, time: { ...day.time, average } },
      { ...day, usage: day.usage.map((row) => ({ ...row, stats: { ...row.stats, average } })) },
    ]) {
      const snapshot = {
        workflow,
        runtime: {
          ...runtime,
          workflow: {
            ...runtime.workflow,
            windows: { ...runtime.workflow.windows, 24: reading },
          },
        },
      };
      const maybeDecoded = decodeActivity(snapshot);
      if (average === 0 || average === 0.25) expect(Option.getOrThrow(maybeDecoded)).toEqual(JSON.parse(JSON.stringify(snapshot)));
      else expect(Option.isNone(maybeDecoded)).toBeTrue();
    }
  }
});

test("a model reading belongs to its declared group, kind, connector and priority slot", () => {
  const { workflow, runtime } = groupedActivity;
  const { writing } = modelReadings;
  const [first, second] = writing.choices;
  const reading = (group: object) => ({ workflow, runtime: { ...runtime, modelGroups: { writing: group } } });
  const choice = (fields: object) => reading({ ...writing, choices: [{ ...first, ...fields }, second] });
  const { connector: _withoutConnector, ...firstWithoutConnector } = first;
  for (const invalid of [
    { workflow, runtime: { ...runtime, modelGroups: { unknown: writing } } },
    { workflow: { ...workflow, modelGroups: { ...workflow.modelGroups, constructor: workflow.modelGroups.writing } }, runtime },
    ...["missing", "writing"].map((modelGroup) => ({
      workflow: { ...workflow, steps: [{ ...workflow.steps[0], modelGroup }, workflow.steps[1]] },
      runtime,
    })),
    { workflow: { ...workflow, steps: [{ ...activity.workflow.steps[0], modelGroup: "writing" }] }, runtime },
    {
      workflow: {
        ...workflow,
        modelGroups: {
          ...workflow.modelGroups,
          writing: {
            ...workflow.modelGroups.writing,
            choices: [second, first],
          },
        },
      },
      runtime,
    },
    ...[-1, 2, 0.5, "1"].map((active) => reading({ ...writing, active })),
    reading({ choices: writing.choices }),
    reading({ active: 0, choices: [first] }),
    reading({ active: 1, choices: [first, { name: second.name, icon: "" }] }),
    choice({ name: "different" }),
    choice({ resource: "private" }),
    choice({ token: "private" }),
    reading({ ...writing, choices: [firstWithoutConnector, second] }),
    choice({ icon: "/private/account" }),
    choice({ connector: "/Users/private" }),
    choice({ connector: "user@example.test" }),
    choice({ windows: [{ window: "5h", remainingPercent: 0, account: "private" }] }),
    ...[-1, Infinity, "0", nullValue()].map((resetsAt) => choice({ windows: [{ window: "5h", remainingPercent: 0, resetsAt }] })),
    ...[{ id: "private" }, { id: -1 }, { plan: "Claude Max" }, { id: 0, plan: "user@example.test" }, { id: 0, email: "private" }].map((subscription) =>
      choice({ subscription }),
    ),
    reading({ active: 0, choices: [first, { name: second.name, icon: "", subscription: { id: 1 } }] }),
    ...[-1, 101, Infinity, "0"].map((remainingPercent) => choice({ windows: [{ window: "5h", remainingPercent }] })),
    choice({ windows: [{ window: "5h" }] }),
  ]) {
    expect(Option.isNone(decodeActivity(invalid))).toBeTrue();
  }
});

test("a finished visit count can be omitted, unavailable or zero and must be a nonnegative integer when measured", () => {
  const withFinishedThrough = (entry: object) => ({
    ...activity,
    runtime: {
      ...activity.runtime,
      steps: {
        Find: {
          ...activity.runtime.steps.Find,
          windows: {
            ...activity.runtime.steps.Find.windows,
            24: entry,
          },
        },
      },
    },
  });
  const { finishedThrough: _removed, ...baseWindow } = activity.runtime.steps.Find.windows[24];
  for (const valid of [nullValue(), 0, 2]) {
    const snapshot = withFinishedThrough({ ...baseWindow, finishedThrough: valid });
    expect(Option.getOrThrow(decodeActivity(snapshot))).toEqual(JSON.parse(JSON.stringify(snapshot)));
  }
  const omitted = withFinishedThrough(baseWindow);
  expect(Option.getOrThrow(decodeActivity(omitted))).toEqual(JSON.parse(JSON.stringify(omitted)));
  for (const invalid of [-1, 1.5, "1"]) {
    const snapshot = withFinishedThrough({ ...baseWindow, finishedThrough: invalid });
    expect(Option.isNone(decodeActivity(snapshot))).toBeTrue();
  }
});

test("the renderer receives only valid endpoints and measurements for declared nodes", () => {
  const { workflow, runtime } = activity;
  for (const input of [
    { workflow: { ...workflow, steps: [...workflow.steps, ...workflow.steps] }, runtime },
    { workflow: { ...workflow, edges: [{ id: "orphan", from: "Find", to: "unknown" }] }, runtime },
    { workflow, runtime: { ...runtime, steps: { Unknown: runtime.workflow } } },
    {
      workflow,
      runtime: {
        ...runtime,
        workflow: {
          ...runtime.workflow,
          queued: [{ id: "/Users/private/task", title: "Task", since: 0 }],
        },
      },
    },
  ]) {
    expect(Option.isNone(decodeActivity(input))).toBeTrue();
  }
});
