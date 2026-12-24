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
const { windows } = activity.runtime.workflow;
const line = {
  ...activity.runtime.workflow,
  windows: { ...windows, 24: { ...windows[24], wait: { total: 8000, p50: 1000, p90: 2000, p99: 3000 } } },
};
const runtime = {
  ...activity.runtime,
  steps: Object.fromEntries(workflow.steps.map(step => [step.id, activity.runtime.workflow])),
  edges: Object.fromEntries(workflow.edges.map(edge => [edge.id, line])),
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

async function checkMerges(flow: Locator) {
  // Match each rendered polygon to its wire endpoints in screen coordinates. ELK can reorder the paths.
  const merges = await flow.evaluate((el, selector) => {
    const lines = Array.from(el.querySelectorAll<SVGGeometryElement>(selector + "[marker-end]"), line => ({
      from: line.dataset.from, to: line.dataset.to,
      start: line.getPointAtLength(0).matrixTransform(line.getScreenCTM()!),
      end: line.getPointAtLength(line.getTotalLength()).matrixTransform(line.getScreenCTM()!),
    }));
    return Array.from(el.querySelectorAll<SVGPolygonElement>(".merge > svg > polygon"), polygon => {
      const points = Array.from(polygon.points, point => point.matrixTransform(polygon.getScreenCTM()!));
      const top = Math.min(...points.map(point => point.y));
      const bottom = Math.max(...points.map(point => point.y));
      const peaks = points.filter(point => point.y === top);
      const outlets = points.filter(point => point.y === bottom);
      const shoulderHeight = Math.max(...points.filter(point => point.y !== bottom).map(point => point.y));
      const shoulders = points.filter(point => point.y === shoulderHeight);
      const touches = (point: DOMPoint, end: DOMPoint) => Math.hypot(point.x - end.x, point.y - end.y) < 1;
      const incoming = peaks.map(peak => lines.filter(line => touches(peak, line.end)).map(line => line.from));
      const outgoing = lines.filter(line => outlets.some(tip => touches(tip, line.start)));
      return {
        incoming, outlets: outlets.length, outgoing: outgoing.map(line => line.to),
        flat: shoulders.length === 4 && new Set(shoulders.map(point => point.x)).size === 4,
        centered: outlets[0]!.x === (peaks[0]!.x + peaks.at(-1)!.x) / 2,
      };
    });
  }, wireSelector);
  const destinations = Map.groupBy(workflow.edges, edge => edge.to);
  const joins = [...destinations].filter(([, edges]) => edges.length > 1);
  expect(merges).toHaveLength(joins.length);
  for (const [id, edges] of joins) {
    const merge = merges.find(item => item.outgoing.includes("node:" + id))!;
    expect(merge).toMatchObject({ flat: true, centered: true, outlets: 1, outgoing: ["node:" + id] });
    expect(merge.incoming.map(arrivals => arrivals.length)).toEqual(edges.map(() => 1));
    expect(merge.incoming.flat().sort()).toEqual(edges.map(edge => "line:" + edge.id).sort());
    expect(await flow.locator(wireSelector + '[data-to="node:' + id + '"]').count()).toBe(1);
  }
}

async function checkBadges(flow: Locator) {
  const badges = await flow.locator(".activity > .step-metric").evaluateAll((pills, selector) => pills.map(pill => {
    const card = pill.closest<HTMLElement>(".activity")!;
    const box = card.getBoundingClientRect();
    const metric = pill.getBoundingClientRect();
    const running = card.querySelector(".running")!.getBoundingClientRect();
    const copy = card.querySelector(".copy")!.getBoundingClientRect();
    const wire = card.closest(".flow")!.querySelector<SVGGeometryElement>(selector + '[data-from="node:' + card.dataset.step + '"]')!;
    const outlet = wire.getPointAtLength(0).matrixTransform(wire.getScreenCTM()!);
    return {
      label: pill.textContent,
      corner: metric.top < box.bottom && metric.bottom > box.bottom && metric.left < box.right && metric.right > box.right,
      aligned: Math.abs(metric.right - running.right) < 1,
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
    if (measured) await waiting.waitFor();
    else await edge.waitFor();
    await canvas.evaluate(el => el.scrollIntoView({ block: "center" }));
    const initial = await viewport(canvas);
    expect(Math.abs(initial.entry)).toBeLessThan(1);
    expect(initial.overflow).toBe("clip");
    expect(initial.scroll).toEqual({ x: 0, y: 0 });
    await checkMerges(flow);
    const paths = await flow.locator(wireSelector).evaluateAll(wires => wires.map(wire => wire.getAttribute("d") ?? ""));
    expect(paths.some(path => path.includes("A"))).toBeTrue();
    expect(paths.some(path => path.indexOf("M", 1) > 0)).toBeTrue();
    expect(await root.locator("#key .crossing-icon path").count()).toBeGreaterThan(0);
    expect(await root.locator("#key .merge-icon > svg > polygon").count()).toBeGreaterThan(0);
    if (measured) {
      expect(await waiting.innerText()).toBe("1 waiting");
      expect(await waiting.getAttribute("aria-label")).toContain("1 waiting");
      expect(await edge.locator(".wait").innerText()).toBe("p90: 2s");
      expect(await root.locator('[data-mode="now"]').innerText()).toBe("Waiting now");
      for (const badge of await checkBadges(flow)) expect(badge.label).toBe("p90: 5s");
    } else {
      expect(await flow.locator(".step-metric, .queued, .wait").count()).toBe(0);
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
    if (measured && !phone) {
      await centerInCanvas({ canvas, target: flow.locator('[data-step="step-4"]') });
      await page.mouse.move(1, 1);
      await canvas.screenshot({ path: "dist/" + tab + "-merges.png" });
    }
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
      await root.locator('[data-metric="usage"]').click();
      await flow.locator(".step-metric.usage").first().waitFor();
      for (const badge of await checkBadges(flow)) {
        expect(badge.label).toContain("p90: $0.19");
        expect(badge.label).toContain("Max · 5 h");
      }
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
