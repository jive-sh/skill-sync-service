import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { activity, groupedActivity } from "./activity-fixture";
import type { WorkflowGraph } from "../src/workflow-graphs";

const computer = "Desk & café";
const unsafe = '<img src=x onerror="alert(1)"> & 🦊';
const parent: WorkflowGraph = {
  name: "Watch", description: "Watch incoming comments.",
  steps: [{ name: "Find", description: "Find comments.", workflow: "Inbox", kind: "code" }],
  edges: [{ from: "run starts", to: "Find", when: "poll due" }, { from: "Find", to: "run ends", when: "always" }],
};
const child: WorkflowGraph = {
  name: "Inbox", description: unsafe,
  steps: [{ name: unsafe, description: unsafe, workflow: null, kind: "agentic" }],
  edges: [{ from: "run starts", to: unsafe, when: unsafe }, { from: unsafe, to: "run ends", when: "always" }],
};

type Request = { url: URL; signal: AbortSignal; reply: (response: Response) => void };
const requests: Request[] = [];
const snapshot = { active: false, machines: [{ id: computer, online: true }, { id: "Laptop", online: true }] };
const refresh = (detail?: string) => window.dispatchEvent(new CustomEvent("skill-sync-workflows", { detail }));
const tab = () => document.getElementById("workflows")!;
const choose = (control: number, value: string) => {
  const select = tab().querySelectorAll("select")[control]!;
  select.value = value;
  select.dispatchEvent(new Event("change", { bubbles: true }));
};

async function until(check: () => boolean) {
  const deadline = Date.now() + 8000;
  while (!check() && Date.now() < deadline) await Bun.sleep(5);
  expect(check()).toBe(true);
}

beforeAll(async () => {
  GlobalRegistrator.register({ url: "https://skill-sync.test/#workflows" });
  document.body.innerHTML = '<div id="workflows"></div>';
  window.skillSyncWorkflows = { current: () => snapshot };
  Object.assign(globalThis, {
    fetch: (url: URL, init: RequestInit) => new Promise<Response>(reply => requests.push({ url, signal: init.signal!, reply })),
  });
  // happy-dom has no layout. Supply dimensions, leaving the renderer, ELK and task dialog intact.
  Object.defineProperty(HTMLElement.prototype, "clientWidth", { configurable: true, get: () => 390 });
  Object.defineProperty(HTMLElement.prototype, "offsetWidth", { configurable: true, get: () => 160 });
  Object.defineProperty(HTMLElement.prototype, "offsetHeight", { configurable: true, get: () => 56 });
  Object.assign(globalThis, { matchMedia: window.matchMedia.bind(window) });
  await import("../src/client/workflows.tsx");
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
  await until(() => !tab().firstChild);
});
afterAll(async () => {
  const { workflowsRoot } = await import("../src/client/workflows.tsx");
  workflowsRoot?.unmount();
  // React schedules work on the next event loop turn, even when the tab already rendered nothing.
  await new Promise<void>(resolve => setImmediate(resolve));
  await GlobalRegistrator.unregister();
});

const roots = () => [...tab().querySelectorAll("div")].flatMap(element => element.shadowRoot ? [element.shadowRoot] : []);
const key = () => roots()[0]?.querySelector<HTMLButtonElement>(".key-toggle");
const diagram = () => roots()[1]?.querySelector<HTMLElement>(".editor");
const find = () => diagram()?.querySelector<HTMLButtonElement>('.stage .copy[aria-label="Find"]');

test("the chosen computer supplies the diagram, child links, connection labels and safe text for old daemons", async () => {
  expect(requests[0]!.url.pathname).toBe("/dashboard/workflows");
  expect(requests[0]!.url.searchParams.get("machine")).toBe(computer);
  requests[0]!.reply(Response.json({ graphs: [child, parent] }));
  await until(() => !!find());
  expect(tab().querySelector(".workflow-connections summary")?.textContent).toBe("2 connections");
  expect(tab().textContent).toContain("Watch › Inbox");
  expect(diagram()?.textContent?.match(/Task counts and metrics unavailable/g)).toHaveLength(1);
  expect(tab().querySelector(".workflow-bar")).toBeNull();
  expect(tab().querySelector(".workflow-bar button")).toBeNull();
  const zoom = () => diagram()?.querySelector('[aria-label="Reset zoom"]')?.textContent;
  diagram()?.querySelector<HTMLButtonElement>('[aria-label="Zoom in"]')!.click();
  expect(zoom()).toBe("125%");
  find()!.click();
  await until(() => !!diagram()?.textContent?.includes(unsafe));
  expect(zoom()).toBe("100%");
  expect(diagram()?.querySelector("img")).toBeNull();
  expect(tab().querySelector("img")).toBeNull();
  expect(tab().querySelector(".workflow-connections")?.textContent).toContain(unsafe);
  expect(requests).toHaveLength(1);
  refresh(computer);
  await until(() => requests.length === 2);
  requests[1]!.reply(Response.json({ graphs: [parent] }));
  await until(() => !!find());
});

