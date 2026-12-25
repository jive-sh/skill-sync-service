import { afterAll, beforeAll, expect, test } from "bun:test";
import { chromium, type Browser, type Locator, type Page } from "playwright-core";
import { dashboardPage } from "../src/pages";
import { workflowDiagram } from "../src/client/workflow-diagram";
import type { WorkflowGraph } from "../src/workflow-graphs";
import { activity, groupedActivity, modelGroups, modelReadings } from "./activity-fixture";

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
    { from: "Reply", to: "run ends", when: "comment deleted" },
    { from: "Verify", to: "run ends", when: "reply removed" },
    // Find, Reply and Finish each connect to Review, Verify and End, forcing a crossing in any layout.
    { from: "Find", to: "Verify", when: "reply exists" },
    { from: "Find", to: "run ends", when: "nothing new" },
    { from: "Review", to: "Finish", when: "no reply needed" },
  ],
};
const workflow = workflowDiagram(graph);
const groupedWorkflow = {
  ...workflow, modelGroups,
  inputs: [{ id: "input-0", name: "timer", schedule: "Every hour" }],
  edges: workflow.edges.map(edge => edge.from === "input-0" ? { ...edge, guard: "Hourly check" } : edge),
  steps: workflow.steps.map(step => {
    if (step.title === "Review") return { ...step, kind: "decision", modelGroup: "screening",
      models: groupedActivity.workflow.steps[0].models, question: "Is a reply needed?" };
    if (step.title === "Reply") return { ...step, kind: "agent", modelGroup: "writing", models: modelGroups.writing.choices };
    return step;
  }),
};
const { queued, windows } = activity.runtime.workflow;
const running = [{ id: "43", title: "Task 43", since: 1700000000000 }];
// Three tasks finished today. Two took the review path, one of them in the last hour.
// The older reviewed task retried once. Both reviewed tasks reached Verify and Finish.
const visits = (day: number, hour: number) => ({
  1: { ...windows[1], finishedThrough: hour },
  24: { ...windows[24], finishedThrough: day, wait: day ? { total: 8000, p50: 1000, p90: 2000, p99: 3000 } : null },
  168: { ...windows[168], finishedThrough: day },
});
const recentPath = [0, 1, 4, 5, 6, 7];
const pathsToday = [recentPath, [0, 1, 3, 4, 5, 6, 7], [0, 2, 7]];
const runtime = {
  ...activity.runtime,
  workflow: { ...activity.runtime.workflow, running },
  steps: Object.fromEntries(workflow.steps.map(step => [step.id, {
    running: step.title === "Review" ? running : [], queued: step.title === "Review" ? queued : [],
    windows: visits(step.title === "Find" || step.title === "Finish" ? 3 : 2, 1),
  }])),
  edges: Object.fromEntries(workflow.edges.map((edge, index) => [edge.id, {
    running: [], queued: index === 1 ? queued : [],
    windows: visits(pathsToday.filter(path => path.includes(index)).length, recentPath.includes(index) ? 1 : 0),
  }])),
  ends: { end: { running: [], queued: [], windows } },
};
const groupedRuntime = {
  ...runtime, modelGroups: modelReadings,
  workflow: { ...groupedActivity.runtime.workflow, running },
  steps: Object.fromEntries(Object.entries(runtime.steps).map(([id, step]) => [id, {
    ...step, windows: { ...step.windows, 24: {
      ...step.windows[24], time: { ...windows[24].time, average: 2375 },
    } },
  }])),
};
type Report = "graph" | "legacy" | "grouped";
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

async function serveDashboard(page: Page, version: Report, errors: string[], catalog = graph) {
  const measured = version !== "graph";
  const data = version === "grouped" ? { workflow: groupedWorkflow, runtime: groupedRuntime } : { workflow, runtime };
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
        if (!url.searchParams.has("workflow")) return route.fulfill({ json: { graphs: [catalog], workflowActivity: measured || undefined } });
        if (!measured) return route.fulfill({ status: 404 });
        reads++;
        return route.fulfill({ json: { ...data, runtime: { ...data.runtime, asOf: runtime.asOf + reads * 60_000 } } });
      }
    }
    errors.push(request.url());
    return route.abort();
  });
}

// Keep every drag inside the canvas, including when the graph is entirely outside it.
async function drag({ canvas, dx, dy }: { canvas: Locator; dx: number; dy: number }) {
  const { mouse } = canvas.page();
  const box = (await canvas.boundingBox())!;
  const gestures = Math.ceil(Math.max(Math.abs(dx) / (box.width * .8), Math.abs(dy) / (box.height * .8)));
  for (let index = 0; index < gestures; index++) {
    const part = (distance: number) => Math.round(distance * (index + 1) / gestures) - Math.round(distance * index / gestures);
    const moveX = part(dx), moveY = part(dy);
    const x = Math.round(box.x + (box.width - moveX) / 2);
    const y = Math.round(box.y + (box.height - moveY) / 2);
    await mouse.move(x, y);
    await mouse.down();
    await mouse.move(x + moveX, y + moveY);
    await mouse.up();
  }
}

