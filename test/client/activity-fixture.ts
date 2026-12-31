import { Option, Schema } from "effect";
import type { Activity } from "../../src/workflow-activity";

const stats = { total: 9500, p50: 3000, p90: 5000, p99: 5500 };
const nullWaitCpu = Schema.encodeSync(
  Schema.Struct({
    wait: Schema.OptionFromNullOr(Schema.Never),
    cpu: Schema.OptionFromNullOr(Schema.Never),
  }),
)({ wait: Option.none(), cpu: Option.none() });
const nullFinishedThrough = Schema.encodeSync(Schema.Struct({ finishedThrough: Schema.OptionFromNullOr(Schema.Never) }))({
  finishedThrough: Option.none(),
});
const nullRemainingPercent = Schema.encodeSync(Schema.Struct({ remainingPercent: Schema.OptionFromNullOr(Schema.Never) }))({
  remainingPercent: Option.none(),
});

const reading = {
  count: 4,
  completed: 3,
  time: stats,
  ...nullWaitCpu,
  usage: [
    { provider: "OpenAI", model: "GPT", unit: "usd", stats: { total: 0.36, p50: 0.1, p90: 0.19, p99: 0.2 } },
    {
      provider: "Anthropic",
      model: "Claude",
      unit: "percent",
      subscription: "Max",
      window: "5 h",
      stats: { total: 3.6, p50: 1, p90: 1.9, p99: 2 },
    },
  ],
} as const;
const measurements = {
  queued: [{ id: "37", title: "Task 37", since: 1700000000000 }],
  running: [],
  windows: { 1: { ...reading, completed: 1 }, 24: reading, 168: reading },
};
const find = {
  ...measurements,
  windows: {
    1: { ...measurements.windows[1], finishedThrough: 1 },
    24: { ...reading, finishedThrough: 3 },
    168: { ...reading, ...nullFinishedThrough },
  },
};

export const activity = {
  workflow: {
    id: "Watch",
    title: "Watch for comments",
    inputs: [{ name: "timer", id: "start", schedule: "Every hour" }],
    steps: [
      {
        id: "Find",
        title: "Find",
        description: "Find comments",
        kind: "code",
        effects: [
          { op: "action", name: "reopen", resource: "taskBoard.issue" },
          { op: "enqueue", target: "Inbox" },
        ],
      },
    ],
    edges: [
      { id: "first", from: "start", to: "Find" },
      { id: "last", from: "Find", to: "end" },
    ],
    ends: [{ id: "end", title: "End" }],
  },
  runtime: { asOf: 1700000001000, workflow: measurements, steps: { Find: find }, edges: {} },
} as const satisfies Activity;

// A managed device can report the exact model and connector without a provider icon.
const writer = { icon: "", name: "claude-opus-5-5" };
const classifier = { icon: "typesafe", name: "Jev" };
export const modelGroups = {
  writing: { kind: "agent", title: "Drafting", choices: [writer, writer] },
  screening: { kind: "decision", title: "Screening", choices: [classifier] },
} as const;
export const modelReadings = {
  writing: {
    active: 1,
    choices: [
      { ...writer, icon: "anthropic", connector: "Personal", windows: [{ window: "5h", remainingPercent: 0 }] },
      {
        ...writer,
        connector: "Studio",
        windows: [
          { window: "5h", remainingPercent: 62.5 },
          { window: "7d", ...nullRemainingPercent },
        ],
      },
    ],
  },
  screening: { active: 0, choices: [{ ...classifier, connector: "Review team", windows: [] }] },
} as const;

export const groupedActivity = {
  workflow: {
    ...activity.workflow,
    modelGroups,
    steps: [
      {
        ...activity.workflow.steps[0],
        kind: "decision",
        modelGroup: "screening",
        models: [{ ...classifier, kind: "classification" }],
      },
      { id: "Draft", title: "Draft", description: "", kind: "agent", modelGroup: "writing", models: modelGroups.writing.choices },
    ],
    edges: [
      { ...activity.workflow.edges[0], guard: "Hourly check" },
      { id: "next", from: "Find", to: "Draft", guard: "Reply needed" },
      { id: "last", from: "Draft", to: "end", guard: "Sent" },
    ],
  },
  runtime: {
    ...activity.runtime,
    modelGroups: modelReadings,
    workflow: {
      ...measurements,
      windows: {
        ...measurements.windows,
        24: {
          ...reading,
          time: { ...stats, average: 2375 },
          usage: reading.usage.map((row) => ({ ...row, stats: { ...row.stats, average: row.stats.total / 2 } })),
        },
      },
    },
  },
} as const satisfies Activity;
