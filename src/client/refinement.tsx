/**
 * The dashboard's Skill refinement tab: each computer's skill refinement workflow, drawn by `@jive-sh/workflow-platform`'s
 * own `WorkflowsDashboard`, one section per computer.
 *
 * The page (`pages.ts`) holds the one live connection to the hub and hands this tab what it receives through
 * `window.skillSyncRefinement`: each computer's last refinement report and the snapshot's computers. An opened workflow's
 * figures come from the report too, read through the service's figures route, which is where the dashboard asks for them.
 * This file is bundled for the browser with React at build time (`build:client`) and loaded only when the tab first opens,
 * so the rest of the page stays the plain script it was.
 *
 * Both dashboard imports are file paths that `src/client/tsconfig.json` names: the platform's release leaves its dashboard
 * out of its exports, and its README says hosts name the two files this way until its build exports them.
 */
import { WorkflowsDashboard, type WorkflowsPageData, type WorkflowsDashboardProps } from "@jive-sh/workflow-platform/dashboard";
import "@jive-sh/workflow-platform/dashboard/dashboard.css";
import type { LimitChange, MachineRefinement, MachineView } from "@jive-sh/skill-sync";
import { Diagram } from "./activity";
import type { WorkflowGraph } from "../workflow-graphs";
import { useEffect, useMemo, useRef, useState } from "react";
import { createRoot } from "react-dom/client";

/** What the page gives this tab. */
export interface RefinementSource {
  /** `machineIds` is the snapshot's (`Snapshot.machineIds`): every name this tab shows for a computer comes from it, never from a key. */
  readonly current: () => { readonly active: boolean; readonly refinements: ReadonlyArray<MachineRefinement>; readonly machines: ReadonlyArray<MachineView>; readonly machineIds: Readonly<Record<string, string | null>> };
  /** Calls `listener` after each report or snapshot; returns how to stop. */
  readonly subscribe: (listener: () => void) => () => void;
  /** Sends a limit to a computer's daemon through the hub; fails when the page or the computer is not connected. */
  readonly setLimit: (machineKey: string, change: LimitChange) => Promise<void>;
}

declare global {
  interface Window {
    skillSyncRefinement?: RefinementSource;
  }
}

/** Where a step's definition is: the workflow's source in skill-sync's repository. */
const SOURCE_ROOT = "https://github.com/jive-sh/skill-sync/blob/main/src/internal/skill-refinement/";

/** A time as the clock shows it, with the date when it is not today, then how long ago: "10:04 PM · 3 min ago". */
const stamp = (at: number): string => {
  const date = new Date(at);
  const clock = date.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
  const day = date.toDateString() === new Date().toDateString() ? "" : `${date.toLocaleDateString(undefined, { month: "short", day: "numeric" })}, `;
  const seconds = Math.max(0, Math.round((Date.now() - at) / 1000));
  const ago = seconds < 60 ? "just now" : seconds < 3600 ? `${Math.round(seconds / 60)} min ago` : seconds < 86400 ? `${Math.round(seconds / 3600)} h ago` : `${Math.round(seconds / 86400)} d ago`;
  return `${day}${clock} · ${ago}`;
};

type StepProps = Parameters<NonNullable<WorkflowsDashboardProps["renderSteps"]>>;

/** Keep the SQLite dashboard's per-step records and controls below the shared activity view.
 * Only a diagram visible in the open tab needs a new snapshot from its computer. */
export function RefinementSteps({ graph, box, machine }: { graph: StepProps[0]; box: StepProps[1]; machine?: string }) {
  const host = useRef<HTMLDivElement>(null);
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    const observer = new IntersectionObserver(entries => {
      if (!entries.some(entry => entry.isIntersecting)) return;
      setVisible(true);
      observer.disconnect();
    });
    observer.observe(host.current!);
    return () => observer.disconnect();
  }, []);
  const legacy = useMemo((): WorkflowGraph => ({
    name: graph.workflow, description: "",
    steps: graph.steps.map(({ name, description, workflow, runs }) =>
      ({ name, description, workflow, kind: runs === "agentic" ? "agentic" : "code" })),
    edges: graph.edges.map(({ from, to, when }) => ({ from, to, when })),
  }), [graph]);
  return <div ref={host}>
    {visible && <Diagram key={JSON.stringify([machine, graph.workflow])} graph={legacy} machine={machine} showLegend />}
    <details>
      <summary>Step records</summary>
      {graph.steps.map(({ name }) => {
        const detail = box(name);
        return <section key={name}>
          <h4>{detail.href ? <a href={detail.href}>{detail.title}</a> : name}</h4>
          {detail.body}
        </section>;
      })}
      <ul>{graph.edges.map((edge, index) => <li key={index}>{edge.from} → {edge.to} · {edge.when} ({edge.runs} runs)</li>)}</ul>
    </details>
    {graph.undeclared.length > 0 && <p className="wp-line wp-bad">Taken but not declared: {graph.undeclared.map(edge =>
      edge.from + " → " + edge.to + " (" + edge.runs + ")").join("; ")}</p>}
  </div>;
}