function viewport(canvas: Locator) {
  return canvas.evaluate(el => {
    const frame = el.getBoundingClientRect();
    const stage = el.querySelector(".stage")!.getBoundingClientRect();
    const dot = el.querySelector(".stage .start")!.getBoundingClientRect();
    return {
      x: stage.left - frame.left, y: stage.top - frame.top,
      width: stage.width, height: stage.height,
      entry: dot.left + dot.width / 2 - frame.left - frame.width / 2,
      scroll: { x: el.scrollLeft, y: el.scrollTop }, overflow: getComputedStyle(el).overflow,
    };
  });
}

async function centerInCanvas({ canvas, target }: { canvas: Locator; target: Locator }) {
  const delta = await target.evaluate(el => {
    const canvas = el.closest(".canvas")!.getBoundingClientRect();
    const box = el.getBoundingClientRect();
    return { dx: canvas.left - box.left + (canvas.width - box.width) / 2,
      dy: canvas.top - box.top + (canvas.height - box.height) / 2 };
  });
  await drag({ canvas, ...delta });
}

const wireSelector = ".wires > path[data-from][data-to]";

async function checkJunctions(flow: Locator, diagram = workflow) {
  const geometry = await flow.evaluate((el, selector) => {
    const lines = Array.from(el.querySelectorAll<SVGPathElement>(selector), line => ({
      from: line.dataset.from, to: line.dataset.to,
      start: line.getPointAtLength(0).matrixTransform(line.getScreenCTM()!),
      end: line.getPointAtLength(line.getTotalLength()).matrixTransform(line.getScreenCTM()!),
    }));
    const touches = (point: DOMPoint, end: DOMPoint) => Math.hypot(point.x - end.x, point.y - end.y) < 1;
    const merges = Array.from(el.querySelectorAll<SVGPolygonElement>(".merge > svg > polygon"), polygon => {
      const points = Array.from(polygon.points, point => point.matrixTransform(polygon.getScreenCTM()!));
      const top = Math.min(...points.map(point => point.y));
      const bottom = Math.max(...points.map(point => point.y));
      const peaks = points.filter(point => point.y === top).sort((a, b) => a.x - b.x);
      const tips = points.filter(point => point.y === bottom);
      const shoulders = points.filter(point => point.y === Math.max(...points.filter(p => p.y < bottom).map(p => p.y)));
      const bounds = polygon.getBoundingClientRect();
      return {
        branches: peaks.map(peak => lines.filter(line => touches(peak, line.end)).map(line => line.from)),
        stem: lines.filter(line => tips.some(tip => touches(tip, line.start))).map(line => line.to),
        flat: shoulders.length === 4 && new Set(shoulders.map(point => point.x)).size === 4,
        centered: tips.length === 1 && Math.abs(tips[0]!.x - (peaks[0]!.x + peaks.at(-1)!.x) / 2) < 1,
        spaced: peaks.every((peak, i) => Math.abs(peak.x - bounds.left - bounds.width * (i + .5) / peaks.length) < 1),
      };
    });
    const outcomes = Array.from(el.querySelectorAll<SVGSVGElement>(".activity[data-step] > .outcomes > .outcome[data-outcome] > svg"), tip => {
      const button = tip.parentElement!;
      const id = button.dataset.outcome!;
      const step = button.closest<HTMLElement>(".activity")!.dataset.step!;
      const bounds = tip.getBoundingClientRect();
      const label = el.querySelector('[data-edge="' + id + '"]')!;
      const queue = label.getBoundingClientRect();
      const wires = lines.filter(line => line.from === "node:" + step && line.to === "line:" + id);
      return {
        id, step, text: button.textContent, queue: label.querySelector(".guard")!.textContent,
        connected: wires.length === 1 && touches(new DOMPoint(bounds.left + bounds.width / 2, bounds.bottom), wires[0]!.start)
          && touches(new DOMPoint(queue.left + queue.width / 2, queue.top), wires[0]!.end),
      };
    });
    return { merges, outcomes };
  }, wireSelector);
  expect(await flow.locator('.decision, [data-from^="decision:"], [data-to^="decision:"]').count()).toBe(0);
  const expected = [...Map.groupBy(diagram.edges, edge => edge.to)].filter(([, edges]) => edges.length > 1);
  expect(geometry.merges).toHaveLength(expected.length);
  for (const [id, edges] of expected) {
    const shape = geometry.merges.find(item => item.stem.includes("node:" + id))!;
    expect(shape).toMatchObject({ flat: true, centered: true, spaced: true, stem: ["node:" + id] });
    expect(shape.branches.map(lines => lines.length)).toEqual(edges.map(() => 1));
    expect(shape.branches.flat().sort()).toEqual(edges.map(edge => "line:" + edge.id).sort());
    expect(await flow.locator(wireSelector + '[data-to="node:' + id + '"]').count()).toBe(1);
  }
  const exits = diagram.edges.filter(edge => diagram.steps.some(step => step.id === edge.from));
  expect(geometry.outcomes).toHaveLength(exits.length);
  for (const edge of exits) {
    const text = edge.guard ?? [...diagram.steps, ...diagram.ends ?? []].find(node => node.id === edge.to)!.title;
    expect(geometry.outcomes.find(item => item.id === edge.id)).toEqual({
      id: edge.id, step: edge.from, text, queue: text, connected: true,
    });
  }
}

