import { Effect, Equal, Exit, pipe } from "effect";
import { FetchHttpClient, HttpClient, HttpClientResponse } from "effect/http";
import { useCallback, useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { drawWorkflow, type DrawnWorkflow } from "workflow-renderer/dashboard/view.ts";
import { z } from "zod";
import { workflowGraphs, type WorkflowGraph } from "../workflow-graphs";
import { workflowDiagram } from "./workflow-diagram";
import { workflowLegend } from "./workflow-legend";
import "bpmn-js/dist/assets/diagram-js.css";
import "bpmn-js/dist/assets/bpmn-js.css";
import "workflow-renderer/dashboard/dashboard.css";
import "./workflows-tab.css";

interface WorkflowsSource {
  current(): { active: boolean; machines: ReadonlyArray<{ id: string; online: boolean }> };
}

declare global {
  interface Window {
    skillSyncWorkflows?: WorkflowsSource;
  }
}

const catalogResponse = z.object({ graphs: workflowGraphs.nullable() });
const readCatalog = Effect.fn(function* (id: string) {
  const url = new URL("/dashboard/workflows?machine=" + encodeURIComponent(id), window.location.origin);
  const response = yield* pipe(HttpClient.get(url), Effect.flatMap(HttpClientResponse.filterStatusOk));
  const result = catalogResponse.safeParse(yield* response.json);
  if (!result.success) return yield* Effect.fail(result.error);
  return result.data.graphs;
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

// The viewer expects HTML for its inspector. Only serialize text nodes originating from the daemon.
function inspector({ title, kind, text }: { title: string; kind?: string; text: string }) {
  const body = document.createElement("div");
  const heading = document.createElement("h2");
  heading.textContent = title;
  body.append(heading);
  if (kind) {
    const label = document.createElement("div");
    label.className = "muted";
    label.textContent = kind;
    body.append(label);
  }
  body.append(text);
  return body.innerHTML;
}

function keyboardControls({ canvas, steps, edges }: { canvas: HTMLElement } & Pick<Awaited<ReturnType<typeof workflowDiagram>>, "steps" | "edges">) {
  for (const node of canvas.querySelectorAll<SVGElement>(".djs-element[data-element-id]")) {
    const id = node.getAttribute("data-element-id")!;
    const step = steps.get(id);
    const edge = edges.get(id);
    const title = edge ? connection(edge) + " · " + condition(edge) : step?.name;
    if (!title) continue;
    node.setAttribute("tabindex", "0");
    node.setAttribute("role", "button");
    node.setAttribute("aria-label", title);
    node.addEventListener("keydown", event => {
      if (event.key !== "Enter" && event.key !== " ") return;
      event.preventDefault();
      node.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
  }
}

function useMediaQuery(query: string) {
  const [media] = useState(() => window.matchMedia(query));
  const [matches, setMatches] = useState(media.matches);
  useEffect(() => {
    const changed = () => setMatches(media.matches);
    media.addEventListener("change", changed);
    return () => media.removeEventListener("change", changed);
  }, [media]);
  return matches;
}

interface DiagramProps {
  graph: WorkflowGraph;
  graphs: readonly WorkflowGraph[];
  select: (name: string) => void;
}

function Diagram({ graph, graphs, select }: DiagramProps) {
  const host = useRef<HTMLDivElement>(null);
  const [enlarged, setEnlarged] = useState(false);
  const [status, setStatus] = useState("");
  const dark = useMediaQuery("(prefers-color-scheme: dark)");
  const touch = useMediaQuery("(pointer: coarse)");

  useLayoutEffect(() => {
    // Import is asynchronous. Each attempt gets its own DOM, even if another graph opens before it finishes.
    const container = host.current!;
    const frame = document.createElement("div");
    frame.className = "workflow-frame";
    const canvas = document.createElement("div");
    const panel = document.createElement("aside");
    panel.setAttribute("aria-live", "polite");
    panel.hidden = true;
    frame.append(canvas);
    container.replaceChildren(frame, panel);
    setStatus("Drawing workflow…");
    let disposed = false;
    let drawn: DrawnWorkflow | undefined;
    const fit = () => {
      const width = Number.parseFloat(canvas.style.width);
      const scale = width > frame.clientWidth ? frame.clientWidth / width : 1;
      canvas.style.setProperty("--fit-width", String(scale));
    };
    const observer = touch ? undefined : new ResizeObserver(fit);
    async function draw() {
      const diagram = await workflowDiagram(graph);
      if (disposed) return;
      const view = await drawWorkflow({
        canvas, panel, xml: diagram.xml, dark, touch,
        enterStep: ({ step }) => {
          const name = diagram.steps.get(step)?.workflow;
          if (!name || !graphs.some(child => child.name === name)) return false;
          select(name);
          return true;
        },
        source: {
          step: async ({ step, name }) => {
            const item = diagram.steps.get(step);
            if (!item) return inspector({ title: name, text: "" });
            const kind = item.workflow ? "Subworkflow" : item.kind === "agentic" ? "Agent step" : "Code step";
            return inspector({ title: item.name, kind, text: item.description });
          },
          line: async ({ flowId, from, into }) => {
            const edge = diagram.edges.get(flowId);
            return edge ? inspector({ title: connection(edge), text: condition(edge) }) : inspector({ title: from + " → " + into, text: "" });
          },
        },
      });
      if (disposed) return view.destroy();
      drawn = view;
      const ids = new Set(view.elements().map(element => element.id));
      if (view.importWarnings.length || [...diagram.steps.keys(), ...diagram.edges.keys()].some(id => !ids.has(id))) {
        throw new Error("Incomplete workflow diagram");
      }
      keyboardControls({ canvas, steps: diagram.steps, edges: diagram.edges });
      if (observer) {
        observer.observe(frame);
        fit();
      }
      setStatus("");
    }
    void draw().catch(() => {
      if (disposed) return;
      drawn?.destroy();
      drawn = undefined;
      container.replaceChildren();
      setStatus("Could not draw this workflow.");
    });
    return () => {
      disposed = true;
      observer?.disconnect();
      drawn?.destroy();
      container.replaceChildren();
    };
  }, [graph, graphs, select, dark, touch]);

  return <>
    <div className="workflow-bar">
      <strong>{graph.name}</strong>
      {!touch && <button type="button" disabled={!!status} onClick={() => setEnlarged(!enlarged)}>{enlarged ? "Fit width" : "Enlarge"}</button>}
    </div>
    {graph.description && <p>{graph.description}</p>}
    <p className="muted">{graph.steps.some(step => step.workflow !== null)
      ? "Select a box marked + to see its steps. Select an arrow to see how the workflows connect."
      : "Select a step to see what it does. Select an arrow to see when that path applies."}</p>
    <div role="status">{status}</div>
    <div ref={host} className={!touch && enlarged ? "workflow-enlarged" : ""} />
    <details className="workflow-connections">
      <summary>{graph.edges.length} {graph.edges.length === 1 ? "connection" : "connections"}</summary>
      <ul>{graph.edges.map((edge, index) => <li key={index}><b>{connection(edge)}</b>{edge.when && " · " + condition(edge)}</li>)}</ul>
    </details>
  </>;
}

function WorkflowsTab({ source }: { source: WorkflowsSource }) {
  const [legend] = useState(workflowLegend);
  const mountLegend = useCallback((element: HTMLDivElement | null) => {
    if (element) element.replaceChildren(legend);
  }, [legend]);
  const [snapshot, setSnapshot] = useState<ReturnType<WorkflowsSource["current"]>>({ active: false, machines: [] });
  const [computer, setComputer] = useState("");
  const [selected, select] = useState("");
  const [catalog, setCatalog] = useState<{ machine: string; graphs: WorkflowGraph[]; status: string }>();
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
        const graphs = Exit.isSuccess(exit) ? exit.value : null;
        const status = !Exit.isSuccess(exit) ? "Could not load workflows."
          : graphs === null ? "This computer hasn’t reported its workflows yet. Check that it runs Skill Sync 0.40.2 or later."
          : graphs.length === 0 ? "This computer has no workflows." : "";
        const next = { machine: machine.id, graphs: graphs ?? [], status };
        setCatalog(previous => Equal.equals(previous, next) ? previous : next);
      },
    });
    return () => { current = false; cancel(); };
  }, [snapshot, machine, active]);

  if (!active) return null;
  const loaded = machine?.online && catalog?.machine === machine.id ? catalog : undefined;
  const graphs = loaded?.graphs ?? [];
  const choices = workflowChoices(graphs);
  const name = choices.has(selected) ? selected : choices.keys().next().value;
  const graph = graphs.find(item => item.name === name);
  const status = !machine ? "No computers available." : !machine.online ? "This computer is offline."
    : loaded ? loaded.status : "Loading workflows…";

  return <>
    <div className="workflow-filters">
      <label>Computer<select disabled={!machine} value={machine?.id ?? ""} onChange={event => setComputer(event.target.value)}>
        {machines.map(item => <option key={item.id} value={item.id}>{item.id}{item.online ? "" : " · offline"}</option>)}
      </select></label>
      <label>Workflow<select disabled={!graph} value={name ?? ""} onChange={event => select(event.target.value)}>
        {[...choices].map(([value, label]) => <option key={value} value={value}>{label}</option>)}
      </select></label>
    </div>
    <div ref={mountLegend} />
    {graph ? <Diagram graph={graph} graphs={graphs} select={select} /> : <p role="status">{status}</p>}
  </>;
}

const source = window.skillSyncWorkflows;
const container = document.getElementById("workflows");
export const workflowsRoot = source && container ? createRoot(container) : undefined;
if (source && workflowsRoot) workflowsRoot.render(<WorkflowsTab source={source} />);
