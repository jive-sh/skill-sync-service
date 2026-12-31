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
import { Option, Predicate, Schema } from "effect";
import { useEffect, useMemo, useRef, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { WorkflowGraph } from "../workflow-graphs";
import { Diagram } from "./activity";

/** What the page gives this tab. */
export interface RefinementSource {
  /** `machineIds` is the snapshot's (`Snapshot.machineIds`): every name this tab shows for a computer comes from it, never from a key. */
  readonly current: () => {
    readonly active: boolean;
    readonly refinements: ReadonlyArray<MachineRefinement>;
    readonly machines: ReadonlyArray<MachineView>;
    readonly machineIds: Readonly<Record<string, unknown>>;
  };
  /** Calls `listener` after each report or snapshot; returns how to stop. */
  readonly subscribe: (listener: () => void) => () => void;
  /** Sends a limit to a computer's daemon through the hub; fails when the page or the computer is not connected. */
  readonly setLimit: (machineKey: string, change: LimitChange) => Promise<void>;
}

function isRefinementSource(value: unknown): value is RefinementSource {
  return (
    Predicate.isObject(value) &&
    "current" in value &&
    typeof value["current"] === "function" &&
    "subscribe" in value &&
    typeof value["subscribe"] === "function" &&
    "setLimit" in value &&
    typeof value["setLimit"] === "function"
  );
}

function readWindowRefinementSource(): Option.Option<RefinementSource> {
  const value: unknown = Reflect.get(window, "skillSyncRefinement");
  return isRefinementSource(value) ? Option.some(value) : Option.none();
}

function isWorkflowsPageData(value: unknown): value is WorkflowsPageData {
  return (
    Predicate.isObject(value) &&
    "view" in value &&
    Predicate.isObject(value["view"]) &&
    "workflows" in value["view"] &&
    "runsNow" in value &&
    Array.isArray(value["runsNow"]) &&
    "cpu" in value &&
    Predicate.isObject(value["cpu"])
  );
}

const noErrorDashboardProps = Schema.encodeSync(Schema.Struct({ error: Schema.OptionFromNullOr(Schema.String) }))({ error: Option.none() });
const encodeStepWorkflow = Schema.encodeSync(Schema.Struct({ workflow: Schema.OptionFromNullOr(Schema.String) }));

/** Where a step's definition is: the workflow's source in skill-sync's repository. */
const SOURCE_ROOT = "https://github.com/jive-sh/skill-sync/blob/main/src/internal/skill-refinement/";

/** A time as the clock shows it, with the date when it is not today, then how long ago: "10:04 PM · 3 min ago". */
const stamp = (at: number): string => {
  const date = new Date(at);
  const clock = date.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  const day = date.toDateString() === new Date().toDateString() ? "" : `${date.toLocaleDateString([], { month: "short", day: "numeric" })}, `;
  const seconds = Math.max(0, Math.round((Date.now() - at) / 1000));
  const ago =
    seconds < 60
      ? "just now"
      : seconds < 3600
        ? `${Math.round(seconds / 60)} min ago`
        : seconds < 86400
          ? `${Math.round(seconds / 3600)} h ago`
          : `${Math.round(seconds / 86400)} d ago`;
  return `${day}${clock} · ${ago}`;
};

type StepProps = Parameters<NonNullable<WorkflowsDashboardProps["renderSteps"]>>;

/** Keep the SQLite dashboard's per-step records and controls below the shared activity view.
 * Only a diagram visible in the open tab needs a new snapshot from its computer. */
export function RefinementSteps({
  graph,
  box,
  maybeMachine,
}: {
  readonly graph: StepProps[0];
  readonly box: StepProps[1];
  readonly maybeMachine: Option.Option<string>;
}) {
  const hostRef = useRef<Option.Option<HTMLDivElement>>(Option.none());
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    const maybeHost = hostRef.current;
    if (Option.isNone(maybeHost)) return;
    const observer = new IntersectionObserver((entries) => {
      if (!entries.some((entry) => entry.isIntersecting)) return;
      setVisible(true);
      observer.disconnect();
    });
    observer.observe(maybeHost.value);
    return () => observer.disconnect();
  }, []);
  const legacy = useMemo(
    (): WorkflowGraph => ({
      name: graph.workflow,
      description: "",
      steps: graph.steps.map((step) => ({
        name: step.name,
        description: step.description,
        ...encodeStepWorkflow({ workflow: Option.fromNullOr(step.workflow) }),
        kind: Option.contains(Option.fromNullOr(step.runs), "agentic") ? "agentic" : "code",
      })),
      edges: graph.edges.map(({ from, to, when }) => ({ from, to, when })),
    }),
    [graph],
  );
  const machineKeyPart = Option.getOrElse(maybeMachine, () => "");
  return (
    <div
      ref={(element) => {
        hostRef.current = Option.fromNullOr(element);
      }}
    >
      {visible && (
        <Diagram key={JSON.stringify([machineKeyPart, graph.workflow])} graph={legacy} maybeMachine={maybeMachine} maybeSelect={Option.none()} showLegend />
      )}
      <details>
        <summary>Step records</summary>
        {graph.steps.map(({ name }) => {
          const detail = box(name);
          const maybeHref = Option.fromNullOr(detail.href);
          return (
            <section key={name}>
              <h4>{Option.isSome(maybeHref) ? <a href={maybeHref.value}>{detail.title}</a> : name}</h4>
              {Option.getOrElse(Option.fromNullishOr(detail.body), () => false)}
            </section>
          );
        })}
        <ul>
          {graph.edges.map((edge, index) => (
            <li key={index}>
              {edge.from} → {edge.to} · {edge.when} ({edge.runs} runs)
            </li>
          ))}
        </ul>
      </details>
      {graph.undeclared.length > 0 && (
        <p className="wp-line wp-bad">
          Taken but not declared: {graph.undeclared.map((edge) => edge.from + " → " + edge.to + " (" + edge.runs + ")").join("; ")}
        </p>
      )}
    </div>
  );
}

