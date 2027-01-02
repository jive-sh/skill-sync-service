import { afterAll, afterEach, beforeAll, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { Option, Schema } from "effect";
import { createElement } from "react";
import { createRoot } from "react-dom/client";
import type { WorkflowGraph } from "../../src/workflow-graphs";
import { activity, groupedActivity } from "./activity-fixture";

setDefaultTimeout(30_000);

const nullWorkflow = Schema.encodeSync(Schema.Struct({ workflow: Schema.OptionFromNullOr(Schema.String) }))({ workflow: Option.none() });
const nullValue = (): unknown => JSON.parse("null");

const computer = "Desk & café";
const unsafe = '<img src=x onerror="alert(1)"> & 🦊';
const parent: WorkflowGraph = {
  name: "Watch",
  description: "Watch incoming comments.",
  steps: [{ name: "Find", description: "Find comments.", workflow: "Inbox", kind: "code" }],
  edges: [
    { from: "run starts", to: "Find", when: "poll due" },
    { from: "Find", to: "run ends", when: "always" },
  ],
};
const child: WorkflowGraph = {
  name: "Inbox",
  description: unsafe,
  steps: [{ name: unsafe, description: unsafe, ...nullWorkflow, kind: "agentic" }],
  edges: [
    { from: "run starts", to: unsafe, when: unsafe },
    { from: unsafe, to: "run ends", when: "always" },
  ],
};

interface RecordedRequest {
  readonly url: URL;
  readonly signal: AbortSignal;
  readonly reply: (response: Response) => void;
}
const requests: RecordedRequest[] = [];
const req = (index: number): RecordedRequest => Option.getOrThrow(Option.fromUndefinedOr(requests[index]));
const snapshot = {
  active: false,
  machines: [
    { id: computer, online: true },
    { id: "Laptop", online: true },
  ],
};
const refresh = (maybeDetail: Option.Option<string> = Option.none()) =>
  Option.match(maybeDetail, {
    onNone: () => window.dispatchEvent(new CustomEvent("skill-sync-workflows")),
    onSome: (detail) => window.dispatchEvent(new CustomEvent("skill-sync-workflows", { detail })),
  });
const tab = (): HTMLElement => Option.getOrThrow(Option.fromNullOr(document.getElementById("workflows")));
const choose = (control: number, value: string) => {
  const maybeSelect = Option.fromUndefinedOr(tab().querySelectorAll("select")[control]);
  if (Option.isNone(maybeSelect)) throw new Error(`Missing select at index ${control}`);
  maybeSelect.value.value = value;
  maybeSelect.value.dispatchEvent(new Event("change", { bubbles: true }));
};

const textOf = (maybeNode: Option.Option<Node>): string =>
  Option.getOrElse(
    Option.flatMap(maybeNode, (node) => Option.fromNullOr(node.textContent)),
    () => "",
  );
type Queryable = HTMLElement | ShadowRoot | Element;
const query = (maybeRoot: Option.Option<Queryable>, selector: string): Option.Option<Element> =>
  Option.flatMap(maybeRoot, (root) => Option.fromNullOr(root.querySelector(selector)));
const queryAll = (maybeRoot: Option.Option<Queryable>, selector: string): ReadonlyArray<Element> =>
  Option.match(maybeRoot, { onNone: () => [], onSome: (root) => [...root.querySelectorAll(selector)] });
const clickButton = (maybeButton: Option.Option<Element>) => {
  if (Option.isNone(maybeButton) || !(maybeButton.value instanceof HTMLButtonElement)) throw new Error("Expected HTMLButtonElement");
  maybeButton.value.click();
};
const attrOf = (maybeEl: Option.Option<Element>, name: string): Option.Option<string> =>
  Option.flatMap(maybeEl, (el) => Option.fromNullOr(el.getAttribute(name)));

async function until(check: () => boolean) {
  const deadline = Date.now() + 8000;
  while (!check() && Date.now() < deadline) await Bun.sleep(5);
  expect(check()).toBe(true);
}

beforeAll(async () => {
  GlobalRegistrator.register({ url: "https://skill-sync.test/#workflows" });
  document.body.innerHTML = '<div id="workflows"></div>';
  Reflect.set(window, "skillSyncWorkflows", { current: () => snapshot });
  Object.assign(globalThis, {
    fetch: (url: URL, init: RequestInit) =>
      new Promise<Response>((reply) => {
        const signal = Option.getOrThrow(Option.fromNullishOr(init.signal));
        requests.push({ url, signal, reply });
      }),
  });
  // happy-dom has no layout. Supply dimensions, leaving the renderer, ELK and task dialog intact.
  Object.defineProperty(HTMLElement.prototype, "clientWidth", { configurable: true, get: () => 390 });
  Object.defineProperty(HTMLElement.prototype, "offsetWidth", { configurable: true, get: () => 160 });
  Object.defineProperty(HTMLElement.prototype, "offsetHeight", { configurable: true, get: () => 56 });
  Object.assign(globalThis, { matchMedia: window.matchMedia.bind(window) });
  await import("../../src/client/workflows.tsx");
});

beforeEach(async () => {
  snapshot.active = true;
  snapshot.machines = [{ id: computer, online: true }];
  requests.length = 0;
  refresh();
  await until(() => requests.length > 0);
});

afterEach(async () => {
  if (!snapshot.active) return;
  snapshot.active = false;
  refresh();
  await until(() => Option.isNone(Option.fromNullOr(tab().firstChild)));
});
afterAll(async () => {
  const { maybeWorkflowsRoot } = await import("../../src/client/workflows.tsx");
  Option.map(maybeWorkflowsRoot, (root) => root.unmount());
  Reflect.deleteProperty(window, "skillSyncWorkflows");
  // React schedules work on the next event loop turn, even when the tab already rendered nothing.
  await new Promise<void>((resolve) => setImmediate(resolve));
  await GlobalRegistrator.unregister();
});

const roots = (): ReadonlyArray<ShadowRoot> =>
  [...tab().querySelectorAll("div")].flatMap((element) => Option.match(Option.fromNullOr(element.shadowRoot), { onNone: () => [], onSome: (root) => [root] }));
const maybeKey = (): Option.Option<HTMLButtonElement> =>
  Option.filter(query(Option.fromUndefinedOr(roots()[0]), ".key-toggle"), (el): el is HTMLButtonElement => el instanceof HTMLButtonElement);
const maybeDiagram = (): Option.Option<HTMLElement> =>
  Option.filter(query(Option.fromUndefinedOr(roots()[1]), ".editor"), (el): el is HTMLElement => el instanceof HTMLElement);
const maybeFind = (): Option.Option<HTMLButtonElement> =>
  Option.filter(query(maybeDiagram(), '.stage .copy[aria-label="Find"]'), (el): el is HTMLButtonElement => el instanceof HTMLButtonElement);

test("the chosen computer supplies the diagram, child links, connection labels and safe text for old daemons", async () => {
  expect(req(0).url.pathname).toBe("/dashboard/workflows");
  expect(Option.fromNullOr(req(0).url.searchParams.get("machine"))).toEqual(Option.some(computer));
  req(0).reply(Response.json({ graphs: [child, parent] }));
  await until(() => Option.isSome(maybeFind()));
  expect(textOf(query(Option.some(tab()), ".workflow-connections summary"))).toBe("2 connections");
  expect(textOf(Option.some(tab()))).toContain("Watch › Inbox");
  expect(Option.getOrElse(Option.fromNullOr(textOf(maybeDiagram()).match(/Task counts and metrics unavailable/g)), () => [])).toHaveLength(1);
  expect(Option.isNone(Option.fromNullOr(tab().querySelector(".workflow-bar")))).toBeTrue();
  expect(Option.isNone(Option.fromNullOr(tab().querySelector(".workflow-bar button")))).toBeTrue();
  const zoom = () => textOf(query(maybeDiagram(), '[aria-label="Reset zoom"]'));
  clickButton(query(maybeDiagram(), '[aria-label="Zoom in"]'));
  expect(zoom()).toBe("125%");
  clickButton(maybeFind());
  await until(() => textOf(maybeDiagram()).includes(unsafe));
  expect(zoom()).toBe("100%");
  expect(Option.isNone(query(maybeDiagram(), "img"))).toBeTrue();
  expect(Option.isNone(Option.fromNullOr(tab().querySelector("img")))).toBeTrue();
  expect(textOf(query(Option.some(tab()), ".workflow-connections"))).toContain(unsafe);
  expect(requests).toHaveLength(1);
  refresh(Option.some(computer));
  await until(() => requests.length === 2);
  req(1).reply(Response.json({ graphs: [parent] }));
  await until(() => Option.isSome(maybeFind()));
}, 30_000);

test("the dashboard accepts extra envelope metadata but rejects extra edge data", async () => {
  req(0).reply(Response.json({ graphs: [], metadata: "new" }));
  await until(() => textOf(Option.some(tab())).includes("has no workflows"));
  refresh(Option.some(computer));
  await until(() => requests.length === 2);
  const edges = parent.edges.map((edge) => ({ ...edge, private: true }));
  req(1).reply(Response.json({ graphs: [{ ...parent, edges }], workflowActivity: true }));
  await until(() => textOf(Option.some(tab())).includes("Could not load workflows"));
  expect(Option.isNone(maybeDiagram())).toBeTrue();
  expect(requests).toHaveLength(2);
});

test("the key stays open while loading, with an old daemon, no workflows, an error or no online computer", async () => {
  const legend = Option.getOrThrow(maybeKey());
  legend.click();
  const expectOpenLegend = () => {
    expect(Option.getOrThrow(maybeKey())).toBe(legend);
    expect(Option.fromNullOr(legend.getAttribute("aria-expanded"))).toEqual(Option.some("true"));
    expect(tab().querySelectorAll(".workflow-filters select")).toHaveLength(2);
  };
  req(0).reply(Response.json({ graphs: nullValue() }));
  await until(() => textOf(Option.some(tab())).includes("hasn’t reported"));
  expectOpenLegend();
  expect(textOf(Option.some(tab()))).toContain("Skill Sync 0.40.2 or later");
  refresh(Option.some(computer));
  await until(() => requests.length === 2);
  req(1).reply(Response.json({ graphs: [] }));
  await until(() => textOf(Option.some(tab())).includes("has no workflows"));
  expectOpenLegend();
  refresh(Option.some(computer));
  await until(() => requests.length === 3);
  req(2).reply(Response.json({ graphs: [parent] }, { status: 503 }));
  await until(() => textOf(Option.some(tab())).includes("Could not load"));
  expectOpenLegend();
  snapshot.machines = [{ id: computer, online: false }];
  refresh();
  await until(() => textOf(Option.some(tab())).includes("is offline"));
  expectOpenLegend();
  expect(requests).toHaveLength(3);
  snapshot.machines = [];
  refresh();
  await until(() => textOf(Option.some(tab())).includes("No computers"));
  expectOpenLegend();
}, 30_000);

test("the tab loads only the chosen workflow and refreshes on demand, with an unmeasured fallback", async () => {
  req(0).reply(Response.json({ graphs: [parent], workflowActivity: true }));
  await until(() => requests.length === 2);
  expect(Option.fromNullOr(req(1).url.searchParams.get("machine"))).toEqual(Option.some(computer));
  expect(Option.fromNullOr(req(1).url.searchParams.get("workflow"))).toEqual(Option.some("Watch"));
  req(1).reply(Response.json(activity));
  await until(() => textOf(maybeDiagram()).includes("Watch for comments"));
  expect(roots()).toHaveLength(2);
  expect(queryAll(maybeDiagram(), ".key-toggle:not([hidden])")).toHaveLength(0);
  await until(() => Option.isSome(query(maybeDiagram(), '[data-operation="action"]')));
  expect(textOf(maybeDiagram())).toContain("reopen");
  expect(attrOf(query(maybeDiagram(), '[data-mode="now"]'), "aria-pressed")).toEqual(Option.some("true"));
  expect(textOf(query(maybeDiagram(), ".workflow-summary"))).toContain("0 running");
  clickButton(query(maybeDiagram(), '[data-mode="arrivals"]'));
  expect(textOf(query(maybeDiagram(), ".workflow-summary"))).toContain("p90: 5s");
  clickButton(query(maybeDiagram(), '[data-stat="p99"]'));
  expect(textOf(query(maybeDiagram(), ".workflow-summary"))).toContain("p99: 5.5s");
  clickButton(query(maybeDiagram(), '[data-hours="168"]'));
  expect(textOf(query(maybeDiagram(), ".workflow-summary"))).toContain("7d");
  clickButton(query(maybeDiagram(), '[data-metric="usage"]'));
  const summary = textOf(query(maybeDiagram(), ".workflow-summary"));
  expect(summary).toContain("Anthropic · Claude");
  expect(summary).toContain("Max · 5 h");
  expect(summary).toContain("p99: $0.20");
  expect(summary).toContain("p99: 2%");
  clickButton(query(maybeDiagram(), '[data-mode="now"]'));
  expect(requests).toHaveLength(2);
  expect(textOf(maybeDiagram())).not.toContain("Task 37");
  await until(() => Option.isNone(query(maybeDiagram(), ".measuring")) && Option.isSome(query(maybeDiagram(), ".stage .queued:not(:disabled)")));
  const openTasks = (): HTMLDialogElement => {
    clickButton(query(maybeDiagram(), ".queued:not(:disabled)"));
    const maybeDialog = query(maybeDiagram(), "dialog[open]");
    if (Option.isNone(maybeDialog) || !(maybeDialog.value instanceof HTMLDialogElement)) throw new Error("Expected open dialog");
    expect(textOf(Option.some(maybeDialog.value))).toContain("Task 37");
    return maybeDialog.value;
  };
  const dialog = openTasks();
  clickButton(Option.fromNullOr(dialog.querySelector('[aria-label="Close task list"]')));
  expect(textOf(Option.some(dialog))).toBe("");
  openTasks().dispatchEvent(new Event("cancel", { cancelable: true }));
  expect(textOf(Option.some(dialog))).toBe("");
  openTasks();
  clickButton(Option.fromNullOr(tab().querySelector(".workflow-bar button")));
  await until(() => requests.length === 3);
  req(2).reply(Response.json(nullValue(), { status: 503 }));
  await until(() => textOf(Option.some(tab())).includes("Could not load activity from " + computer));
  expect(Option.getOrElse(Option.fromNullOr(textOf(maybeDiagram()).match(/Task counts and metrics unavailable/g)), () => [])).toHaveLength(1);
  await until(() => Option.isNone(query(maybeDiagram(), ".measuring")));
  expect(attrOf(query(maybeDiagram(), ".canvas"), "aria-label")).toEqual(Option.some("Watch"));
  expect(textOf(query(maybeDiagram(), ".canvas"))).not.toContain("reopen");
  expect(Option.isNone(query(maybeDiagram(), "dialog[open]"))).toBeTrue();
  expect(textOf(Option.some(dialog))).toBe("");
  expect(textOf(maybeDiagram())).not.toContain("Task 37");
}, 30_000);

test("refresh replaces model readings and rejects private data before rendering it", async () => {
  req(0).reply(Response.json({ graphs: [parent], workflowActivity: true }));
  await until(() => requests.length === 2);
  req(1).reply(Response.json(groupedActivity));
  const maybePanels = () => query(maybeDiagram(), ".model-panels");
  await until(() => textOf(maybePanels()).includes("Studio"));
  const reload = () => clickButton(Option.fromNullOr(tab().querySelector(".workflow-bar button")));
  reload();
  await until(() => requests.length === 3);
  req(2).reply(Response.json({ workflow: groupedActivity.workflow, runtime: activity.runtime }));
  await until(() => textOf(maybePanels()).includes("Active model unknown"));
  expect(textOf(maybePanels())).not.toContain("Studio");
  reload();
  await until(() => requests.length === 4);
  req(3).reply(
    Response.json({
      ...groupedActivity,
      runtime: {
        ...groupedActivity.runtime,
        modelGroups: { writing: { ...groupedActivity.runtime.modelGroups.writing, token: "private" } },
      },
    }),
  );
  await until(() => textOf(Option.some(tab())).includes("Could not load activity"));
  expect(Option.isNone(query(maybeDiagram(), "#model-groups"))).toBeTrue();
  expect(textOf(maybeDiagram())).not.toContain("private");
}, 30_000);

test("Skill refinement shows the shared activity diagram with the SQLite dashboard's step records and links", async () => {
  const { RefinementSteps } = await import("../../src/client/refinement.tsx");
  const original = globalThis.IntersectionObserver;
  let maybeShow: Option.Option<() => void> = Option.none();
  Object.assign(globalThis, {
    IntersectionObserver: class {
      constructor(callback: (entries: { readonly isIntersecting: boolean }[]) => void) {
        maybeShow = Option.some(() => callback([{ isIntersecting: true }]));
      }
      observe() {}
      disconnect() {}
    },
  });
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  try {
    const renderReport = (runs: number) =>
      root.render(
        createElement(RefinementSteps, {
          maybeMachine: Option.some(computer),
          graph: {
            workflow: "Watch",
            declared: true,
            steps: [{ name: "Find", ...nullWorkflow, runs: "agentic", description: "Find comments" }],
            edges: parent.edges.map((edge) => ({ ...edge, runs })),
            undeclared: [{ from: "Find", to: "Review", runs: 1 }],
          },
          box: () => ({ title: "Find", href: "#refinement", body: "3 calls" }),
        }),
      );
    renderReport(3);
    await until(() => Option.isSome(maybeShow));
    expect(requests).toHaveLength(1);
    expect(textOf(Option.some(host))).toContain("3 calls");
    expect(textOf(Option.some(host))).toContain("Find → Review (1)");
    expect(attrOf(Option.fromNullOr(host.querySelector("a")), "href")).toEqual(Option.some("#refinement"));
    Option.getOrThrow(maybeShow)();
    await until(() => requests.length === 2);
    expect(Option.fromNullOr(req(1).url.searchParams.get("machine"))).toEqual(Option.some(computer));
    expect(Option.fromNullOr(req(1).url.searchParams.get("workflow"))).toEqual(Option.some("Watch"));
    req(1).reply(Response.json(groupedActivity));
    const maybeEditor = (): Option.Option<ShadowRoot> =>
      Option.flatMap(
        Option.fromUndefinedOr([...host.querySelectorAll("div")].find((element) => Option.isSome(Option.fromNullOr(element.shadowRoot)))),
        (element) => Option.fromNullOr(element.shadowRoot),
      );
    await until(() => textOf(query(maybeEditor(), ".workflow-summary")).includes("1 waiting"));
    expect(textOf(query(maybeEditor(), "#step-assignments"))).toContain("Studio");
    clickButton(query(maybeEditor(), '[data-mode="arrivals"]'));
    expect(textOf(query(maybeEditor(), ".workflow-summary"))).toContain("p90: 5s");
    clickButton(query(maybeEditor(), '[data-mode="now"]'));
    expect(Option.isSome(query(maybeEditor(), ".key-toggle:not([hidden])"))).toBeTrue();
    await until(() => Option.isNone(query(maybeEditor(), ".measuring")) && Option.isSome(query(maybeEditor(), ".stage .queued:not(:disabled)")));
    const zoom = () => textOf(query(maybeEditor(), '[aria-label="Reset zoom"]'));
    clickButton(query(maybeEditor(), '[aria-label="Zoom out"]'));
    expect(zoom()).toBe("80%");
    const current = Option.getOrThrow(query(maybeEditor(), ".flow"));
    clickButton(query(maybeEditor(), ".queued:not(:disabled)"));
    const dialog = Option.getOrThrow(query(maybeEditor(), "dialog[open]"));
    expect(textOf(Option.some(dialog))).toContain("Task 37");
    // The SQLite figures poll updates step records independently of the activity snapshot.
    renderReport(4);
    await until(() => textOf(Option.some(host)).includes("(4 runs)"));
    expect(dialog.hasAttribute("open")).toBe(true);
    expect(Option.getOrThrow(query(maybeEditor(), ".flow")) === current).toBe(true);
    expect(textOf(query(maybeEditor(), "#step-assignments"))).toContain("Studio");
    expect(zoom()).toBe("80%");
    clickButton(Option.fromNullOr(dialog.querySelector('[aria-label="Close task list"]')));
    clickButton(Option.fromNullOr(host.querySelector(".workflow-bar button")));
    await until(() => requests.length === 3);
    req(2).reply(Response.json(nullValue(), { status: 404 }));
    await until(() => Option.isNone(Option.fromNullOr(host.querySelector(".workflow-bar"))));
    expect(Option.isNone(query(maybeEditor(), "#model-groups"))).toBeTrue();
    expect(textOf(query(maybeEditor(), ".workflow-summary"))).toBe("Task counts and metrics unavailable");
    await until(() => Option.isSome(query(maybeEditor(), ".flow:not(.measuring) [data-step='step-0']")));
    expect(zoom()).toBe("80%");
  } finally {
    root.unmount();
    host.remove();
    globalThis.IntersectionObserver = original;
  }
}, 30_000);

test("switching machines and closing the tab cancel in-flight requests and discard late activity", async () => {
  snapshot.machines = [...snapshot.machines, { id: "Laptop", online: true }];
  refresh();
  await until(() => requests.length === 2);
  refresh(Option.some("Laptop"));
  req(1).reply(Response.json({ graphs: [parent], workflowActivity: true }));
  await until(() => requests.length === 3);
  choose(0, "Laptop");
  await until(() => requests.length === 4 && req(2).signal.aborted);
  expect(Option.fromNullOr(req(3).url.searchParams.get("machine"))).toEqual(Option.some("Laptop"));
  req(3).reply(Response.json({ graphs: [parent], workflowActivity: true }));
  await until(() => requests.length === 5);
  req(2).reply(Response.json(activity));
  expect(textOf(maybeDiagram())).not.toContain("Watch for comments");
  snapshot.active = false;
  refresh();
  await until(() => Option.isNone(Option.fromNullOr(tab().firstChild)) && req(4).signal.aborted);
  expect(textOf(Option.some(tab()))).toBe("");
}, 30_000);

test("each computer keeps its own workflow selection even when both offer the same workflows", async () => {
  snapshot.machines = [...snapshot.machines, { id: "Second", online: true }];
  refresh();
  await until(() => requests.length === 2);
  const graphs = [parent, child];
  req(1).reply(Response.json({ graphs }));
  await until(() => Option.isSome(maybeDiagram()));
  choose(1, "Inbox");
  await until(() => Option.contains(attrOf(query(maybeDiagram(), ".canvas"), "aria-label"), "Inbox"));
  choose(0, "Second");
  await until(() => requests.length === 3);
  req(2).reply(Response.json({ graphs }));
  await until(() => Option.contains(attrOf(query(maybeDiagram(), ".canvas"), "aria-label"), "Watch"));
  choose(0, computer);
  await until(() => requests.length === 4);
  req(3).reply(Response.json({ graphs }));
  await until(() => Option.contains(attrOf(query(maybeDiagram(), ".canvas"), "aria-label"), "Inbox"));
}, 30_000);
