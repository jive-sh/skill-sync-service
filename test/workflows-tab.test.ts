import { afterAll, afterEach, beforeAll, beforeEach, expect, mock, spyOn, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import type { drawWorkflow } from "workflow-renderer/dashboard/view.ts";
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
type Drawing = Parameters<typeof drawWorkflow>[0] & { destroy: ReturnType<typeof mock> };
const requests: Request[] = [];
const drawings: Drawing[] = [];
let delayDrawing: Promise<void> | undefined;
const snapshot = { active: false, machines: [{ id: computer, online: true }, { id: "Laptop", online: true }] };
const refresh = (detail?: string) => window.dispatchEvent(new CustomEvent("skill-sync-workflows", { detail }));
const tab = () => document.getElementById("workflows")!;
const choose = (control: number, value: string) => {
  const select = tab().querySelectorAll("select")[control]!;
  select.value = value;
  select.dispatchEvent(new Event("change", { bubbles: true }));
};

async function until(check: () => boolean) {
  const deadline = Date.now() + 4000;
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
  // happy-dom has no SVG layout. Exercise the real graph adapter, mocking only the viewer's DOM and callbacks.
  mock.module("workflow-renderer/dashboard/view.ts", () => ({
    drawWorkflow: async (input: Parameters<typeof drawWorkflow>[0]) => {
      const destroy = mock(() => {});
      const ids = ["step_0", "flow_0", "flow_1"];
      input.canvas.className = "jive-canvas";
      input.canvas.style.width = "900px";
      input.canvas.innerHTML = '<svg>' + ids.map(id => '<g class="djs-element" data-element-id="' + id + '"></g>').join("") + '</svg>';
      input.canvas.querySelector("g")!.addEventListener("click", () => input.enterStep({ step: "step_0", name: "Find" }));
      drawings.push({ ...input, destroy });
      await delayDrawing;
      return { destroy, elements: () => ids.map(id => ({ id })), importWarnings: [] };
    },
  }));
  await import("../src/client/workflows-tab.tsx");
});

beforeEach(async () => {
  snapshot.active = true;
  snapshot.machines = [{ id: computer, online: true }];
  requests.length = 0;
  drawings.length = 0;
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
  const { workflowsRoot } = await import("../src/client/workflows-tab.tsx");
  workflowsRoot?.unmount();
  // React schedules work on the next event loop turn, even when the tab already rendered nothing.
  await new Promise<void>(resolve => setImmediate(resolve));
  await GlobalRegistrator.unregister();
});

test("the chosen computer supplies the diagram, child links, keyboard targets and escaped inspector text", async () => {
  expect(requests[0]!.url.pathname).toBe("/dashboard/workflows");
  expect(requests[0]!.url.searchParams.get("machine")).toBe(computer);
  requests[0]!.reply(Response.json({ graphs: [child, parent] }));
  await until(() => !!tab().querySelector('[role="button"][aria-label="Find"]'));
  expect(tab().querySelector(".workflow-legend summary")?.textContent).toBe("Diagram legend");
  expect(tab().querySelector(".workflow-connections summary")?.textContent).toBe("2 connections");
  expect(tab().textContent).toContain("Watch › Inbox");
  const button = tab().querySelector<HTMLButtonElement>(".workflow-bar button")!;
  await until(() => !button.disabled);
  button.click();
  await until(() => button.textContent === "Fit width");
  tab().querySelector('[aria-label="Find"]')!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter" }));
  await until(() => drawings.length === 2 && !!tab().querySelector('[role="button"]'));
  expect(drawings[0]!.destroy).toHaveBeenCalledTimes(1);
  expect(tab().querySelector(".workflow-bar strong")!.textContent).toBe("Inbox");
  expect(tab().querySelector("img")).toBeNull();
  const { source } = drawings[1]!;
  for (const html of [
    await source.step({ step: "step_0", name: unsafe }),
    await source.line({ flowId: "flow_0", from: "", into: "" }),
    await source.line({ flowId: "helper", from: unsafe, into: unsafe }),
  ]) {
    const panel = document.createElement("aside");
    panel.innerHTML = html;
    expect(panel.querySelector("img")).toBeNull();
    expect(panel.textContent).toContain(unsafe);
  }
  refresh(computer);
  await until(() => requests.length === 2);
  requests[1]!.reply(Response.json({ graphs: [parent] }));
  await until(() => tab().querySelector(".workflow-bar strong")?.textContent === "Watch");
});

test("the legend stays open while loading, with an old daemon, no workflows, an error or no online computer", async () => {
  const legend = tab().querySelector<HTMLDetailsElement>(".workflow-legend")!;
  expect(legend.querySelector("summary")?.textContent).toBe("Diagram legend");
  legend.open = true;
  const expectOpenLegend = () => {
    expect(tab().querySelector(".workflow-legend")).toBe(legend);
    expect(legend.open).toBe(true);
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

test("a touch screen keeps the open legend and uses the renderer's own zoom controls", async () => {
  const original = window.matchMedia.bind(window);
  const media = spyOn(window, "matchMedia").mockImplementation(query => {
    const result = original(query);
    if (query === "(pointer: coarse)") Object.defineProperty(result, "matches", { value: true });
    return result;
  });
  try {
    const legend = tab().querySelector<HTMLDetailsElement>(".workflow-legend")!;
    legend.open = true;
    requests[0]!.reply(Response.json({ graphs: [child] }));
    await until(() => drawings.length === 1);
    expect(drawings[0]!.touch).toBe(true);
    expect(tab().querySelector(".workflow-bar button")).toBeNull();
    expect(tab().querySelector(".workflow-legend")).toBe(legend);
    expect(legend.open).toBe(true);
  } finally {
    media.mockRestore();
  }
});

test("switching machines cancels the previous request and closing the tab disposes an unfinished drawing", async () => {
  snapshot.machines = [...snapshot.machines, { id: "Laptop", online: true }];
  refresh();
  await until(() => requests.length === 2);
  refresh("Laptop");
  choose(0, "Laptop");
  await until(() => requests.length === 3 && requests[1]!.signal.aborted);
  expect(requests[2]!.url.searchParams.get("machine")).toBe("Laptop");
  const drawing = Promise.withResolvers<void>();
  delayDrawing = drawing.promise;
  requests[2]!.reply(Response.json({ graphs: [child] }));
  await until(() => drawings.length === 1);
  requests[1]!.reply(Response.json({ graphs: [parent] }));
  snapshot.active = false;
  refresh();
  await until(() => !tab().firstChild);
  drawing.resolve();
  delayDrawing = undefined;
  await until(() => drawings[0]!.destroy.mock.calls.length === 1);
  expect(drawings).toHaveLength(1);
  expect(tab().textContent).toBe("");
});