/** The name of a computer with no ID: a computer is shown by its ID, never its key. */
const NO_ID = "No ID";

/** `maybeId` is the computer's ID, none for one with no ID: it names the computer and its figures, never its key. */
function Computer({
  report,
  maybeMachine,
  maybeId,
  source,
}: {
  readonly report: MachineRefinement;
  readonly maybeMachine: Option.Option<MachineView>;
  readonly maybeId: Option.Option<string>;
  readonly source: RefinementSource;
}) {
  const name = Option.getOrElse(maybeId, () => NO_ID);
  const online = Option.exists(maybeMachine, (machine) => machine.online);
  const heading = (
    <div className="row head">
      <span className="dot" />
      <strong>{name}</strong>
      <span className="muted small">
        {online ? "online" : "offline, last reported"} · {stamp(report.reportedAt)}
      </span>
    </div>
  );
  if (report.refinement.state === "notRunning") {
    return (
      <section className={`card machine${online ? " online" : ""}`}>
        {heading}
        <p className="empty">Not running: {report.refinement.reason}</p>
      </section>
    );
  }
  // A daemon on workflow-platform 0.6 or older (skill-sync before 0.9.0) reports a view without `workflows`, grouped by
  // phase or in six task buckets, which this dashboard no longer reads.
  if (!isWorkflowsPageData(report.refinement.data)) {
    return (
      <section className={`card machine${online ? " online" : ""}`}>
        {heading}
        <p className="empty">
          Runs a skill-sync older than 0.9.0, whose report this page no longer draws: run <code>skill-sync upgrade</code> on it.
        </p>
      </section>
    );
  }
  const data = report.refinement.data;
  // skill-sync 0.45.2 and later: the workflow still admits work here, but no configured account can draft.
  const maybeDraftingNotRunning = Option.map(
    Schema.decodeUnknownOption(Schema.Struct({ draftingNotRunning: Schema.String }))(report.refinement.data),
    ({ draftingNotRunning }) => draftingNotRunning,
  );
  const header = Option.match(maybeDraftingNotRunning, {
    onNone: () => heading,
    onSome: (reason) => (
      <>
        {heading}
        <p className="empty">Local drafting is not running: {reason.slice(0, 500)}</p>
      </>
    ),
  });
  const maybeActiveMachine = online ? maybeId : Option.none<string>();
  return (
    <section className={`card machine${online ? " online" : ""}`}>
      <WorkflowsDashboard
        data={data}
        {...noErrorDashboardProps}
        // Skill refinement has no sub-workflow step, so the top level is the only one and every link stays on this tab.
        path={[]}
        hrefOf={() => "#refinement"}
        // A computer with no ID has no figures to ask for: the service finds a computer's figures by its ID.
        figuresUrl={(workflow) => `/dashboard/refinement-figures?${new URLSearchParams({ machine: Option.getOrElse(maybeId, () => ""), workflow })}`}
        header={header}
        renderSteps={(graph, box) => <RefinementSteps graph={graph} box={box} maybeMachine={maybeActiveMachine} />}
        sourceHref={(link) => `${SOURCE_ROOT}${link.path}${Option.match(Option.fromNullOr(link.line), { onNone: () => "", onSome: (line) => `#L${line}` })}`}
        {...(online ? { setLimit: (change) => source.setLimit(report.machineKey, change) } : {})}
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
    return () => {
      stop();
      clearInterval(tick);
    };
  }, [source]);
  if (!state.active) return false;
  const byMachine = new Map(state.machines.map((machine) => [machine.key, machine]));
  if (state.refinements.length === 0) {
    return <p className="empty">No computer has reported its skill refinement workflow yet.</p>;
  }
  return (
    <>
      {state.refinements.map((report) => (
        <Computer
          key={report.machineKey}
          report={report}
          maybeMachine={Option.fromUndefinedOr(byMachine.get(report.machineKey))}
          maybeId={Option.filter(Option.fromNullishOr(state.machineIds[report.machineKey]), (value): value is string => typeof value === "string")}
          source={source}
        />
      ))}
    </>
  );
}

export function mountRefinement(): Option.Option<Root> {
  const maybeSource = readWindowRefinementSource();
  const maybeRoot = Option.fromNullOr(document.getElementById("refinement"));
  if (Option.isNone(maybeSource) || Option.isNone(maybeRoot)) return Option.none();
  const root = createRoot(maybeRoot.value);
  root.render(<RefinementTab source={maybeSource.value} />);
  return Option.some(root);
}

export const maybeRefinementRoot: Option.Option<Root> = mountRefinement();
