import { Effect, Equal, Exit, Option, Predicate, Schema, pipe } from "effect";
import { FetchHttpClient } from "effect/http";
import { useCallback, useEffect, useEffectEvent, useLayoutEffect, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { WorkflowGraphs, type WorkflowGraph } from "../workflow-graphs";
import { ActivityLegend, Diagram, readWorkflows } from "./activity";
import "./workflows-tab.css";

interface WorkflowsSource {
  readonly current: () => { readonly active: boolean; readonly machines: ReadonlyArray<{ readonly id: string; readonly online: boolean }> };
}

function isWorkflowsSource(value: unknown): value is WorkflowsSource {
  return Predicate.isObject(value) && "current" in value && typeof value["current"] === "function";
}

function readWindowWorkflowsSource(): Option.Option<WorkflowsSource> {
  const value: unknown = Reflect.get(window, "skillSyncWorkflows");
  return isWorkflowsSource(value) ? Option.some(value) : Option.none();
}

const CatalogResponse = Schema.StructWithRest(
  Schema.Struct({ graphs: Schema.OptionFromNullOr(WorkflowGraphs), workflowActivity: Schema.optionalKey(Schema.Literal(true)) }),
  [Schema.Record(Schema.String, Schema.Unknown)],
);
const decodeCatalogResponse = Schema.decodeUnknownOption(CatalogResponse, { onExcessProperty: "error" });
const readCatalog = Effect.fn(function* (id: string) {
  const maybeResponse = yield* readWorkflows(id, Option.none());
  const maybeCatalog = Option.flatMap(maybeResponse, decodeCatalogResponse);
  if (Option.isNone(maybeCatalog)) return yield* Effect.fail("Invalid workflow catalogue");
  return maybeCatalog.value;
});

// Show each workflow once, including disconnected workflows and cycles with no root.
function workflowChoices(graphs: readonly WorkflowGraph[]) {
  const byName = new Map(graphs.map((graph) => [graph.name, graph]));
  const children = new Set(
    graphs.flatMap((graph) => graph.steps.flatMap((step) => Option.match(Option.fromNullOr(step.workflow), { onNone: () => [], onSome: (name) => [name] }))),
  );
  const choices = new Map<string, string>();
  function visit({ graph, path }: { readonly graph: WorkflowGraph; readonly path: string }) {
    if (choices.has(graph.name)) return;
    const label = path + graph.name;
    choices.set(graph.name, label);
    for (const step of graph.steps) {
      const maybeWorkflow = Option.fromNullOr(step.workflow);
      if (Option.isNone(maybeWorkflow)) continue;
      const maybeChild = Option.fromUndefinedOr(byName.get(maybeWorkflow.value));
      if (Option.isSome(maybeChild)) visit({ graph: maybeChild.value, path: label + " › " });
    }
  }
  for (const graph of graphs) if (!children.has(graph.name)) visit({ graph, path: "" });
  for (const graph of graphs) visit({ graph, path: "" });
  return choices;
}

type Edge = WorkflowGraph["edges"][number];
function endpoint(name: string) {
  if (name === "run starts") return "Run starts";
  if (name === "run ends") return "Run ends";
  if (name === "a step fails") return "Any step fails";
  return name;
}
const connection = (edge: Edge) => endpoint(edge.from) + " → " + endpoint(edge.to);

// The platform generates these three labels for connections between independently triggered workflows.
function condition(edge: Edge) {
  if (edge.when === "its results become " + edge.to + "'s tasks") return edge.from + " can queue work for " + edge.to + ".";
  if (edge.when === "on its own trigger") return edge.to + " can start on its own.";
  if (edge.when === "what it finishes leaves here") return "This path ends here.";
  return edge.when;
}

interface LoadedCatalog {
  readonly machine: string;
  readonly graphs: ReadonlyArray<WorkflowGraph>;
  readonly status: string;
  readonly activity: boolean;
}

function WorkflowsTab({ source }: { readonly source: WorkflowsSource }) {
  const [snapshot, setSnapshot] = useState<ReturnType<WorkflowsSource["current"]>>({ active: false, machines: [] });
  const [computer, setComputer] = useState("");
  const [selections, setSelections] = useState(new Map<string, string>());
  const [maybeCatalog, setMaybeCatalog] = useState<Option.Option<LoadedCatalog>>(Option.none());
  const { active, machines } = snapshot;
  const maybeMachine = Option.orElse(
    Option.orElse(Option.fromUndefinedOr(machines.find((item) => item.id === computer)), () => Option.fromUndefinedOr(machines.find((item) => item.online))),
    () => Option.fromUndefinedOr(machines[0]),
  );

  const refresh = useEffectEvent((maybeEvent: Option.Option<Event>) => {
    if (Option.isSome(maybeEvent) && maybeEvent.value instanceof CustomEvent) {
      const detail: unknown = maybeEvent.value.detail;
      if (typeof detail === "string" && detail.length > 0 && !Option.exists(maybeMachine, (machine) => machine.id === detail)) {
        return;
      }
    }
    setSnapshot({ ...source.current() });
  });
  useLayoutEffect(() => {
    const listener = (event: Event) => refresh(Option.some(event));
    window.addEventListener("skill-sync-workflows", listener);
    refresh(Option.none());
    return () => window.removeEventListener("skill-sync-workflows", listener);
  }, [source]);

  const machineId = Option.match(maybeMachine, { onNone: () => "", onSome: (machine) => machine.id });
  const machineOnline = Option.exists(maybeMachine, (machine) => machine.online);

  useEffect(() => {
    if (!active || machineId.length === 0 || !machineOnline) {
      setMaybeCatalog(Option.none());
      return;
    }
    let current = true;
    const cancel = Effect.runCallback(pipe(readCatalog(machineId), Effect.provide(FetchHttpClient.layer)), {
      onExit: (exit) => {
        if (!current) return;
        const maybeGraphs = Exit.isSuccess(exit) ? exit.value.graphs : Option.none<ReadonlyArray<WorkflowGraph>>();
        const status = !Exit.isSuccess(exit)
          ? "Could not load workflows."
          : Option.isNone(maybeGraphs)
            ? "This computer hasn’t reported its workflows yet. Check that it runs Skill Sync 0.40.2 or later."
            : maybeGraphs.value.length === 0
              ? "This computer has no workflows."
              : "";
        const next: LoadedCatalog = {
          machine: machineId,
          graphs: Option.getOrElse(maybeGraphs, () => []),
          status,
          activity: Exit.isSuccess(exit) && Option.contains(Option.fromUndefinedOr(exit.value.workflowActivity), true),
        };
        setMaybeCatalog((maybePrevious) => (Option.isSome(maybePrevious) && Equal.equals(maybePrevious.value, next) ? maybePrevious : Option.some(next)));
      },
    });
    return () => {
      current = false;
      cancel();
    };
  }, [snapshot, machineId, machineOnline, active]);

  const openChild = useCallback(
    (name: string) => {
      if (Option.isNone(maybeCatalog) || !maybeCatalog.value.graphs.some((child) => child.name === name)) return;
      const machineId = maybeCatalog.value.machine;
      setSelections((previous) => new Map(previous).set(machineId, name));
    },
    [maybeCatalog],
  );

  if (!active) return false;
  const maybeLoaded = Option.flatMap(maybeMachine, (machine) =>
    machine.online && Option.isSome(maybeCatalog) && maybeCatalog.value.machine === machine.id ? maybeCatalog : Option.none(),
  );
  const graphs = Option.match(maybeLoaded, { onNone: () => [], onSome: (loaded) => loaded.graphs });
  const choices = workflowChoices(graphs);
  const selected = Option.getOrElse(Option.fromUndefinedOr(selections.get(machineId)), () => "");
  const maybeFirstChoice = Option.fromUndefinedOr([...choices.keys()][0]);
  const maybeName = choices.has(selected) ? Option.some(selected) : maybeFirstChoice;
  const maybeGraph = Option.flatMap(maybeName, (name) => Option.fromUndefinedOr(graphs.find((item) => item.name === name)));
  const status = Option.match(maybeMachine, {
    onNone: () => "No computers available.",
    onSome: (machine) =>
      !machine.online ? "This computer is offline." : Option.match(maybeLoaded, { onNone: () => "Loading workflows…", onSome: (loaded) => loaded.status }),
  });

  return (
    <>
      <div className="workflow-filters">
        <label>
          Computer
          <select disabled={Option.isNone(maybeMachine)} value={machineId} onChange={(event) => setComputer(event.target.value)}>
            {machines.map((item) => (
              <option key={item.id} value={item.id}>
                {item.id}
                {item.online ? "" : " · offline"}
              </option>
            ))}
          </select>
        </label>
        <label>
          Workflow
          <select disabled={Option.isNone(maybeGraph)} value={Option.getOrElse(maybeName, () => "")} onChange={(event) => openChild(event.target.value)}>
            {[...choices].map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
        </label>
      </div>
      <ActivityLegend />
      {Option.isSome(maybeGraph) && Option.isSome(maybeLoaded) ? (
        <>
          {maybeGraph.value.description.length > 0 && <p>{maybeGraph.value.description}</p>}
          <Diagram
            key={JSON.stringify([maybeLoaded.value.machine, maybeGraph.value, maybeLoaded.value.activity])}
            graph={maybeGraph.value}
            maybeMachine={maybeLoaded.value.activity ? Option.some(maybeLoaded.value.machine) : Option.none()}
            maybeSelect={Option.some(openChild)}
            showLegend={false}
          />
          <details className="workflow-connections">
            <summary>
              {maybeGraph.value.edges.length} {maybeGraph.value.edges.length === 1 ? "connection" : "connections"}
            </summary>
            <ul>
              {maybeGraph.value.edges.map((edge, index) => (
                <li key={index}>
                  <b>{connection(edge)}</b>
                  {edge.when.length > 0 && " · " + condition(edge)}
                </li>
              ))}
            </ul>
          </details>
        </>
      ) : (
        <p role="status">{status}</p>
      )}
    </>
  );
}

const maybeSource = readWindowWorkflowsSource();
const maybeContainer = Option.fromNullOr(document.getElementById("workflows"));
export const maybeWorkflowsRoot: Option.Option<Root> =
  Option.isSome(maybeSource) && Option.isSome(maybeContainer) ? Option.some(createRoot(maybeContainer.value)) : Option.none();
if (Option.isSome(maybeSource) && Option.isSome(maybeWorkflowsRoot)) maybeWorkflowsRoot.value.render(<WorkflowsTab source={maybeSource.value} />);