// Check the compiled SVG in diagram units and CSS pixels. The horizontal break
// must straddle the apex of a different path's semicircle at every zoom.
async function checkCrossings(flow: Locator, scale: number) {
  const result = await flow.evaluate(el => {
    const paths = Array.from(el.querySelectorAll<SVGPathElement>(".wires > path"));
    const arcs: { path: number; x: number; y: number; height: number }[] = [];
    const gaps: { path: number; x: number; y: number; width: number }[] = [];
    for (const [path, line] of paths.entries()) {
      let previous: DOMPoint | undefined;
      for (const match of line.getAttribute("d")!.matchAll(/([MLA])([^MLA]+)/g)) {
        const numbers = match[2]!.trim().split(/\s+/).map(Number);
        const point = new DOMPoint(numbers.at(-2), numbers.at(-1));
        if (previous) {
          const dx = point.x - previous.x, dy = point.y - previous.y;
          const transform = line.getScreenCTM()!;
          const length = Math.hypot(dx * transform.a, dy * transform.d);
          if (match[1] === "A") {
            const [rx, ry, rotation, large, sweep] = numbers;
            if (rx !== 5 || ry !== 5 || rotation !== 0 || large !== 0 || sweep !== Number(dy > 0)
              || dx !== 0 || Math.abs(dy) !== 10) throw new Error("Expected a right-facing semicircle of radius 5");
            arcs.push({ path, x: point.x + rx, y: point.y - dy / 2, height: length });
          } else if (match[1] === "M") {
            if (dy !== 0 || Math.abs(dx) !== 6) throw new Error("Expected a horizontal gap of 6");
            gaps.push({ path, x: point.x - dx / 2, y: point.y, width: length });
          }
        }
        previous = point;
      }
    }
    const paired = (a: { path: number; x: number; y: number }, b: typeof a) =>
      a.path !== b.path && Math.hypot(a.x - b.x, a.y - b.y) < .001;
    return {
      markers: Array.from(el.querySelectorAll("path")).filter(path =>
        path.hasAttribute("marker-end") || getComputedStyle(path).markerEnd !== "none").length,
      heights: arcs.map(arc => arc.height), widths: gaps.map(gap => gap.width),
      paired: arcs.every(arc => gaps.some(gap => paired(arc, gap))) && gaps.every(gap => arcs.some(arc => paired(arc, gap))),
    };
  });
  expect(result.markers).toBe(0);
  expect(result.heights.length).toBeGreaterThan(0);
  expect(result.paired).toBe(true);
  for (const height of result.heights) expect(height).toBeCloseTo(10 * scale, 4);
  for (const width of result.widths) expect(width).toBeCloseTo(6 * scale, 4);
}

async function checkBadges(flow: Locator) {
  const badges = await flow.locator(".activity > .step-count.finished").evaluateAll(items => items.map(item => {
    const badge = item.getBoundingClientRect();
    const card = item.parentElement!;
    const box = card.getBoundingClientRect();
    const visits = item.querySelector(":scope > .visits")!.getBoundingClientRect();
    const metric = item.querySelector<HTMLElement>(":scope > .step-metric")!;
    return {
      label: metric.textContent,
      corner: badge.top < box.top && badge.bottom > box.top && badge.left < box.right && badge.right > box.right,
      stacked: visits.bottom <= metric.getBoundingClientRect().top && metric.scrollWidth <= metric.clientWidth + 1,
      clear: badge.bottom <= card.querySelector(".copy .name")!.getBoundingClientRect().top + 1,
    };
  }));
  expect(badges).toHaveLength(workflow.steps.length);
  for (const badge of badges) expect(badge).toMatchObject({ corner: true, stacked: true, clear: true });
  return badges;
}

const cases = ["workflows", "refinement"].flatMap(tab => [390, 1280].flatMap(width =>
  (["light", "dark"] as const).flatMap(colorScheme =>
    (["graph", "legacy", "grouped"] as const).map(version => ({ tab, width, version, colorScheme })))));

