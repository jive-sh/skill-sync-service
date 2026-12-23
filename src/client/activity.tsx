import { Effect, Equal, Exit, Schema, pipe } from "effect";
import { FetchHttpClient, HttpClient, HttpClientResponse } from "effect/http";
import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { mountActivity, mountActivityLegend, type ActivityData, type ActivityView } from "workflow-renderer/dashboard/activity.ts";
import { Activity } from "../workflow-activity";
import type { WorkflowGraph } from "../workflow-graphs";
import { workflowDiagram } from "./workflow-diagram";
import "./activity.css";

export const readWorkflows = Effect.fn(function* (machine: string, workflow?: string) {
  const url = new URL("/dashboard/workflows", window.location.origin);
  url.searchParams.set("machine", machine);
  if (workflow !== undefined) url.searchParams.set("workflow", workflow);
  const response = yield* HttpClient.get(url);
  // Skill refinement also renders saved reports from daemons that only support graphs.
  if (workflow !== undefined && response.status === 404) return undefined;
  yield* HttpClientResponse.filterStatusOk(response);
  return yield* response.json;
});

const readActivity = Effect.fn(function* (machine: string, workflow: string) {
  const response = yield* readWorkflows(machine, workflow);
  if (response === undefined) return null;
  return yield* Schema.decodeUnknownEffect(Activity, { onExcessProperty: "error" })(response);
});

export function ActivityLegend() {
  const host = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const legend = mountActivityLegend({ element: host.current! });
    return () => legend.destroy();
  }, []);
  return <div ref={host} />;
}

interface DiagramProps {
  graph: WorkflowGraph;
  machine?: string;
  select?: (name: string) => void;
  showLegend?: boolean;
}

// SQLite polls rebuild the graph even when only step records changed. Redrawing would
// interrupt a drag and close the task dialog for an unchanged activity snapshot.
export const Diagram = memo(function Diagram({ graph, machine, select, showLegend = false }: DiagramProps) {
  const host = useRef<HTMLDivElement>(null);
  const view = useRef<ActivityView | undefined>(undefined);
  const [activity, setActivity] = useState<Activity | null>();
  const [loading, setLoading] = useState(!!machine);
  const [revision, refresh] = useState(0);
  const legacy = useMemo(() => workflowDiagram(graph), [graph]);
  useEffect(() => {
    if (!machine) return;
    let current = true;
    setLoading(true);
    const cancel = Effect.runCallback(pipe(readActivity(machine, graph.name), Effect.provide(FetchHttpClient.layer)), {
      onExit: exit => {
        if (!current) return;
        const next = Exit.isSuccess(exit) && (exit.value === null || exit.value.workflow.id === graph.name) ? exit.value : undefined;
        setActivity(previous => Equal.equals(previous, next) ? previous : next);
        setLoading(false);
      },
    });
    return () => { current = false; cancel(); };
  }, [machine, graph.name, revision]);

  const workflow = activity?.workflow ?? legacy;
  useLayoutEffect(() => {
    const data: ActivityData = {
      workflow, runtime: activity?.runtime, showLegend,
      onSelect: ({ key }) => {
        const step = workflow.steps.find(item => "step:" + (item.originalId ?? item.id) === key);
        if (step?.kind === "subworkflow") select?.(step.workflow);
        else if (step) {
          const child = graph.steps.find(item => item.name === step.id)?.workflow;
          if (child) select?.(child);
        }
      },
    };
    if (view.current) view.current.update(data);
    else view.current = mountActivity({ element: host.current!, ...data });
  }, [workflow, activity, showLegend, select, graph]);
  useLayoutEffect(() => () => {
    view.current?.destroy();
    view.current = undefined;
  }, []);

  return <>
    {machine && activity !== null && <div className="workflow-bar">
      <span role="status">{loading ? "Loading activity…" : activity
        ? "As of " + new Date(activity.runtime.asOf).toLocaleString() : "Could not load activity from " + machine + "."}</span>
      <button type="button" disabled={loading} onClick={() => refresh(value => value + 1)}>Refresh</button>
    </div>}
    <div ref={host} />
  </>;
}, (previous, next) => previous.machine === next.machine && previous.select === next.select
  && previous.showLegend === next.showLegend && Equal.equals(previous.graph, next.graph));