test("the key stays open while loading, with an old daemon, no workflows, an error or no online computer", async () => {
  const legend = key()!;
  legend.click();
  const expectOpenLegend = () => {
    expect(key()).toBe(legend);
    expect(legend.getAttribute("aria-expanded")).toBe("true");
    expect(tab().querySelectorAll(".workflow-filters select")).toHaveLength(2);
  };
  requests[0]!.reply(Response.json({ graphs: null }));
  await until(() => tab().textContent!.includes("hasn’t reported"));
  expectOpenLegend();
  expect(tab().textContent).toContain("Skill Sync 0.40.2 or later");
  refresh(computer);
  await until(() => requests.length === 2);
  requests[1]!.reply(Response.json({ graphs: [] }));
  await until(() => tab().textContent!.includes("has no workflows"));
  expectOpenLegend();
  refresh(computer);
  await until(() => requests.length === 3);
  requests[2]!.reply(Response.json({ graphs: [parent] }, { status: 503 }));
  await until(() => tab().textContent!.includes("Could not load"));
  expectOpenLegend();
  snapshot.machines = [{ id: computer, online: false }];
  refresh();
  await until(() => tab().textContent!.includes("is offline"));
  expectOpenLegend();
  expect(requests).toHaveLength(3);
  snapshot.machines = [];
  refresh();
  await until(() => tab().textContent!.includes("No computers"));
  expectOpenLegend();
});

test("the tab loads only the chosen workflow and refreshes on demand, with an unmeasured fallback", async () => {
  requests[0]!.reply(Response.json({ graphs: [parent], workflowActivity: true }));
  await until(() => requests.length === 2);
  expect(requests[1]!.url.searchParams.get("machine")).toBe(computer);
  expect(requests[1]!.url.searchParams.get("workflow")).toBe("Watch");
  requests[1]!.reply(Response.json(activity));
  await until(() => !!diagram()?.textContent?.includes("Watch for comments"));
  expect(roots()).toHaveLength(2);
  expect(diagram()?.querySelectorAll(".key-toggle:not([hidden])")).toHaveLength(0);
  await until(() => !!diagram()?.querySelector('[data-operation="action"]'));
  expect(diagram()?.textContent).toContain("reopen");
  expect(diagram()?.querySelector('[data-mode="now"]')?.getAttribute("aria-pressed")).toBe("true");
  expect(diagram()?.querySelector(".workflow-summary")?.textContent).toContain("0 running");
  diagram()?.querySelector<HTMLButtonElement>('[data-mode="arrivals"]')!.click();
  expect(diagram()?.querySelector(".workflow-summary")?.textContent).toContain("p90: 5s");
  diagram()?.querySelector<HTMLButtonElement>('[data-stat="p99"]')!.click();
  expect(diagram()?.querySelector(".workflow-summary")?.textContent).toContain("p99: 5.5s");
  diagram()?.querySelector<HTMLButtonElement>('[data-hours="168"]')!.click();
  expect(diagram()?.querySelector(".workflow-summary")?.textContent).toContain("7d");
  diagram()?.querySelector<HTMLButtonElement>('[data-metric="usage"]')!.click();
  const summary = diagram()?.querySelector(".workflow-summary")?.textContent;
  expect(summary).toContain("Anthropic · Claude");
  expect(summary).toContain("Max · 5 h");
  expect(summary).toContain("p99: $0.20");
  expect(summary).toContain("p99: 2%");
  diagram()?.querySelector<HTMLButtonElement>('[data-mode="now"]')!.click();
  expect(requests).toHaveLength(2);
  expect(diagram()?.textContent).not.toContain("Task 37");
  await until(() => !diagram()?.querySelector(".measuring") && !!diagram()?.querySelector(".stage .queued:not(:disabled)"));
  const openTasks = () => {
    diagram()?.querySelector<HTMLButtonElement>(".queued:not(:disabled)")!.click();
    const dialog = diagram()!.querySelector<HTMLDialogElement>("dialog[open]")!;
    expect(dialog.textContent).toContain("Task 37");
    return dialog;
  };
  const dialog = openTasks();
  dialog.querySelector<HTMLButtonElement>('[aria-label="Close task list"]')!.click();
  expect(dialog.textContent).toBe("");
  openTasks().dispatchEvent(new Event("cancel", { cancelable: true }));
  expect(dialog.textContent).toBe("");
  openTasks();
  tab().querySelector<HTMLButtonElement>(".workflow-bar button")!.click();
  await until(() => requests.length === 3);
  requests[2]!.reply(Response.json(null, { status: 503 }));
  await until(() => !!tab().textContent?.includes("Could not load activity from " + computer));
  expect(diagram()?.textContent?.match(/Task counts and metrics unavailable/g)).toHaveLength(1);
  await until(() => !diagram()?.querySelector(".measuring"));
  expect(diagram()?.querySelector(".canvas")?.getAttribute("aria-label")).toBe("Watch");
  expect(diagram()?.querySelector(".canvas")?.textContent).not.toContain("reopen");
  expect(diagram()?.querySelector("dialog[open]")).toBeNull();
  expect(dialog.textContent).toBe("");
  expect(diagram()?.textContent).not.toContain("Task 37");
});