const questions = [
  { name: "Did all required tests pass", answers: ["Yes", "No"] },
  { name: "How risky is this release", answers: ["Low", "Medium", "High"] },
  { name: "Which team should review this change first", answers: ["Web", "API", "Mobile", "Data", "Infra", "QA"] },
  { name: "Can the release owner roll out this change in every region before the scheduled maintenance window begins",
    answers: ["Deploy", "Hold"] },
];
const releaseGraph: WorkflowGraph = {
  name: "Release review", description: "",
  steps: questions.map(({ name }) => ({ name, description: "", kind: "code", workflow: null })),
  edges: [
    { from: "run starts", to: questions[0]!.name, when: "always" },
    ...questions.flatMap(({ name, answers }, index) => answers.map(when => ({
      from: name, to: questions[index + 1]?.name ?? "run ends", when,
    }))),
  ],
};

test.each([390, 1280])("each answer connects its task to a matching queue at %i px", async width => {
  const page = await browser.newPage({ viewport: { width, height: 844 }, colorScheme: width === 390 ? "light" : "dark" });
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  try {
    await serveDashboard(page, "graph", errors, releaseGraph);
    await page.goto("https://skill-sync.test/#workflows");
    const canvas = page.locator("#workflows .canvas");
    const flow = canvas.locator(".stage > .flow");
    await flow.waitFor();
    await checkJunctions(flow, workflowDiagram(releaseGraph));
    expect(await flow.locator('[data-edge="edge-0"] .guard').innerText()).toBe("On started");
    expect(await flow.locator(".outcome").allTextContents()).toEqual(questions.flatMap(({ answers }) => answers));
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
    await canvas.evaluate(el => el.scrollIntoView({ block: "center" }));
    for (const [index, { name, answers }] of questions.entries()) {
      const task = flow.locator('.activity[data-step="step-' + index + '"]');
      expect(await task.locator(".name").innerText()).toBe(name);
      const layout = await task.evaluate(card => {
        const bounds = card.getBoundingClientRect();
        const outcomes = card.querySelector(".outcomes")!.getBoundingClientRect();
        const title = document.createRange();
        title.selectNodeContents(card.querySelector(".name")!);
        const rows = Array.from(title.getClientRects());
        return {
          wrapped: rows.length > 1,
          fits: rows.length > 0 && rows.every(row => row.left > bounds.left && row.right < bounds.right
            && row.top > bounds.top && row.bottom < outcomes.top),
        };
      });
      expect(layout.fits).toBe(true);
      if (index === 3) expect(layout.wrapped).toBe(true);
      expect(await task.locator(".outcome").allTextContents()).toEqual(answers);
      if (width === 1280) {
        await centerInCanvas({ canvas, target: task });
        await page.mouse.move(1, 1);
        const label = index === 3 ? "wrapped" : answers.length;
        await canvas.screenshot({ path: "dist/outcomes-" + label + ".png" });
      }
    }
    expect(errors).toEqual([]);
  } finally {
    await page.close();
  }
});