/** The name of a computer with no ID: a computer is shown by its ID, never its key. */
const NO_ID = "No ID";

/** `id` is the computer's ID, null for one with no ID: it names the computer and its figures, never its key. */
function Computer({ report, machine, id, source }: { readonly report: MachineRefinement; readonly machine: MachineView | undefined; readonly id: string | null; readonly source: RefinementSource }) {
  const name = id ?? NO_ID;
  const online = machine?.online === true;
  const heading = (
    <div className="row head">
      <span className="dot" />
      <strong>{name}</strong>
      <span className="muted small">{online ? "online" : "offline, last reported"} · {stamp(report.reportedAt)}</span>
    </div>
  );
  if (report.refinement.state === "notRunning") {
    return <section className={`card machine${online ? " online" : ""}`}>{heading}<p className="empty">Not running: {report.refinement.reason}</p></section>;
  }
  // A daemon on workflow-platform 0.6 or older (skill-sync before 0.9.0) reports a view without `workflows`, grouped by
  // phase or in six task buckets, which this dashboard no longer reads.
  if (!("workflows" in report.refinement.data.view)) {
    return <section className={`card machine${online ? " online" : ""}`}>{heading}<p className="empty">Runs a skill-sync older than 0.9.0, whose report this page no longer draws: run <code>skill-sync upgrade</code> on it.</p></section>;
  }
  // The daemon sends exactly what the platform's view and runs give (`startSkillRefinement`); the wire carries it as an object.
  const data = report.refinement.data as unknown as WorkflowsPageData;
  // skill-sync 0.45.2 and later: the workflow still admits work here, but no configured account can draft.
  const { draftingNotRunning } = report.refinement.data as { readonly draftingNotRunning?: unknown };
  const header = typeof draftingNotRunning === "string"
    ? <>{heading}<p className="empty">Local drafting is not running: {draftingNotRunning.slice(0, 500)}</p></>
    : heading;
  return (
    <section className={`card machine${online ? " online" : ""}`}>
      <WorkflowsDashboard
        data={data}
        error={null}
        // Skill refinement has no sub-workflow step, so the top level is the only one and every link stays on this tab.
        path={[]}
        hrefOf={() => "#refinement"}
        // A computer with no ID has no figures to ask for: the service finds a computer's figures by its ID.
        figuresUrl={(workflow) => `/dashboard/refinement-figures?${new URLSearchParams({ machine: id ?? "", workflow })}`}
        header={header}
        renderSteps={(graph, box) => <RefinementSteps graph={graph} box={box} machine={online && id ? id : undefined} />}
        sourceHref={(link) => `${SOURCE_ROOT}${link.path}#L${link.line}`}
        setLimit={online ? (change) => source.setLimit(report.machineKey, change) : undefined}
      />
    </section>
  );
}

function RefinementTab({ source }: { readonly source: RefinementSource }) {
  const [state, setState] = useState(source.current);
  useEffect(() => {
    const stop = source.subscribe(() => setState(source.current()));
    // What arrived between the first render and this subscription, and every relative time, read again.
    setState(source.current());
    const tick = setInterval(() => setState(source.current()), 30_000);
    return () => { stop(); clearInterval(tick); };
  }, [source]);
  if (!state.active) return null;
  const byMachine = new Map(state.machines.map((machine) => [machine.key, machine]));
  if (state.refinements.length === 0) {
    return <p className="empty">No computer has reported its skill refinement workflow yet.</p>;
  }
  return <>{state.refinements.map((report) => <Computer key={report.machineKey} report={report} machine={byMachine.get(report.machineKey)} id={state.machineIds[report.machineKey] ?? null} source={source} />)}</>;
}

const source = window.skillSyncRefinement;
const root = document.getElementById("refinement");
export const refinementRoot = source && root ? createRoot(root) : undefined;
if (source && refinementRoot) refinementRoot.render(<RefinementTab source={source} />);
