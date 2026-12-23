import { afterAll, beforeAll, expect, test } from "bun:test";
import { chromium, type Browser, type Page } from "playwright-core";
import { dashboardPage } from "../src/pages";
import { workflowDiagram } from "../src/client/workflow-diagram";
import type { WorkflowGraph } from "../src/workflow-graphs";
import { activity } from "./activity-fixture";

// Exercise the client assets produced by jive:cicd:build. Only the daemon and hub are simulated.
const graph: WorkflowGraph = {
  name: "Watch", description: "Watch incoming comments.",
  steps: ["Find", "Review", "Reply", "Verify", "Finish"].map(name => ({
    name, description: name + " the comment.", workflow: null, kind: "code",
  })),
  edges: [
    { from: "run starts", to: "Find", when: "timer" },
    { from: "Find", to: "Review", when: "needs review" },
    { from: "Find", to: "Finish", when: "already answered" },
    { from: "Review", to: "Review", when: "retry" },
    { from: "Review", to: "Reply", when: "approved" },
    { from: "Reply", to: "Verify", when: "sent" },
    { from: "Verify", to: "Finish", when: "verified" },
    { from: "Finish", to: "run ends", when: "always" },
  ],
};
const workflow = workflowDiagram(graph);
const runtime = {
  ...activity.runtime,
  steps: Object.fromEntries(workflow.steps.map(step => [step.id, activity.runtime.workflow])),
  edges: Object.fromEntries(workflow.edges.map(edge => [edge.id, activity.runtime.workflow])),
};
const snapshot = {
  type: "snapshot", version: "test", publishedVersion: null, skills: [], accounts: [], machineIds: { local: "Desk" },
  machines: [{ key: "local", id: "Desk", online: true, folders: [], daemonVersion: "0.40.2", discordBot: null, slackBot: null }],
};
const target = { value: 10, setOn: { kind: "app" } };
const retention = { days: target, atLeastRuns: target, storedHere: { days: false, atLeastRuns: false } };
const steps = graph.steps.map(step => ({ ...step, runs: step.kind, model: null, retention }));
const report = {
  type: "refinement", machineKey: "local", reportedAt: 0,
  refinement: { state: "running", data: {
    cpu: { limit: 2, use: null }, runsNow: [],
    view: {
      at: 0, top: { name: graph.name, description: graph.description, steps }, outermost: [], system: [],
      workflows: [], spending: null, appRetention: retention, queueHistory: [],
    },
  } },
};
const figures = {
  workflow: graph.name, hours: 24, at: 0, steps: [], total: { calls: 0 }, blocked: [],
  graph: { workflow: graph.name, declared: true, steps, edges: graph.edges.map(edge => ({ ...edge, runs: 3 })), undeclared: [] },
  needingAnAgent: { reasons: [] }, yields: { now: { runs: 0 }, before: { runs: 0 } },
  runCosts: { median: null }, funnel: { runs: 0, since: 0 },
};

let browser: Browser;
beforeAll(async () => {
  // Chrome ships on the Ubuntu runner. No browser download or local server is needed.
  browser = await chromium.launch({ channel: "chrome", headless: true });
});
afterAll(async () => { await browser?.close(); });

async function serveDashboard(page: Page, measured: boolean, errors: string[]) {
  let reads = 0;
  await page.routeWebSocket("**/dashboard/live", socket => {
    socket.onMessage(() => { errors.push("Unexpected write to dashboard socket"); });
    socket.send(JSON.stringify(snapshot));
    socket.send(JSON.stringify(report));
  });
  await page.route("**/*", async route => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin === "https://skill-sync.test" && request.method() === "GET") {
      if (url.pathname === "/") return route.fulfill({ contentType: "text/html", body: await dashboardPage("test").text() });
      if (/^\/[\w-]+\.(css|js)$/.test(url.pathname)) return route.fulfill({ path: "public" + url.pathname });
      if (url.pathname === "/dashboard/refinement-figures") return route.fulfill({ json: figures });
      if (url.pathname === "/dashboard/workflows" && url.searchParams.get("machine") === "Desk") {
        if (!url.searchParams.has("workflow")) return route.fulfill({ json: { graphs: [graph], workflowActivity: measured || undefined } });
        if (!measured) return route.fulfill({ status: 404 });
        reads++;
        return route.fulfill({ json: { workflow, runtime: { ...runtime, asOf: runtime.asOf + reads * 60_000 } } });
      }
    }
    errors.push(request.url());
    return route.abort();
  });
}

const cases = ["workflows", "refinement"].flatMap(tab => [390, 1280].flatMap(width =>
  [true, false].map(measured => ({ tab, width, measured }))));