async function checkModels({ root, canvas, flow, phone }: { root: Locator; canvas: Locator; flow: Locator; phone: boolean }) {
  const panels = root.locator(".canvas + .model-panels");
  const groups = panels.locator("#model-groups .model-group");
  expect(await panels.locator("h2").allTextContents()).toEqual(["Model groups", "Step assignments"]);
  expect(await groups.locator("h3").allTextContents()).toEqual(["Drafting", "Screening"]);
  const choices = groups.locator(".model-choice");
  expect(await choices.locator(".model-rank").allTextContents()).toEqual(["1", "2", "1"]);
  expect(await choices.locator(".model-name").allTextContents()).toEqual(["claude-opus-5-5", "claude-opus-5-5", "Jev"]);
  expect(await choices.locator(".model-connector").allTextContents()).toEqual(["Personal", "Studio", "Review team"]);
  expect(await choices.locator(".model-identity .glyph").evaluateAll(icons => icons.map(icon => icon.getAttribute("data-symbol"))))
    .toEqual(["anthropic", "anthropic", "typesafe"]);
  expect(await groups.locator('.model-choice[aria-current="true"] .model-connector').allTextContents()).toEqual(["Studio", "Review team"]);
  expect(await choices.locator(".model-allowance").allTextContents()).toEqual([
    "5h · 0% remaining", "5h · 62.5% remaining\n7d · Unavailable", "Subscription windows unsupported",
  ]);
  const steps = panels.locator("#step-assignments .step-assignment");
  expect(await steps.locator(".step-name").allTextContents()).toEqual(["Review", "Reply"]);
  expect(await steps.locator(".step-kind").allTextContents()).toEqual(["Decision", "Agentic"]);
  expect(await steps.locator(".assigned-group").allTextContents()).toEqual(["Screening", "Drafting"]);
  expect(await steps.locator(".model-name").allTextContents()).toEqual(["Jev", "claude-opus-5-5"]);
  expect(await steps.locator(".model-connector").allTextContents()).toEqual(["Review team", "Studio"]);
  expect(await panels.locator("button, input, select, textarea, a[href], [contenteditable=true]").count()).toBe(0);
  expect(await panels.evaluate(panel => Array.from(panel.querySelectorAll<HTMLElement>("*")).every(el => el.tabIndex < 0))).toBe(true);
  expect(await panels.locator("h2, h3, .model-choice, .step-assignment").evaluateAll(items => items.every(item => {
    const box = item.getBoundingClientRect();
    const style = getComputedStyle(item);
    return box.left >= 0 && box.right <= innerWidth && box.height > 0 && item.scrollWidth <= item.clientWidth + 1
      && style.visibility === "visible" && parseFloat(style.fontSize) >= 12;
  }))).toBe(true);

  const models = flow.locator('.activity[data-step="step-2"] > .badges > button.model');
  expect(await models.count()).toBe(2);
  expect(await models.locator('.glyph[data-symbol="anthropic"] > svg').count()).toBe(2);
  expect(await models.first().getAttribute("aria-label")).toContain("claude-opus-5-5. Personal. Drafting · 1 of 2");
  const active = models.nth(1);
  expect(await active.getAttribute("aria-label")).toContain("claude-opus-5-5. Studio. Drafting · 2 of 2");
  expect(await active.getAttribute("data-active")).toBe("true");
  expect(await models.first().getAttribute("data-active")).toBeNull();
  expect(await models.first().getAttribute("aria-label")).toContain("5h · 0% remaining");
  await centerInCanvas({ canvas, target: active });
  if (phone) await active.tap();
  else await active.hover();
  const hint = root.getByRole("tooltip");
  await hint.waitFor();
  for (const text of ["claude-opus-5-5", "Studio", "Drafting · 2 of 2", "Active for new tasks", "5h · 62.5% remaining", "7d · Unavailable"]) {
    expect(await hint.textContent()).toContain(text);
  }
  if (phone) await active.tap();
  else await root.page().mouse.move(1, 1);
  await hint.waitFor({ state: "hidden" });
}