test("refresh replaces model readings and rejects private data before rendering it", async () => {
  requests[0]!.reply(Response.json({ graphs: [parent], workflowActivity: true }));
  await until(() => requests.length === 2);
  requests[1]!.reply(Response.json(groupedActivity));
  const panels = () => diagram()?.querySelector(".model-panels");
  await until(() => !!panels()?.textContent?.includes("Studio"));
  const reload = () => tab().querySelector<HTMLButtonElement>(".workflow-bar button")!.click();
  reload();
  await until(() => requests.length === 3);
  requests[2]!.reply(Response.json({ workflow: groupedActivity.workflow, runtime: activity.runtime }));
  await until(() => !!panels()?.textContent?.includes("Active model unknown"));
  expect(panels()?.textContent).not.toContain("Studio");
  reload();
  await until(() => requests.length === 4);
  requests[3]!.reply(Response.json({ ...groupedActivity, runtime: {
    ...groupedActivity.runtime, modelGroups: { writing: { ...groupedActivity.runtime.modelGroups.writing, token: "private" } },
  } }));
  await until(() => !!tab().textContent?.includes("Could not load activity"));
  expect(diagram()?.querySelector("#model-groups")).toBeNull();
  expect(diagram()?.textContent).not.toContain("private");
});

test("Skill refinement shows the shared activity diagram with the SQLite dashboard's step records and links", async () => {
  const { createRoot } = await import("react-dom/client");
  const { createElement } = await import("react");
  const { RefinementSteps } = await import("../src/client/refinement.tsx");
  const original = globalThis.IntersectionObserver;
  let show: (() => void) | undefined;
  Object.assign(globalThis, { IntersectionObserver: class {
    constructor(callback: (entries: { isIntersecting: boolean }[]) => void) {
      show = () => callback([{ isIntersecting: true }]);
    }
    observe() {}
    disconnect() {}
  } });
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  try {
    const renderReport = (runs: number) => root.render(createElement(RefinementSteps, {
      machine: computer,
      graph: {
        workflow: "Watch", declared: true,
        steps: [{ name: "Find", workflow: null, runs: "agentic", description: "Find comments" }],
        edges: parent.edges.map(edge => ({ ...edge, runs })),
        undeclared: [{ from: "Find", to: "Review", runs: 1 }],
      },
      box: () => ({ title: "Find", href: "#refinement", body: "3 calls" }),
    }));
    renderReport(3);
    await until(() => !!show);
    expect(requests).toHaveLength(1);
    expect(host.textContent).toContain("3 calls");
    expect(host.textContent).toContain("Find → Review (1)");
    expect(host.querySelector("a")?.getAttribute("href")).toBe("#refinement");
    show!();
    await until(() => requests.length === 2);
    expect(requests[1]!.url.searchParams.get("machine")).toBe(computer);
    expect(requests[1]!.url.searchParams.get("workflow")).toBe("Watch");
    requests[1]!.reply(Response.json(groupedActivity));
    const editor = () => [...host.querySelectorAll("div")].find(element => element.shadowRoot)?.shadowRoot;
    await until(() => !!editor()?.querySelector(".workflow-summary")?.textContent?.includes("1 waiting"));
    expect(editor()?.querySelector("#step-assignments")?.textContent).toContain("Studio");
    editor()?.querySelector<HTMLButtonElement>('[data-mode="arrivals"]')!.click();
    expect(editor()?.querySelector(".workflow-summary")?.textContent).toContain("p90: 5s");
    editor()?.querySelector<HTMLButtonElement>('[data-mode="now"]')!.click();
    expect(editor()?.querySelector(".key-toggle:not([hidden])")).not.toBeNull();
    await until(() => !editor()?.querySelector(".measuring") && !!editor()?.querySelector(".stage .queued:not(:disabled)"));
    const zoom = () => editor()?.querySelector('[aria-label="Reset zoom"]')?.textContent;
    editor()?.querySelector<HTMLButtonElement>('[aria-label="Zoom out"]')!.click();
    expect(zoom()).toBe("80%");
    const current = editor()?.querySelector(".flow");
    editor()?.querySelector<HTMLButtonElement>(".queued:not(:disabled)")!.click();
    const dialog = editor()?.querySelector("dialog[open]");
    expect(dialog?.textContent).toContain("Task 37");
    // The SQLite figures poll updates step records independently of the activity snapshot.
    renderReport(4);
    await until(() => !!host.textContent?.includes("(4 runs)"));
    expect(dialog?.hasAttribute("open")).toBe(true);
    expect(editor()?.querySelector(".flow") === current).toBe(true);
    expect(editor()?.querySelector("#step-assignments")?.textContent).toContain("Studio");
    expect(zoom()).toBe("80%");
    dialog?.querySelector<HTMLButtonElement>('[aria-label="Close task list"]')!.click();
    host.querySelector<HTMLButtonElement>(".workflow-bar button")!.click();
    await until(() => requests.length === 3);
    requests[2]!.reply(Response.json(null, { status: 404 }));
    await until(() => !host.querySelector(".workflow-bar"));
    expect(editor()?.querySelector("#model-groups")).toBeNull();
    expect(editor()?.querySelector(".workflow-summary")?.textContent).toBe("Task counts and metrics unavailable");
    await until(() => !!editor()?.querySelector(".flow:not(.measuring) [data-step='step-0']"));
    expect(zoom()).toBe("80%");
  } finally {
    root.unmount();
    host.remove();
    globalThis.IntersectionObserver = original;
  }
});

