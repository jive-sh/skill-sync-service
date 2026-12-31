import { Option, Schema } from "effect";

// Decode at both ends of the dashboard route. No step arguments, account credentials,
// task payloads, notes or diagnostic text belong in a workflow inspection response.
const name = Schema.NonEmptyString.check(Schema.isMaxLength(256));
const id = name.check(Schema.isPattern(/^(?!__proto__$|prototype$|constructor$).+$/u));
const value = Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0));
const count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
// Match the platform's public display labels. An unbound choice has an empty icon.
const isControlChar = (char: string): boolean => char.charCodeAt(0) < 0x20;
const displayLabel = name.check(Schema.makeFilter((text) => text.trim().length > 0 && !/[\\/@]/u.test(text) && ![...text].some(isControlChar)));
const allowance = Schema.Struct({
  window: displayLabel,
  remainingPercent: Schema.NullOr(value.check(Schema.isLessThanOrEqualTo(100))),
  resetsAt: Schema.optionalKey(value),
});
// The ID is a position in this report. It only says which choices share a subscription.
const subscription = Schema.Struct({ id: count, plan: Schema.optionalKey(displayLabel) });
const modelFields = {
  icon: Schema.Union([Schema.Literal(""), displayLabel]),
  name: displayLabel,
  connector: Schema.optionalKey(displayLabel),
  windows: Schema.optionalKey(Schema.NullOr(Schema.Array(allowance))),
  subscription: Schema.optionalKey(subscription),
};
const boundReading = Schema.makeFilter((entry: Schema.Struct<typeof modelFields>["Type"]) => {
  const maybeWindows = Option.fromNullishOr(entry.windows);
  const maybeSubscription = Option.fromUndefinedOr(entry.subscription);
  const maybeConnector = Option.fromUndefinedOr(entry.connector);
  return (!Option.exists(maybeWindows, (list) => list.length > 0) && Option.isNone(maybeSubscription)) || Option.isSome(maybeConnector);
});
const model = Schema.Struct(modelFields).check(boundReading);
const classifier = Schema.Struct({ ...modelFields, kind: Schema.Literal("classification") }).check(boundReading);
const choices = Schema.Array(model).check(Schema.isNonEmpty());
const group = Schema.Struct({
  kind: Schema.Literals(["agent", "decision"]),
  title: Schema.optionalKey(name),
  choices,
});
const groupReading = Schema.Struct({ active: Schema.NullOr(count), choices });
const node = { id, title: name, originalId: Schema.optionalKey(id) };
const trigger = { id, originalId: Schema.optionalKey(id) };
const input = Schema.Union([
  Schema.Struct({ ...trigger, name: Schema.Literal("event"), resource: name, eventTypes: Schema.Array(name) }),
  Schema.Struct({ ...trigger, name: Schema.Literal("timer"), schedule: name }),
  Schema.Struct({ ...trigger, name: Schema.Literal("enqueue") }),
]);
const effect = Schema.Union([
  Schema.Struct({ op: Schema.Literals(["action", "event"]), resource: name, name }),
  Schema.Struct({ op: Schema.Literal("enqueue"), target: name }),
]);
const step = {
  ...node,
  description: Schema.String,
  effects: Schema.optionalKey(Schema.Array(effect)),
  question: Schema.optionalKey(Schema.String),
};
const workflow = Schema.Struct({
  ...node,
  modelGroups: Schema.optionalKey(Schema.Record(Schema.String, group)),
  inputs: Schema.Array(input),
  steps: Schema.Array(
    Schema.Union([
      Schema.Struct({ ...step, kind: Schema.Literals(["code", "human"]) }),
      Schema.Struct({ ...step, kind: Schema.Literal("subworkflow"), workflow: name }),
      Schema.Struct({ ...step, kind: Schema.Literal("agent"), modelGroup: Schema.optionalKey(id), models: Schema.optionalKey(Schema.Array(model)) }),
      Schema.Struct({ ...step, kind: Schema.Literal("decision"), modelGroup: Schema.optionalKey(id), models: Schema.Array(classifier) }),
    ]),
  ),
  edges: Schema.Array(Schema.Struct({ id, from: id, to: id, guard: Schema.optionalKey(Schema.String) })),
  ends: Schema.optionalKey(Schema.Array(Schema.Struct(node))),
});

const stats = Schema.Struct({ total: value, average: Schema.optionalKey(value), p50: value, p90: value, p99: value });
const account = { provider: name, model: name, stats };
const window = Schema.Struct({
  count: Schema.NullOr(count),
  completed: Schema.NullOr(count),
  finishedThrough: Schema.optionalKey(Schema.NullOr(count)),
  time: Schema.NullOr(stats),
  wait: Schema.NullOr(stats),
  cpu: Schema.NullOr(stats),
  usage: Schema.NullOr(
    Schema.Array(
      Schema.Union([
        Schema.Struct({ ...account, unit: Schema.Literal("usd") }),
        Schema.Struct({ ...account, unit: Schema.Literal("percent"), subscription: name, window: name }),
      ]),
    ),
  ),
});
// The SQLite daemon exposes numeric task IDs, or a run number when a run has no task.
const tasks = Schema.NullOr(
  Schema.Array(
    Schema.Struct({
      id: name.check(Schema.isPattern(/^(?:run-)?[0-9]+$/)),
      title: name,
      since: value,
    }),
  ),
);
const measurements = Schema.Struct({
  running: tasks,
  queued: tasks,
  runningCount: Schema.optionalKey(count),
  queuedCount: Schema.optionalKey(count),
  windows: Schema.Struct({ "1": window, "24": window, "168": window }),
});
const readings = Schema.Record(Schema.String, measurements);
const runtime = Schema.Struct({
  asOf: value,
  workflow: measurements,
  steps: readings,
  edges: readings,
  ends: Schema.optionalKey(readings),
  modelGroups: Schema.optionalKey(Schema.Record(Schema.String, groupReading)),
});