test.each(cases)("$tab at $width px with activity=$measured", async ({ tab, width, measured }) => {
  const phone = width === 390;
  const page = await browser.newPage({ viewport: { width, height: 844 }, isMobile: phone, hasTouch: phone });
  page.setDefaultTimeout(8_000);
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  try {
    await serveDashboard(page, measured, errors);
    await page.goto("https://skill-sync.test/#" + tab);
    const root = page.locator("#" + tab);
    if (tab === "refinement") await root.locator('[data-section="Steps"]').evaluate(el => el.scrollIntoView());
    if (measured) await root.locator(".workflow-bar").getByText(/As of/).waitFor();
    else await root.getByText("Task counts and metrics unavailable", { exact: true }).waitFor();
    const canvas = root.locator(".canvas");
    const flow = canvas.locator(".stage > .flow");
    const edge = flow.locator('[data-edge="edge-1"]');
    if (measured) await edge.locator("button.queued").waitFor();
    await edge.evaluate(el => el.scrollIntoView({ block: "center", inline: "center" }));
    await edge.hover();
    // Both halves of the edge plus the decision and merge stems, without neighbouring branches.
    const traced = () => flow.locator("polyline.traced").evaluateAll(lines => lines.map(line => line.getAttribute("data-from")).sort());
    const route = ["decision:step-0", "line:edge-1", "merge:step-1", "node:step-0"];
    expect(await traced()).toEqual(route);
    await page.mouse.move(1, 1);
    expect(await flow.locator(".traced").count()).toBe(0);
    const wire = await flow.locator('polyline[data-to="line:edge-1"]').evaluate((line: SVGPolylineElement) => {
      const point = line.getPointAtLength(line.getTotalLength() - 7).matrixTransform(line.getScreenCTM()!);
      return { x: point.x, y: point.y };
    });
    await page.mouse.move(wire.x, wire.y);
    expect(await traced()).toEqual(route);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);

    const reset = root.getByRole("button", { name: "Reset zoom" });
    const before = await page.evaluate(() => ({ scroll: scrollY, scale: visualViewport?.scale }));
    const { x, y } = await canvas.evaluate(el => {
      const rect = el.getBoundingClientRect();
      return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
    });
    await page.mouse.move(x, y);
    if (phone) {
      const session = await page.context().newCDPSession(page);
      const points = (gap: number) => [{ id: 1, x: x - gap, y }, { id: 2, x: x + gap, y }];
      await session.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: points(40) });
      await session.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: points(60) });
      await session.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    } else {
      await page.mouse.wheel(0, -150);
    }
    await reset.filter({ hasText: phone ? "150%" : "135%" }).waitFor();
    const zoom = await reset.innerText();
    const top = await canvas.evaluate(el => el.scrollTop);
    await page.mouse.down();
    await page.mouse.move(x, y - 60, { steps: 4 });
    await page.mouse.up();
    expect(Math.abs(await canvas.evaluate(el => el.scrollTop) - top - 60)).toBeLessThan(2);
    expect(await root.locator("dialog[open], .canvas.dragging").count()).toBe(0);
    expect(await page.evaluate(() => ({ scroll: scrollY, scale: visualViewport?.scale }))).toEqual(before);

    if (measured) {
      const queued = edge.locator("button.queued");
      if (phone) await queued.tap();
      else await queued.click();
      const dialog = root.locator("dialog[open]");
      expect(await dialog.innerText()).toContain("Task 37");
      await dialog.getByRole("button", { name: "Close task list" }).click();
      const stamp = root.locator(".workflow-bar span");
      const previous = await stamp.innerText();
      const offset = await canvas.evaluate(el => [el.scrollLeft, el.scrollTop]);
      await root.getByRole("button", { name: "Refresh", exact: true }).click();
      await stamp.filter({ hasText: previous }).waitFor({ state: "hidden" });
      await root.locator(".workflow-bar").getByText(/As of/).waitFor();
      await canvas.locator(".measuring").waitFor({ state: "detached" });
      expect(await stamp.innerText()).not.toBe(previous);
      expect(await reset.innerText()).toBe(zoom);
      expect(await canvas.evaluate(el => [el.scrollLeft, el.scrollTop])).toEqual(offset);
    } else {
      expect(await root.locator(".workflow-bar").count()).toBe(0);
    }
    await reset.click();
    expect(await reset.innerText()).toBe("100%");
    await canvas.evaluate(el => el.scrollIntoView({ block: "center" }));
    const outside = await page.evaluate(() => scrollY);
    await page.mouse.move(2, 50);
    await page.mouse.wheel(0, -100);
    await page.waitForFunction(start => scrollY < start, outside);
    expect(await reset.innerText()).toBe("100%");
    expect(errors).toEqual([]);
  } finally {
    await page.close();
  }
});
