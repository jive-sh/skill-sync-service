import { afterAll, beforeAll, expect, test } from "bun:test";
import { chromium, type Browser, type Locator, type Page } from "playwright-core";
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
    { from: "Reply", to: "run ends", when: "comment deleted" },
    { from: "Verify", to: "run ends", when: "reply removed" },
    // Find, Reply and Finish each connect to Review, Verify and End, forcing a crossing in any layout.
    { from: "Find", to: "Verify", when: "reply exists" },
    { from: "Find", to: "run ends", when: "nothing new" },
    { from: "Review", to: "Finish", when: "no reply needed" },
  ],
};
const workflow = workflowDiagram(graph);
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

async function serveDashboard(page: Page, measured: boolean, errors: string[], catalog = graph) {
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
        return route.fulfill({ json: { workflow, runtime: { ...runtime, asOf: runtime.asOf + reads * 60_000 } } });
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

const wireSelector = ".wires > [data-from][data-to]";

async function checkJunctions(flow: Locator, diagram = workflow) {
  // Match each rendered polygon to its wire endpoints in screen coordinates. ELK can reorder the paths.
  const junctions = await flow.evaluate((el, selector) => {
    const lines = Array.from(el.querySelectorAll<SVGGeometryElement>(selector + "[marker-end]"), line => ({
      from: line.dataset.from, to: line.dataset.to,
      start: line.getPointAtLength(0).matrixTransform(line.getScreenCTM()!),
      end: line.getPointAtLength(line.getTotalLength()).matrixTransform(line.getScreenCTM()!),
    }));
    return Array.from(el.querySelectorAll<SVGPolygonElement>(".merge > svg > polygon, .decision > svg > polygon"), polygon => {
      const decision = !!polygon.closest(".decision");
      const points = Array.from(polygon.points, point => point.matrixTransform(polygon.getScreenCTM()!));
      const top = Math.min(...points.map(point => point.y));
      const bottom = Math.max(...points.map(point => point.y));
      const peaks = points.filter(point => point.y === (decision ? bottom : top)).sort((a, b) => a.x - b.x);
      const tips = points.filter(point => point.y === (decision ? top : bottom));
      const sides = points.filter(point => point.y !== bottom && point.y !== top);
      const upper = Math.min(...sides.map(point => point.y));
      const lower = Math.max(...sides.map(point => point.y));
      const shoulders = points.filter(point => point.y === (decision ? upper : lower));
      const touches = (point: DOMPoint, end: DOMPoint) => Math.hypot(point.x - end.x, point.y - end.y) < 1;
      const branches = peaks.map(peak => lines.filter(line => touches(peak, decision ? line.start : line.end))
        .map(line => decision ? line.to : line.from));
      const stem = lines.filter(line => tips.some(tip => touches(tip, decision ? line.end : line.start)));
      const bounds = polygon.getBoundingClientRect();
      const labelled = !decision || lines.filter(line => peaks.some(peak => touches(peak, line.start))).every(line => {
        const label = el.querySelector('[data-edge="' + line.to!.slice("line:".length) + '"]')!.getBoundingClientRect();
        return Math.hypot(line.end.x - label.left - label.width / 2, line.end.y - label.top) < 1;
      });
      let wrapped = false;
      let fits = true;
      if (decision) {
        const question = polygon.closest(".decision")!.querySelector(".question")!;
        const text = document.createRange();
        text.selectNodeContents(question);
        const rows = Array.from(text.getClientRects());
        wrapped = rows.length > 1;
        fits = rows.length > 0 && rows.every(row => row.left > bounds.left && row.right < bounds.right
          && row.top > upper && row.bottom < lower);
      }
      return {
        decision, wrapped, fits, labelled, branches, tips: tips.length, stem: stem.map(line => decision ? line.from : line.to),
        flat: shoulders.length === 4 && new Set(shoulders.map(point => point.x)).size === 4,
        centered: Math.abs(tips[0]!.x - (peaks[0]!.x + peaks.at(-1)!.x) / 2) < 1,
        spaced: peaks.every((peak, index) => Math.abs(peak.x - bounds.left - bounds.width * (index + .5) / peaks.length) < 1),
      };
    });
  }, wireSelector);
  for (const decision of [false, true]) {
    const groups = Map.groupBy(diagram.edges, edge => decision ? edge.from : edge.to);
    const expected = [...groups].filter(([, edges]) => edges.length > 1);
    const shapes = junctions.filter(shape => shape.decision === decision);
    expect(shapes).toHaveLength(expected.length);
    for (const [id, edges] of expected) {
      const shape = shapes.find(item => item.stem.includes("node:" + id))!;
      expect(shape).toMatchObject({ flat: true, centered: true, spaced: true, fits: true, labelled: true,
        tips: 1, stem: ["node:" + id] });
      expect(shape.branches.map(lines => lines.length)).toEqual(edges.map(() => 1));
      expect(shape.branches.flat().sort()).toEqual(edges.map(edge => "line:" + edge.id).sort());
      const stem = decision ? '[data-from="node:' + id + '"]' : '[data-to="node:' + id + '"]';
      expect(await flow.locator(wireSelector + stem).count()).toBe(1);
      if (decision) expect(await flow.locator(wireSelector + '[data-from="decision:' + id + '"]').count()).toBe(edges.length);
    }
  }
  return junctions;
}

async function checkBadges(flow: Locator) {
  const badges = await flow.locator(".activity > .step-metric").evaluateAll((pills, selector) => pills.map(pill => {
    const card = pill.closest<HTMLElement>(".activity")!;
    const box = card.getBoundingClientRect();
    const metric = pill.getBoundingClientRect();
    const count = card.querySelector(".step-count")!.getBoundingClientRect();
    const copy = card.querySelector(".copy")!.getBoundingClientRect();
    const wire = card.closest(".flow")!.querySelector<SVGGeometryElement>(selector + '[data-from="node:' + card.dataset.step + '"]')!;
    const outlet = wire.getPointAtLength(0).matrixTransform(wire.getScreenCTM()!);
    return {
      label: pill.textContent,
      corner: metric.top < box.bottom && metric.bottom > box.bottom && metric.left < box.right && metric.right > box.right,
      aligned: Math.abs(metric.right - count.right) < 1,
      clear: metric.top >= copy.bottom && pill.scrollWidth <= pill.clientWidth,
      arrowClear: outlet.x < metric.left || outlet.y >= metric.bottom - 1,
    };
  }), wireSelector);
  expect(badges).toHaveLength(workflow.steps.length);
  for (const badge of badges) expect(badge).toMatchObject({ corner: true, aligned: true, clear: true, arrowClear: true });
  return badges;
}

const cases = ["workflows", "refinement"].flatMap(tab => [390, 1280].flatMap(width =>
  [true, false].map(measured => ({ tab, width, measured }))));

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

test.each([390, 1280])("each decision answer has its own arrow at %i px", async width => {
  const page = await browser.newPage({ viewport: { width, height: 844 }, colorScheme: width === 390 ? "light" : "dark" });
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  try {
    await serveDashboard(page, false, errors, releaseGraph);
    await page.goto("https://skill-sync.test/#workflows");
    const canvas = page.locator("#workflows .canvas");
    const flow = canvas.locator(".stage > .flow");
    await flow.waitFor();
    const shapes = await checkJunctions(flow, workflowDiagram(releaseGraph));
    expect(shapes.find(shape => shape.decision && shape.stem[0] === "node:step-3")?.wrapped).toBe(true);
    expect(await flow.locator(".decision .question").allTextContents()).toEqual(questions.map(({ name }) => name + "?"));
    expect(await flow.locator(".guard").allTextContents()).toEqual(questions.flatMap(({ answers }) => answers));
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
    if (width === 1280) {
      await canvas.evaluate(el => el.scrollIntoView({ block: "center" }));
      for (const [index, { answers }] of questions.entries()) {
        await centerInCanvas({ canvas, target: flow.locator('[data-key="decision:step-' + index + '"]') });
        await page.mouse.move(1, 1);
        const label = index === 3 ? "wrapped" : answers.length;
        await canvas.screenshot({ path: "dist/decision-" + label + ".png" });
      }
    }
    expect(errors).toEqual([]);
  } finally {
    await page.close();
  }
});

test.each(cases)("$tab at $width px with activity=$measured", async ({ tab, width, measured }) => {
  const phone = width === 390;
  const page = await browser.newPage({
    viewport: { width, height: 844 }, isMobile: phone, hasTouch: phone, colorScheme: phone ? "light" : "dark",
  });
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
      await root.locator(".editor:has(.canvas)").screenshot({ path: "dist/" + tab + "-" + view + ".png" });
      await canvas.evaluate(el => el.scrollIntoView({ block: "center" }));
    };
    if (measured) await waiting.waitFor();
    else await edge.waitFor();
    await canvas.evaluate(el => el.scrollIntoView({ block: "center" }));
    const initial = await viewport(canvas);
    expect(Math.abs(initial.entry)).toBeLessThan(1);
    expect(initial.overflow).toBe("clip");
    expect(initial.scroll).toEqual({ x: 0, y: 0 });
    await checkJunctions(flow);
    const paths = await flow.locator(wireSelector).evaluateAll(wires => wires.map(wire => wire.getAttribute("d") ?? ""));
    expect(paths.some(path => path.includes("A"))).toBeTrue();
    expect(paths.some(path => path.indexOf("M", 1) > 0)).toBeTrue();
    expect(await root.locator("#key .crossing-icon path").count()).toBeGreaterThan(0);
    expect(await root.locator("#key .merge-icon > svg > polygon").count()).toBeGreaterThan(0);
    expect(await root.locator("#key .route-icon > svg > polygon").count()).toBeGreaterThan(0);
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
    if (measured && !phone) await capture("in-progress");
    await centerInCanvas({ canvas, target: edge });
    await edge.hover();
    // Both halves of the edge plus the decision and merge stems, without neighbouring branches.
    const traced = () => flow.locator(wireSelector + ".traced").evaluateAll(lines => lines.map(line => line.getAttribute("data-from")).sort());
    const route = ["decision:step-0", "line:edge-1", "merge:step-1", "node:step-0"];
    expect(await traced()).toEqual(route);
    expect(await flow.locator(".traced .diamond").count()).toBe(1);
    await page.mouse.move(1, 1);
    expect(await flow.locator(".traced").count()).toBe(0);
    const wire = await flow.locator(wireSelector + '[data-to="line:edge-1"]').evaluate((line: SVGGeometryElement) => {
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
      await reset.click();
      await finished.click();
      await edge.locator(".wait").waitFor();
      expect(await finished.getAttribute("aria-pressed")).toBe("true");
      expect(await root.locator('[data-hours="24"]:visible, [data-stat="p90"]:visible, [data-metric="time"]:visible').count()).toBe(3);
      expect(await summary.innerText()).toContain("3 finished");
      expect(await summary.innerText()).toContain("p90: 5s");
      expect(await root.locator(".workflow-count, .stage button.running, .stage button.queued").count()).toBe(0);
      expect(await review.locator(".step-count").innerText()).toBe("2 · 66.7%");
      expect(await edge.innerText()).toContain("2 · 66.7%");
      expect(await flow.locator(".terminal .count").innerText()).toBe("3 · 100%");
      expect(await edge.locator(".wait").innerText()).toBe("p90: 2s");
      await checkJunctions(flow);
      for (const badge of await checkBadges(flow)) expect(badge.label).toBe("p90: 5s");
      if (!phone) {
        await canvas.evaluate(el => el.scrollIntoView({ block: "center" }));
        await capture("finished");
      }
      await root.locator('[data-hours="1"]').click();
      await edge.locator(".wait").filter({ hasText: "Not measured" }).waitFor();
      expect(await summary.innerText()).toContain("1 finished");
      expect(await review.locator(".step-count").innerText()).toBe("1 · 100%");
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
