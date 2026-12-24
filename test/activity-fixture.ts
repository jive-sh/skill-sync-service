import type { Activity } from "../src/workflow-activity";

const stats = { total: 9500, p50: 3000, p90: 5000, p99: 5500 };
const reading = {
  count: 4, completed: 3, time: stats, wait: null, cpu: null,
  usage: [
    { provider: "OpenAI", model: "GPT", unit: "usd", stats: { total: 0.36, p50: 0.1, p90: 0.19, p99: 0.2 } },
    { provider: "Anthropic", model: "Claude", unit: "percent", subscription: "Max", window: "5 h",
      stats: { total: 3.6, p50: 1, p90: 1.9, p99: 2 } },
  ],
} as const;
const measurements = {
  queued: [{ id: "37", title: "Task 37", since: 1700000000000 }], running: [],
  windows: { 1: { ...reading, completed: 1 }, 24: reading, 168: reading },
};
const find = {
  ...measurements,
  windows: {
    1: { ...measurements.windows[1], finishedThrough: 1 },
    24: { ...reading, finishedThrough: 3 },
    168: { ...reading, finishedThrough: null },
  },
};

export const activity = {
  workflow: {
    id: "Watch", title: "Watch for comments",
    inputs: [{ name: "timer", id: "start", schedule: "Every hour" }],
    steps: [{ id: "Find", title: "Find", description: "Find comments", kind: "code",
      effects: [{ op: "action", name: "reopen", resource: "taskBoard.issue" }, { op: "enqueue", target: "Inbox" }] }],
    edges: [{ id: "first", from: "start", to: "Find" }, { id: "last", from: "Find", to: "end" }],
    ends: [{ id: "end", title: "End" }],
  },
  runtime: { asOf: 1700000001000, workflow: measurements, steps: { Find: find }, edges: {} },
} as const satisfies Activity;
