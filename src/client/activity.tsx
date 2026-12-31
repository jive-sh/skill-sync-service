import { Effect, Equal, Exit, Option, Schema, pipe } from "effect";
import { FetchHttpClient, HttpClient, HttpClientResponse } from "effect/http";
import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { mountActivity, mountActivityLegend, type ActivityData, type ActivityView } from "workflow-renderer/dashboard/activity.ts";
import { Activity } from "../workflow-activity";
import type { WorkflowGraph } from "../workflow-graphs";
import { workflowDiagram } from "./workflow-diagram";
import "./activity.css";

export const readWorkflows = Effect.fn(function* (machine: string, maybeWorkflow: Option.Option<string> = Option.none()) {
  const url = new URL("/dashboard/workflows", window.location.origin);
  url.searchParams.set("machine", machine);
  if (Option.isSome(maybeWorkflow)) url.searchParams.set("workflow", maybeWorkflow.value);
  const response = yield* HttpClient.get(url);
  // Skill refinement also renders saved reports from daemons that only support graphs.
  if (Option.isSome(maybeWorkflow) && response.status === 404) return Option.none<unknown>();
  yield* HttpClientResponse.filterStatusOk(response);
  return Option.fromNullOr(yield* response.json);
});

type ActivityFetchResult = { readonly kind: "unavailable" } | { readonly kind: "ready"; readonly activity: Activity };

const readActivity = Effect.fn(function* (machine: string, workflow: string) {
  const maybeResponse = yield* readWorkflows(machine, Option.some(workflow));
  if (Option.isNone(maybeResponse)) return { kind: "unavailable" as const };
  const activity = yield* Schema.decodeUnknownEffect(Activity, { onExcessProperty: "error" })(maybeResponse.value);
  return { kind: "ready" as const, activity };
});

export function ActivityLegend() {
  const hostRef = useRef<Option.Option<HTMLDivElement>>(Option.none());
  useLayoutEffect(() => {
    const maybeHost = hostRef.current;
    if (Option.isNone(maybeHost)) return;
    const legend = mountActivityLegend({ element: maybeHost.value });
    return () => legend.destroy();
  }, []);
  return (
    <div
      ref={(element) => {
        hostRef.current = Option.fromNullOr(element);
      }}
    />
  );
}

interface DiagramProps {
  readonly graph: WorkflowGraph;
  readonly maybeMachine: Option.Option<string>;
  readonly maybeSelect: Option.Option<(name: string) => void>;
  readonly showLegend: boolean;
}

type ActivityState =
  { readonly kind: "idle" } | { readonly kind: "unavailable" } | { readonly kind: "error" } | { readonly kind: "ready"; readonly activity: Activity };

// SQLite polls rebuild the graph even when only step records changed. Redrawing would
// interrupt a drag and close the task dialog for an unchanged activity snapshot.
export const Diagram = memo(
  function Diagram({ graph, maybeMachine, maybeSelect, showLegend }: DiagramProps) {
    const hostRef = useRef<Option.Option<HTMLDivElement>>(Option.none());
    const viewRef = useRef<Option.Option<ActivityView>>(Option.none());
    const [activityState, setActivityState] = useState<ActivityState>({ kind: "idle" });
    const [loading, setLoading] = useState(Option.isSome(maybeMachine));
    const [revision, refresh] = useState(0);
    const legacy = useMemo(() => workflowDiagram(graph), [graph]);
    const hasMachine = Option.isSome(maybeMachine);
    const machineName = Option.getOrElse(maybeMachine, () => "");
    useEffect(() => {
      if (!hasMachine) return;
      let current = true;
      setLoading(true);
      const cancel = Effect.runCallback(pipe(readActivity(machineName, graph.name), Effect.provide(FetchHttpClient.layer)), {
        onExit: (exit: Exit.Exit<ActivityFetchResult, unknown>) => {
          if (!current) return;
          const next: ActivityState = !Exit.isSuccess(exit)
            ? { kind: "error" }
            : exit.value.kind === "unavailable"
              ? { kind: "unavailable" }
              : exit.value.activity.workflow.id === graph.name
                ? { kind: "ready", activity: exit.value.activity }
                : { kind: "error" };
          setActivityState((previous) => (Equal.equals(previous, next) ? previous : next));
          setLoading(false);
        },
      });
      return () => {
        current = false;
        cancel();
      };
    }, [hasMachine, machineName, graph.name, revision]);

    const maybeActivity = activityState.kind === "ready" ? Option.some(activityState.activity) : Option.none();
    const workflow = Option.match(maybeActivity, { onNone: () => legacy, onSome: (activity) => activity.workflow });
    useLayoutEffect(() => {
      const maybeHost = hostRef.current;
      if (Option.isNone(maybeHost)) return;
      const data: ActivityData = {
        workflow,
        ...Option.match(maybeActivity, { onNone: () => ({}), onSome: (activity) => ({ runtime: activity.runtime }) }),
        showLegend,
        onSelect: ({ key }) => {
          const maybeStep = Option.fromUndefinedOr(
            workflow.steps.find((item) => "step:" + Option.getOrElse(Option.fromUndefinedOr(item.originalId), () => item.id) === key),
          );
          if (Option.isNone(maybeStep)) return;
          const step = maybeStep.value;
          if (step.kind === "subworkflow") {
            if (Option.isSome(maybeSelect)) maybeSelect.value(step.workflow);
          } else {
            const maybeChild = Option.flatMap(Option.fromUndefinedOr(graph.steps.find((item) => item.name === step.id)), (item) =>
              Option.fromNullOr(item.workflow),
            );
            if (Option.isSome(maybeChild) && Option.isSome(maybeSelect)) maybeSelect.value(maybeChild.value);
          }
        },
      };
      const maybeView = viewRef.current;
      if (Option.isSome(maybeView)) maybeView.value.update(data);
      else viewRef.current = Option.some(mountActivity({ element: maybeHost.value, ...data }));
    }, [workflow, maybeActivity, showLegend, maybeSelect, graph]);
    useLayoutEffect(
      () => () => {
        const maybeView = viewRef.current;
        if (Option.isSome(maybeView)) maybeView.value.destroy();
        viewRef.current = Option.none();
      },
      [],
    );

    return (
      <>
        {Option.isSome(maybeMachine) && activityState.kind !== "unavailable" && (
          <div className="workflow-bar">
            <span role="status">
              {loading
                ? "Loading activity…"
                : Option.match(maybeActivity, {
                    onSome: (activity) => "As of " + new Date(activity.runtime.asOf).toLocaleString(),
                    onNone: () => "Could not load activity from " + maybeMachine.value + ".",
                  })}
            </span>
            <button type="button" disabled={loading} onClick={() => refresh((value) => value + 1)}>
              Refresh
            </button>
          </div>
        )}
        <div
          ref={(element) => {
            hostRef.current = Option.fromNullOr(element);
          }}
        />
      </>
    );
  },
  (previous, next) =>
    Equal.equals(previous.maybeMachine, next.maybeMachine) &&
    Equal.equals(previous.maybeSelect, next.maybeSelect) &&
    previous.showLegend === next.showLegend &&
    Equal.equals(previous.graph, next.graph),
);
