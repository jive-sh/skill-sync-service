import { Effect, Equal, Exit, pipe } from "effect";
import { FetchHttpClient } from "effect/http";
import { useCallback, useEffect, useEffectEvent, useLayoutEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { z } from "zod";
import { workflowGraphs, type WorkflowGraph } from "../workflow-graphs";
import { ActivityLegend, Diagram, readWorkflows } from "./activity";
import "./workflows-tab.css";

interface WorkflowsSource {
  current(): { active: boolean; machines: ReadonlyArray<{ id: string; online: boolean }> };
}

declare global {
  interface Window {
    skillSyncWorkflows?: WorkflowsSource;
  }
}

const catalogResponse = z.object({ graphs: workflowGraphs.nullable(), workflowActivity: z.literal(true).optional() });
const readCatalog = Effect.fn(function* (id: string) {
  const result = catalogResponse.safeParse(yield* readWorkflows(id));
  if (!result.success) return yield* Effect.fail(result.error);
  return result.data;
});

// Show each workflow once, including disconnected workflows and cycles with no root.
function workflowChoices(graphs: readonly WorkflowGraph[]) {
  const byName = new Map(graphs.map(graph => [graph.name, graph]));
  const children = new Set(graphs.flatMap(graph => graph.steps.map(step => step.workflow)));
  const choices = new Map<string, string>();
  function visit({ graph, path }: { graph: WorkflowGraph; path: string }) {
    if (choices.has(graph.name)) return;
    const label = path + graph.name;
    choices.set(graph.name, label);
    for (const step of graph.steps) {
      if (step.workflow === null) continue;
      const child = byName.get(step.workflow);
      if (child) visit({ graph: child, path: label + " › " });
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

function WorkflowsTab({ source }: { source: WorkflowsSource }) {
  const [snapshot, setSnapshot] = useState<ReturnType<WorkflowsSource["current"]>>({ active: false, machines: [] });
  const [computer, setComputer] = useState("");
  const [selections, setSelections] = useState(new Map<string, string>());
  const [catalog, setCatalog] = useState<{ machine: string; graphs: WorkflowGraph[]; status: string; activity: boolean }>();
  const { active, machines } = snapshot;
  const machine = machines.find(item => item.id === computer) ?? machines.find(item => item.online) ?? machines[0];

  const refresh = useEffectEvent((event?: Event) => {
    if (event instanceof CustomEvent && event.detail && event.detail !== machine?.id) return;
    setSnapshot({ ...source.current() });
  });
  useLayoutEffect(() => {
    window.addEventListener("skill-sync-workflows", refresh);
    refresh();
    return () => window.removeEventListener("skill-sync-workflows", refresh);
  }, [source]);

  useEffect(() => {
    if (!active || !machine?.online) {
      setCatalog(undefined);
      return;
    }
    let current = true;
    const cancel = Effect.runCallback(pipe(readCatalog(machine.id), Effect.provide(FetchHttpClient.layer)), {
      onExit: exit => {
        if (!current) return;
        const graphs = Exit.isSuccess(exit) ? exit.value.graphs : null;
        const status = !Exit.isSuccess(exit) ? "Could not load workflows."
          : graphs === null ? "This computer hasn’t reported its workflows yet. Check that it runs Skill Sync 0.40.2 or later."
          : graphs.length === 0 ? "This computer has no workflows." : "";
        const next = { machine: machine.id, graphs: graphs ?? [], status, activity: Exit.isSuccess(exit) && exit.value.workflowActivity === true };
        setCatalog(previous => Equal.equals(previous, next) ? previous : next);
      },
    });
    return () => { current = false; cancel(); };
  }, [snapshot, machine, active]);

  const openChild = useCallback((name: string) => {
    if (!catalog?.graphs.some(child => child.name === name)) return;
    setSelections(previous => new Map(previous).set(catalog.machine, name));
  }, [catalog]);

  if (!active) return null;
  const loaded = machine?.online && catalog?.machine === machine.id ? catalog : undefined;
  const graphs = loaded?.graphs ?? [];
  const choices = workflowChoices(graphs);
  const selected = selections.get(machine?.id ?? "") ?? "";
  const name = choices.has(selected) ? selected : choices.keys().next().value;
  const graph = graphs.find(item => item.name === name);
  const status = !machine ? "No computers available." : !machine.online ? "This computer is offline."
    : loaded ? loaded.status : "Loading workflows…";

  return <>
    <div className="workflow-filters">
      <label>Computer<select disabled={!machine} value={machine?.id ?? ""} onChange={event => setComputer(event.target.value)}>
        {machines.map(item => <option key={item.id} value={item.id}>{item.id}{item.online ? "" : " · offline"}</option>)}
      </select></label>
      <label>Workflow<select disabled={!graph} value={name ?? ""} onChange={event => openChild(event.target.value)}>
        {[...choices].map(([value, label]) => <option key={value} value={value}>{label}</option>)}
      </select></label>
    </div>
    <ActivityLegend />
    {graph && loaded ? <>
      {graph.description && <p>{graph.description}</p>}
      <Diagram key={JSON.stringify([loaded.machine, graph, loaded.activity])} graph={graph}
        machine={loaded.activity ? loaded.machine : undefined} select={openChild} />
      <details className="workflow-connections">
        <summary>{graph.edges.length} {graph.edges.length === 1 ? "connection" : "connections"}</summary>
        <ul>{graph.edges.map((edge, index) => <li key={index}><b>{connection(edge)}</b>{edge.when && " · " + condition(edge)}</li>)}</ul>
      </details>
    </> : <p role="status">{status}</p>}
  </>;
}

const source = window.skillSyncWorkflows;
const container = document.getElementById("workflows");
export const workflowsRoot = source && container ? createRoot(container) : undefined;
if (source && workflowsRoot) workflowsRoot.render(<WorkflowsTab source={source} />);