test("switching machines and closing the tab cancel in-flight requests and discard late activity", async () => {
  snapshot.machines = [...snapshot.machines, { id: "Laptop", online: true }];
  refresh();
  await until(() => requests.length === 2);
  refresh("Laptop");
  requests[1]!.reply(Response.json({ graphs: [parent], workflowActivity: true }));
  await until(() => requests.length === 3);
  choose(0, "Laptop");
  await until(() => requests.length === 4 && requests[2]!.signal.aborted);
  expect(requests[3]!.url.searchParams.get("machine")).toBe("Laptop");
  requests[3]!.reply(Response.json({ graphs: [parent], workflowActivity: true }));
  await until(() => requests.length === 5);
  requests[2]!.reply(Response.json(activity));
  expect(diagram()?.textContent).not.toContain("Watch for comments");
  snapshot.active = false;
  refresh();
  await until(() => !tab().firstChild && requests[4]!.signal.aborted);
  expect(tab().textContent).toBe("");
});

test("each computer keeps its own workflow selection even when both offer the same workflows", async () => {
  snapshot.machines = [...snapshot.machines, { id: "Second", online: true }];
  refresh();
  await until(() => requests.length === 2);
  const graphs = [parent, child];
  requests[1]!.reply(Response.json({ graphs }));
  await until(() => !!diagram());
  choose(1, "Inbox");
  await until(() => diagram()?.querySelector(".canvas")?.getAttribute("aria-label") === "Inbox");
  choose(0, "Second");
  await until(() => requests.length === 3);
  requests[2]!.reply(Response.json({ graphs }));
  await until(() => diagram()?.querySelector(".canvas")?.getAttribute("aria-label") === "Watch");
  choose(0, computer);
  await until(() => requests.length === 4);
  requests[3]!.reply(Response.json({ graphs }));
  await until(() => diagram()?.querySelector(".canvas")?.getAttribute("aria-label") === "Inbox");
});