test.each(cases)("$tab at $width px in $colorScheme with $version data", async ({ tab, width, colorScheme, version }) => {
  const measured = version !== "graph";
  const grouped = version === "grouped";
  const phone = width === 390;
  const page = await browser.newPage({
    viewport: { width, height: 844 }, isMobile: phone, hasTouch: phone, colorScheme,
  });

  page.setDefaultTimeout(8_000);
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  try {
    await serveDashboard(page, version, errors);
    await page.goto("https://skill-sync.test/#" + tab);
    const root = page.locator("#" + tab);
    if (tab === "refinement") await root.locator('[data-section="Steps"]').evaluate(el => el.scrollIntoView());
    if (measured) await root.locator(".workflow-bar").getByText(/As of/).waitFor();
    else await root.getByText("Task counts and metrics unavailable", { exact: true }).waitFor();
    const canvas = root.locator(".canvas");
    const flow = canvas.locator(".stage > .flow");
    const edge = flow.locator('[data-edge="edge-1"]');
    const waiting = edge.locator("button.queued");
    const review = flow.locator('[data-step="step-1"]');
    const running = review.locator("button.running");
    const current = root.locator('[data-mode="now"]');
    const finished = root.locator('[data-mode="arrivals"]');
    const summary = root.locator(".workflow-summary");
    const checkInProgress = async () => {
      await waiting.waitFor();
      expect(await current.getAttribute("aria-pressed")).toBe("true");
      expect(await root.locator("[data-hours]:visible, [data-stat]:visible, [data-metric]:visible, #units:visible").count()).toBe(0);
      expect(await summary.locator("button:enabled").allInnerTexts()).toEqual(["1 waiting", "1 running"]);
      expect(await summary.locator(".measurement, .usage, .missing").count()).toBe(0);
      expect(await flow.locator(".step-metric, .wait, .terminal .count").count()).toBe(0);
      expect(await waiting.innerText()).toBe("1 waiting");
      expect(await waiting.getAttribute("aria-label")).toContain("1 waiting");
      expect(await running.innerText()).toBe("1 running");
      expect(await flow.locator("button.running.zero:enabled").count()).toBe(workflow.steps.length - 1);
    };
    const capture = async (view: "in-progress" | "finished") => {
      await centerInCanvas({ canvas, target: view === "in-progress" ? review : flow.locator('[data-step="step-4"]') });
      await page.mouse.move(1, 1);
      await root.locator(".editor:has(.canvas)").screenshot({ path: "dist/" + tab + "-" + colorScheme + "-" + view + ".png" });
      await canvas.evaluate(el => el.scrollIntoView({ block: "center" }));
    };
    if (measured) await waiting.waitFor();
    else await edge.waitFor();
    await canvas.evaluate(el => el.scrollIntoView({ block: "center" }));
    const initial = await viewport(canvas);
    expect(Math.abs(initial.entry)).toBeLessThan(1);
    expect(initial.overflow).toBe("clip");
    expect(initial.scroll).toEqual({ x: 0, y: 0 });
    expect(await root.locator(".editor:has(.canvas)").evaluate(el => el.classList.contains("light"))).toBe(colorScheme === "light");
    expect(await flow.locator('[data-edge="edge-0"] .guard').innerText()).toBe(grouped ? "Hourly check" : "timer");
    await checkJunctions(flow);
    await checkCrossings(flow, 1);
    expect(await root.locator("#key .crossing-icon path").count()).toBeGreaterThan(0);
    expect(await root.locator("#key .merge-icon > svg > polygon").count()).toBeGreaterThan(0);
    expect(await root.locator("#key .outcome > svg").count()).toBeGreaterThan(0);
    const recenter = root.getByRole("button", { name: "Recenter", exact: true });
    if (grouped) {
      expect(await review.locator(".question").innerText()).toBe("Is a reply needed?");
      await checkModels({ root, canvas, flow, phone });
      await recenter.click();
      await canvas.evaluate(el => el.scrollIntoView({ block: "center" }));
      expect(await viewport(canvas)).toEqual(initial);
    } else {
      expect(await root.locator("#model-groups, #step-assignments").count()).toBe(0);
    }
    if (measured) {
      expect(await current.innerText()).toBe("In progress");
      expect(await finished.innerText()).toBe("Finished");
      await checkInProgress();
    } else {
      expect(await root.locator("[data-mode]:visible, [data-hours]:visible, [data-stat]:visible, [data-metric]:visible").count()).toBe(0);
      expect(await flow.locator(".step-metric, .queued, .wait, .running").count()).toBe(0);
    }

    const frame = (await canvas.boundingBox())!;
    await drag({ canvas, dx: frame.width - initial.x + 40, dy: frame.height - initial.y + 40 });
    const beyond = await viewport(canvas);
    expect(beyond.x).toBeGreaterThan(frame.width);
    expect(beyond.y).toBeGreaterThan(frame.height);
    await drag({ canvas, dx: -beyond.x - beyond.width - 40, dy: -beyond.y - beyond.height - 40 });
    const opposite = await viewport(canvas);
    expect(opposite.x + opposite.width).toBeLessThan(0);
    expect(opposite.y + opposite.height).toBeLessThan(0);
    expect(opposite.scroll).toEqual(initial.scroll);
    await canvas.press("Home");
    expect(await viewport(canvas)).toEqual(initial);

    const terminal = flow.locator('[data-edge="edge-8"]');
    await centerInCanvas({ canvas, target: terminal });
    await terminal.hover();
    expect(await flow.locator(wireSelector + '.traced[data-from="merge:end"][data-to="node:end"]').count()).toBe(1);
    expect(await flow.locator(wireSelector + '.traced[data-to="merge:end"]').getAttribute("data-from")).toBe("line:edge-8");
    expect(await flow.locator(".traced.merge").count()).toBe(1);
    if (grouped && !phone) await capture("in-progress");
    await centerInCanvas({ canvas, target: edge });
    await edge.hover();
    // Both halves of the edge and the merge stem, without neighbouring outcomes.
    const traced = () => flow.locator(wireSelector + ".traced").evaluateAll(lines => lines.map(line => line.getAttribute("data-from")).sort());
    const route = ["line:edge-1", "merge:step-1", "node:step-0"];
    expect(await traced()).toEqual(route);
    expect(await flow.locator(".outcome.traced").allTextContents()).toEqual(["needs review"]);
    await centerInCanvas({ canvas, target: flow.locator('[data-outcome="edge-1"]') });
    await flow.locator('[data-outcome="edge-1"]').hover();
    expect(await traced()).toEqual(route);
    await centerInCanvas({ canvas, target: edge });
    await page.mouse.move(1, 1);
    expect(await flow.locator(".traced").count()).toBe(0);
    const wire = await flow.locator(wireSelector + '[data-from="node:step-0"][data-to="line:edge-1"]').evaluate((line: SVGGeometryElement) => {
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
    const session = phone ? await page.context().newCDPSession(page) : undefined;
    const release = Date.now() / 1000;
    if (session) {
      const points = (gap: number) => [{ id: 1, x: x - gap, y }, { id: 2, x: x + gap, y }];
      await session.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: points(40), timestamp: release - 1 });
      await session.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: points(60), timestamp: release - .8 });
      await session.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [], timestamp: release - .6 });
    } else {
      await page.mouse.wheel(0, -150);
    }
    await reset.filter({ hasText: phone ? "150%" : "135%" }).waitFor();
    const zoom = await reset.innerText();
    const zoomed = await viewport(canvas);
    await checkCrossings(flow, zoomed.width / initial.width);
    expect(Math.round(zoomed.width / initial.width * 100) + "%").toBe(zoom);
    const input = await page.evaluateHandle(() => {
      const events: string[] = [];
      for (const type of ["touchstart", "touchend", "pointerdown", "pointermove", "pointerup", "pointercancel", "focus", "click"]) {
        document.addEventListener(type, event => {
          const target = event.composedPath()[0] as Element;
          events.push(type + " " + target.tagName + "." + target.className + (event instanceof PointerEvent ? " " + event.pointerId : ""));
        }, true);
      }
      return events;
    });
    if (session) {
      // Stop the finger before lifting it so the next tap opens the list instead of stopping a fling.
      await session.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }], timestamp: release - .4 });
      await session.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: x + 22, y: y - 60 }], timestamp: release - .2 });
      await session.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [], timestamp: release });
    } else await drag({ canvas, dx: 22, dy: -60 });
    const moved = await viewport(canvas);
    expect(Math.abs(moved.x - zoomed.x - 22)).toBeLessThan(1);
    expect(Math.abs(moved.y - zoomed.y + 60)).toBeLessThan(1);
    expect(moved.scroll).toEqual(initial.scroll);
    expect(await root.locator("dialog[open], .canvas.dragging").count()).toBe(0);
    expect(await page.evaluate(() => ({ scroll: scrollY, scale: visualViewport?.scale }))).toEqual(before);

    if (measured) {
      const target = await waiting.evaluate(el => {
        const box = el.getBoundingClientRect();
        const frame = el.closest(".canvas")!.getBoundingClientRect();
        const hit = (el.getRootNode() as ShadowRoot).elementFromPoint(box.x + box.width / 2, box.y + box.height / 2);
        return { inside: box.left >= frame.left && box.right <= frame.right && box.top >= frame.top && box.bottom <= frame.bottom,
          hit: hit === el, box: box.toJSON(), frame: frame.toJSON() };
      });
      expect(target).toMatchObject({ inside: true, hit: true });
      if (phone) await waiting.tap();
      else await waiting.click();
      const dialog = root.locator("dialog[open]");
      expect({ events: await input.jsonValue(), target, errors, opened: await dialog.count() }).toMatchObject({ opened: 1 });
      expect(await dialog.locator("h2").innerText()).toBe("1 waiting now");
      expect(await dialog.innerText()).toContain("Task 37");
      await dialog.getByRole("button", { name: "Close task list" }).click();
      const stamp = root.locator(".workflow-bar span");
      const previous = await stamp.innerText();
      const offset = await viewport(canvas);
      await root.getByRole("button", { name: "Refresh", exact: true }).click();
      await stamp.filter({ hasText: previous }).waitFor({ state: "hidden" });
      await root.locator(".workflow-bar").getByText(/As of/).waitFor();
      await canvas.locator(".measuring").waitFor({ state: "detached" });
      expect(await stamp.innerText()).not.toBe(previous);
      expect(await reset.innerText()).toBe(zoom);
      const refreshed = await viewport(canvas);
      expect(Math.abs(refreshed.x - offset.x)).toBeLessThan(1);
      expect(Math.abs(refreshed.y - offset.y)).toBeLessThan(1);
      expect(refreshed.scroll).toEqual(initial.scroll);
      await recenter.click();
      expect(await reset.innerText()).toBe("100%");
      expect(Math.abs((await viewport(canvas)).entry)).toBeLessThan(1);
      await finished.click();
      await edge.locator(".wait").waitFor();
      expect(await finished.getAttribute("aria-pressed")).toBe("true");
      expect(await root.locator('[data-hours="24"]:visible, [data-stat="p90"]:visible, [data-metric="time"]:visible').count()).toBe(3);
      expect(await summary.innerText()).toContain("3 finished");
      expect(await summary.innerText()).toContain("p90: 5s");
      expect(await root.locator(".workflow-count, .stage button.running, .stage button.queued").count()).toBe(0);
      const visits = review.locator(".step-count.finished > .visits");
      expect(await visits.innerText()).toBe("2 ran · 66.7%");
      expect(await edge.innerText()).toContain("2 · 66.7%");
      expect(await flow.locator(".terminal .count").innerText()).toBe("3 · 100%");
      expect(await edge.locator(".wait").innerText()).toBe("p90: 2s");
      await checkJunctions(flow);
      for (const badge of await checkBadges(flow)) expect(badge.label).toBe("p90: 5s");
      if (grouped && !phone) {
        await canvas.evaluate(el => el.scrollIntoView({ block: "center" }));
        await capture("finished");
      }
      expect(await root.locator("[data-stat]").allTextContents()).toEqual(["Average", "p50", "p90", "p99"]);
      await root.locator('[data-stat="average"]').click();
      const average = grouped ? "Average: 2.4s" : "Average: Unavailable";
      await review.locator(".step-count.finished > .step-metric").filter({ hasText: average }).waitFor();
      expect(await summary.innerText()).toContain(average);
      expect(await visits.innerText()).toBe("2 ran · 66.7%");
      if (grouped) expect(await root.locator("#step-assignments .model-connector").allTextContents()).toEqual(["Review team", "Studio"]);
      await root.locator('[data-stat="p90"]').click();
      await root.locator('[data-hours="1"]').click();
      await edge.locator(".wait").filter({ hasText: "Not measured" }).waitFor();
      expect(await summary.innerText()).toContain("1 finished");
      expect(await visits.innerText()).toBe("1 ran · 100%");
      expect(await edge.innerText()).toContain("1 · 100%");
      expect(await flow.locator('[data-edge="edge-3"]').innerText()).toContain("0 · 0%");
      expect(await flow.locator(".terminal .count").innerText()).toBe("1 · 100%");
      await root.locator('[data-metric="usage"]').click();
      await flow.locator(".step-metric.usage").first().waitFor();
      for (const badge of await checkBadges(flow)) {
        expect(badge.label).toContain("p90: $0.19");
        expect(badge.label).toContain("Max · 5 h");
      }
      await current.click();
      await checkInProgress();
      await canvas.evaluate(el => el.scrollIntoView({ block: "center" }));
      await centerInCanvas({ canvas, target: running });
      if (phone) await running.tap();
      else await running.click();
      expect(await dialog.locator("h2").innerText()).toBe("1 running now");
      expect(await dialog.innerText()).toContain("Task 43");
      await dialog.getByRole("button", { name: "Close task list" }).click();
    } else {
      expect(await root.locator(".workflow-bar").count()).toBe(0);
    }
    await reset.click();
    expect(await reset.innerText()).toBe("100%");
    expect(Math.abs((await viewport(canvas)).entry)).toBeLessThan(1);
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