// The active index refers to a declaration slot. Two connectors may serve the same model.
function matchesChoices({ declared, reported }: { declared: typeof choices.Type; reported: typeof choices.Type }): boolean {
  return (
    declared.length === reported.length &&
    reported.every((choice, index) => {
      const maybeSlot = Option.fromUndefinedOr(declared[index]);
      if (Option.isNone(maybeSlot)) return false;
      const slot = maybeSlot.value;
      const maybeSlotConnector = Option.fromUndefinedOr(slot.connector);
      const maybeChoiceConnector = Option.fromUndefinedOr(choice.connector);
      return (
        choice.name === slot.name &&
        (Option.isNone(maybeSlotConnector) || Option.isNone(maybeChoiceConnector) || maybeSlotConnector.value === maybeChoiceConnector.value)
      );
    })
  );
}

const validId = Schema.is(id);
function validGroups({ workflow: graph, runtime: snapshot }: { workflow: typeof workflow.Type; runtime: typeof runtime.Type }): boolean {
  const maybeDeclaredGroups = Option.fromUndefinedOr(graph.modelGroups);
  const groups = new Map(
    Option.match(maybeDeclaredGroups, {
      onNone: () => [],
      onSome: (declared) => Object.entries(declared),
    }),
  );
  if (![...groups.keys()].every(validId)) return false;
  for (const step of graph.steps) {
    if (step.kind !== "agent" && step.kind !== "decision") continue;
    const maybeModelGroup = Option.fromUndefinedOr(step.modelGroup);
    if (Option.isNone(maybeModelGroup)) continue;
    const maybeDeclaration = Option.fromUndefinedOr(groups.get(maybeModelGroup.value));
    if (Option.isNone(maybeDeclaration) || maybeDeclaration.value.kind !== step.kind) return false;
    const declaration = maybeDeclaration.value;
    const maybeStepModels = Option.fromUndefinedOr(step.models);
    if (Option.exists(maybeStepModels, (list) => list.length > 0 && !matchesChoices({ declared: declaration.choices, reported: list }))) {
      return false;
    }
  }
  const maybeRuntimeGroups = Option.fromUndefinedOr(snapshot.modelGroups);
  if (Option.isNone(maybeRuntimeGroups)) return true;
  return Object.entries(maybeRuntimeGroups.value).every(([key, entry]) => {
    const maybeDeclaration = Option.fromUndefinedOr(groups.get(key));
    if (Option.isNone(maybeDeclaration) || !matchesChoices({ declared: maybeDeclaration.value.choices, reported: entry.choices })) return false;
    const maybeActive = Option.fromNullOr(entry.active);
    return Option.match(maybeActive, {
      onNone: () => true,
      onSome: (activeIndex) =>
        Option.exists(Option.fromUndefinedOr(entry.choices[activeIndex]), (selected) => Option.isSome(Option.fromUndefinedOr(selected.connector))),
    });
  });
}

export const Activity = Schema.Struct({ workflow, runtime }).check(
  Schema.makeFilter(({ workflow: graph, runtime: snapshot }) => {
    const inputs = graph.inputs.map((entry) => entry.id);
    const steps = new Set(graph.steps.map((entry) => entry.id));
    const endsList = Option.getOrElse(Option.fromUndefinedOr(graph.ends), () => []);
    const ends = new Set(endsList.map((end) => end.id));
    const edges = new Set(graph.edges.map((edge) => edge.id));
    const nodes = new Set([...inputs, ...steps, ...ends]);
    const runtimeEnds = Option.getOrElse(Option.fromUndefinedOr(snapshot.ends), () => ({}));
    return (
      validGroups({ workflow: graph, runtime: snapshot }) &&
      nodes.size === inputs.length + graph.steps.length + endsList.length &&
      edges.size === graph.edges.length &&
      graph.edges.every((edge) => nodes.has(edge.from) && (steps.has(edge.to) || ends.has(edge.to))) &&
      Object.keys(snapshot.steps).every((key) => steps.has(key)) &&
      Object.keys(snapshot.edges).every((key) => edges.has(key)) &&
      Object.keys(runtimeEnds).every((key) => ends.has(key))
    );
  }),
);
export type Activity = typeof Activity.Type;
export const decodeActivity = Schema.decodeUnknownOption(Activity, { onExcessProperty: "error" });