// A background tab asked for each computer's figures every 15 s all day, about 16,300 requests a day from one laptop
// against the Worker's free allowance of 100,000 (jive-sh/skill-sync-service#3). The page's clock is Playwright's, so
// intervals pass at once; hidden and shown are the Page Visibility API's state and event, set as a browser sets them.
test("Skill refinement asks for figures every 15 s while visible, never while hidden, and at once when shown again", async () => {
  const INTERVAL = 15_000;
  const page = await browser.newPage({ viewport: { width: 1280, height: 844 } });
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  const isFigures = (url: string) => new URL(url).pathname === "/dashboard/refinement-figures";
  let asked = 0;
  page.on("request", request => { if (isFigures(request.url())) asked++; });
  const answered = () => page.waitForResponse(response => isFigures(response.url()));
  const requested = () => page.waitForRequest(request => isFigures(request.url()), { timeout: 5_000 });
  // The next read is scheduled once the page has taken the answer, a few tasks after the response arrives.
  const taken = () => Bun.sleep(500);
  const setVisibility = (state: "hidden" | "visible") => page.evaluate(next => {
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => next });
    Object.defineProperty(document, "hidden", { configurable: true, get: () => next === "hidden" });
    document.dispatchEvent(new Event("visibilitychange"));
  }, state);
  try {
    await page.clock.install();
    await serveDashboard(page, "graph", errors);
    const first = answered();
    await page.goto("https://skill-sync.test/#refinement");
    await first;
    await taken();
    expect(asked).toBe(1);

    // Visible: the next read comes one interval after the answer, as before.
    await page.clock.runFor(INTERVAL - 1_000);
    await taken();
    expect(asked).toBe(1);
    const second = answered();
    await page.clock.runFor(2_000);
    await second;
    await taken();
    expect(asked).toBe(2);

    // Hidden for four intervals: no read.
    await setVisibility("hidden");
    await page.clock.runFor(INTERVAL * 4);
    await taken();
    expect(asked).toBe(2);

    // Shown: a read at once, with no time passing, then the interval resumes from its answer.
    const onReturn = requested();
    const returnAnswered = answered();
    await setVisibility("visible");
    await onReturn;
    await returnAnswered;
    await taken();
    expect(asked).toBe(3);
    const resumed = answered();
    await page.clock.runFor(INTERVAL + 1_000);
    await resumed;
    expect(asked).toBe(4);
    expect(errors).toEqual([]);
  } finally {
    await page.close();
  }
});
