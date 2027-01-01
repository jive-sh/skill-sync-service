import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { Effect, Option, Schema } from "effect";
import { chromium, type Browser, type Locator, type Page } from "playwright-core";
import { workflowDiagram } from "../../src/client/workflow-diagram";
import { dashboardPage } from "../../src/pages";
import type { WorkflowGraph } from "../../src/workflow-graphs";
import { activity, groupedActivity, modelGroups, modelReadings } from "./activity-fixture";
import { checkDashboard } from "./check-dashboard";

setDefaultTimeout(30_000);

const nullWorkflow = Schema.encodeSync(Schema.Struct({ workflow: Schema.OptionFromNullOr(Schema.String) }))({ workflow: Option.none() });
const nullValue = (): unknown => JSON.parse("null");

// Exercise the client assets produced by jive:cicd:build. Only the daemon and hub are simulated.
const graph: WorkflowGraph = {
  name: "Watch",
  description: "Watch incoming comments.",
  steps: ["Find", "Review", "Reply", "Verify", "Finish"].map((name) => ({
    name,
    description: name + " the comment.",
    ...nullWorkflow,
    kind: "code",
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
  ...workflow,
  modelGroups,
  inputs: [{ id: "input-0", name: "timer", schedule: "Every hour" }],
  edges: workflow.edges.map((edge) => (edge.from === "input-0" ? { ...edge, guard: "Hourly check" } : edge)),
  steps: workflow.steps.map((step) => {
    if (step.title === "Review") {
      return {
        ...step,
        kind: "decision",
        modelGroup: "screening",
        models: groupedActivity.workflow.steps[0].models,
        question: "Is a reply needed?",
      };
    }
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
  24: { ...windows[24], finishedThrough: day, wait: day ? { total: 8000, p50: 1000, p90: 2000, p99: 3000 } : nullValue() },
  168: { ...windows[168], finishedThrough: day },
});
const recentPath = [0, 1, 4, 5, 6, 7];
const pathsToday = [recentPath, [0, 1, 3, 4, 5, 6, 7], [0, 2, 7]];
const runtime = {
  ...activity.runtime,
  workflow: { ...activity.runtime.workflow, running },
  steps: Object.fromEntries(
    workflow.steps.map((step) => [
      step.id,
      {
        running: step.title === "Review" ? running : [],
        queued: step.title === "Review" ? queued : [],
        windows: visits(step.title === "Find" || step.title === "Finish" ? 3 : 2, 1),
      },
    ]),
  ),
  edges: Object.fromEntries(
    workflow.edges.map((edge, index) => [
      edge.id,
      {
        running: [],
        queued: index === 1 ? queued : [],
        windows: visits(pathsToday.filter((path) => path.includes(index)).length, recentPath.includes(index) ? 1 : 0),
      },
    ]),
  ),
  ends: { end: { running: [], queued: [], windows } },
};
const groupedRuntime = {
  ...runtime,
  modelGroups: modelReadings,
  workflow: { ...groupedActivity.runtime.workflow, running },
  steps: Object.fromEntries(
    Object.entries(runtime.steps).map(([id, step]) => [
      id,
      {
        ...step,
        windows: {
          ...step.windows,
          24: {
            ...step.windows[24],
            time: { ...windows[24].time, average: 2375 },
          },
        },
      },
    ]),
  ),
};
type Report = "graph" | "legacy" | "grouped";
const snapshot = {
  type: "snapshot",
  version: "test",
  publishedVersion: nullValue(),
  skills: [],
  accounts: [],
  machineIds: { local: "Desk" },
  machines: [{ key: "local", id: "Desk", online: true, folders: [], daemonVersion: "0.40.2", discordBot: nullValue(), slackBot: nullValue() }],
};
const target = { value: 10, setOn: { kind: "app" } };
const retention = { days: target, atLeastRuns: target, storedHere: { days: false, atLeastRuns: false } };
const steps = graph.steps.map((step) => ({ ...step, runs: step.kind, model: nullValue(), retention }));
const report = {
  type: "refinement",
  machineKey: "local",
  reportedAt: 0,
  refinement: {
    state: "running",
    data: {
      cpu: { limit: 2, use: nullValue() },
      runsNow: [],
      view: {
        at: 0,
        top: { name: graph.name, description: graph.description, steps },
        outermost: [],
        system: [],
        workflows: [],
        spending: nullValue(),
        appRetention: retention,
        queueHistory: [],
      },
    },
  },
};
const figures = {
  workflow: graph.name,
  hours: 24,
  at: 0,
  steps: [],
  total: { calls: 0 },
  blocked: [],
  graph: { workflow: graph.name, declared: true, steps, edges: graph.edges.map((edge) => ({ ...edge, runs: 3 })), undeclared: [] },
  needingAnAgent: { reasons: [] },
  yields: { now: { runs: 0 }, before: { runs: 0 } },
  runCosts: { median: nullValue() },
  funnel: { runs: 0, since: 0 },
};

let maybeBrowser: Option.Option<Browser> = Option.none();
beforeAll(async () => {
  // Chrome ships on the Ubuntu runner. No browser download or local server is needed.
  maybeBrowser = Option.some(await chromium.launch({ channel: "chrome", headless: true }));
});
afterAll(async () => {
  if (Option.isSome(maybeBrowser)) await maybeBrowser.value.close();
});

async function serveDashboard(page: Page, version: Report, errors: string[], catalog = graph) {
  const measured = version !== "graph";
  const data = version === "grouped" ? { workflow: groupedWorkflow, runtime: groupedRuntime } : { workflow, runtime };
  let reads = 0;
  await page.routeWebSocket("**/dashboard/live", (socket) => {
    socket.onMessage(() => {
      errors.push("Unexpected write to dashboard socket");
    });
    socket.send(JSON.stringify(snapshot));
    socket.send(JSON.stringify(report));
  });
  await page.route("**/*", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin === "https://skill-sync.test" && request.method() === "GET") {
      if (url.pathname === "/") return route.fulfill({ contentType: "text/html", body: await dashboardPage("test").text() });
      if (/^\/[\w-]+\.(css|js)$/.test(url.pathname)) return route.fulfill({ path: "public" + url.pathname });
      if (url.pathname === "/dashboard/refinement-figures") return route.fulfill({ json: figures });
      if (url.pathname === "/dashboard/workflows" && Option.contains(Option.fromNullOr(url.searchParams.get("machine")), "Desk")) {
        if (!url.searchParams.has("workflow")) {
          return route.fulfill({ json: { graphs: [catalog], ...(measured ? { workflowActivity: true } : {}) } });
        }
        if (!measured) return route.fulfill({ status: 404 });
        reads++;
        return route.fulfill({ json: { ...data, runtime: { ...data.runtime, asOf: runtime.asOf + reads * 60_000 } } });
      }
    }
    errors.push(request.url());
    return route.abort();
  });
}

test("one dashboard session opens all four tabs without sending a command", async () => {
  const page = await Option.getOrThrow(maybeBrowser).newPage();
  const errors: string[] = [];
  try {
    page.setDefaultTimeout(8_000);
    await serveDashboard(page, "grouped", errors);
    await page.goto("https://skill-sync.test/");
    await Effect.runPromise(checkDashboard(page));
    expect(errors).toEqual([]);
  } finally {
    await page.close();
  }
});

test("a broken lazy module fails the check without printing its exception", async () => {
  const page = await Option.getOrThrow(maybeBrowser).newPage();
  const errors: string[] = [];
  try {
    page.setDefaultTimeout(5_000);
    await serveDashboard(page, "grouped", errors);
    await page.route("**/workflows.js?*", (route) => route.fulfill({ contentType: "text/javascript", body: 'throw new Error("private details")' }));
    await page.goto("https://skill-sync.test/");
    expect(await Effect.runPromise(Effect.flip(checkDashboard(page)))).toBe("Dashboard failed to render Workflows.");
    expect(await page.locator("#workflows > .warn").isVisible()).toBeTrue();
    expect(errors).toEqual([]);
  } finally {
    await page.close();
  }
});

test("a script exception fails the check even when the account list renders", async () => {
  const page = await Option.getOrThrow(maybeBrowser).newPage();
  const errors: string[] = [];
  try {
    page.setDefaultTimeout(5_000);
    await serveDashboard(page, "grouped", errors);
    await page.goto("https://skill-sync.test/");
    await page.evaluate(() => {
      document.addEventListener("click", () => {
        throw new Error("private details");
      });
    });
    expect(await Effect.runPromise(Effect.flip(checkDashboard(page)))).toBe("Dashboard script failed on Accounts.");
    expect(await page.locator("#accounts > .empty").isVisible()).toBeTrue();
    expect(errors).toEqual([]);
  } finally {
    await page.close();
  }
});

// Keep every drag inside the canvas, including when the graph is entirely outside it.
async function drag({ canvas, dx, dy }: { readonly canvas: Locator; readonly dx: number; readonly dy: number }) {
  const { mouse } = canvas.page();
  const box = Option.getOrThrow(Option.fromNullOr(await canvas.boundingBox()));
  const gestures = Math.ceil(Math.max(Math.abs(dx) / (box.width * 0.8), Math.abs(dy) / (box.height * 0.8)));
  for (let index = 0; index < gestures; index++) {
    const part = (distance: number) => Math.round((distance * (index + 1)) / gestures) - Math.round((distance * index) / gestures);
    const moveX = part(dx);
    const moveY = part(dy);
    const x = Math.round(box.x + (box.width - moveX) / 2);
    const y = Math.round(box.y + (box.height - moveY) / 2);
    await mouse.move(x, y);
    await mouse.down();
    await mouse.move(x + moveX, y + moveY);
    await mouse.up();
  }
}

function viewport(canvas: Locator) {
  return canvas.evaluate((el) => {
    const frame = el.getBoundingClientRect();
    let stage = frame;
    let foundStage = false;
    for (const candidate of el.querySelectorAll(".stage")) {
      stage = candidate.getBoundingClientRect();
      foundStage = true;
      break;
    }
    if (!foundStage) throw new Error("Missing .stage");
    let dot = frame;
    let foundDot = false;
    for (const candidate of el.querySelectorAll(".stage .start")) {
      dot = candidate.getBoundingClientRect();
      foundDot = true;
      break;
    }
    if (!foundDot) throw new Error("Missing .stage .start");
    return {
      x: stage.left - frame.left,
      y: stage.top - frame.top,
      width: stage.width,
      height: stage.height,
      entry: dot.left + dot.width / 2 - frame.left - frame.width / 2,
      scroll: { x: el.scrollLeft, y: el.scrollTop },
      overflow: getComputedStyle(el).overflow,
    };
  });
}

async function centerInCanvas({ canvas, target }: { readonly canvas: Locator; readonly target: Locator }) {
  const canvasBox = await canvas.evaluate((el) => {
    const rect = el.getBoundingClientRect();
    return { left: rect.left, top: rect.top, width: rect.width, height: rect.height };
  });
  const box = await target.evaluate((el) => {
    const rect = el.getBoundingClientRect();
    return { left: rect.left, top: rect.top, width: rect.width, height: rect.height };
  });
  await drag({
    canvas,
    dx: canvasBox.left - box.left + (canvasBox.width - box.width) / 2,
    dy: canvasBox.top - box.top + (canvasBox.height - box.height) / 2,
  });
}

const wireSelector = ".wires > path[data-from][data-to]";

async function checkJunctions(flow: Locator, diagram = workflow) {
  const scale = await flow.locator("..").evaluate((stage) => {
    const matrix = new DOMMatrixReadOnly(getComputedStyle(stage).transform);
    return { sx: matrix.a, sy: matrix.d };
  });
  const geometry = await flow.evaluate(
    (el, arg) => {
      const attrOf = (element: Element, name: string): string => {
        for (const attr of element.attributes) {
          if (attr.name === name) return attr.value;
        }
        throw new Error("Missing attribute " + name);
      };
      const textOf = (node: Node): string => {
        let out = "";
        for (const child of node.childNodes) {
          if (child instanceof Text) out += child.data;
          else out += textOf(child);
        }
        return out;
      };
      const flowRect = el.getBoundingClientRect();
      const toScreen = (point: DOMPoint) => new DOMPoint(flowRect.left + point.x * arg.sx, flowRect.top + point.y * arg.sy);

      const lines = Array.from(el.querySelectorAll<SVGPathElement>(arg.selector), (line) => ({
        from: attrOf(line, "data-from"),
        to: attrOf(line, "data-to"),
        start: toScreen(line.getPointAtLength(0)),
        end: toScreen(line.getPointAtLength(line.getTotalLength())),
      }));
      const touches = (point: DOMPoint, end: DOMPoint) => Math.hypot(point.x - end.x, point.y - end.y) < 1;
      const merges: Array<{ branches: string[][]; stem: string[]; flat: boolean; centered: boolean; spaced: boolean }> = [];
      for (const svg of el.querySelectorAll<SVGSVGElement>(".merge > svg")) {
        const svgRect = svg.getBoundingClientRect();
        const vb = svg.viewBox.baseVal;
        const msx = svgRect.width / vb.width;
        const msy = svgRect.height / vb.height;
        for (const polygon of svg.querySelectorAll<SVGPolygonElement>("polygon")) {
          const points = Array.from(polygon.points, (point) => new DOMPoint(svgRect.left + (point.x - vb.x) * msx, svgRect.top + (point.y - vb.y) * msy));
          const top = Math.min(...points.map((point) => point.y));
          const bottom = Math.max(...points.map((point) => point.y));
          const peaks = points.filter((point) => point.y === top).sort((a, b) => a.x - b.x);
          const tips = points.filter((point) => point.y === bottom);
          const shoulderY = Math.max(...points.filter((p) => p.y < bottom).map((p) => p.y));
          const shoulders = points.filter((point) => point.y === shoulderY);
          const bounds = polygon.getBoundingClientRect();
          let tipX = 0;
          for (const tip of tips) {
            tipX = tip.x;
            break;
          }
          const minPeakX = Math.min(...peaks.map((peak) => peak.x));
          const maxPeakX = Math.max(...peaks.map((peak) => peak.x));
          merges.push({
            branches: peaks.map((peak) => lines.filter((line) => touches(peak, line.end)).map((line) => line.from)),
            stem: lines.filter((line) => tips.some((tip) => touches(tip, line.start))).map((line) => line.to),
            flat: shoulders.length === 4 && new Set(shoulders.map((point) => point.x)).size === 4,
            centered: tips.length === 1 && Math.abs(tipX - (minPeakX + maxPeakX) / 2) < 1,
            spaced: peaks.every((peak, i) => Math.abs(peak.x - bounds.left - (bounds.width * (i + 0.5)) / peaks.length) < 1),
          });
        }
      }
      const outcomes: Array<{ id: string; step: string; text: string; queue: string; connected: boolean }> = [];
      for (const activityEl of el.querySelectorAll(".activity[data-step]")) {
        const step = attrOf(activityEl, "data-step");
        for (const button of activityEl.querySelectorAll(":scope > .outcomes > .outcome[data-outcome]")) {
          const id = attrOf(button, "data-outcome");
          for (const tip of button.querySelectorAll(":scope > svg")) {
            const bounds = tip.getBoundingClientRect();
            let queueText = "";
            let queueRect = bounds;
            let foundLabel = false;
            for (const label of el.querySelectorAll('[data-edge="' + id + '"]')) {
              queueRect = label.getBoundingClientRect();
              for (const guard of label.querySelectorAll(".guard")) {
                queueText = textOf(guard);
                foundLabel = true;
                break;
              }
              break;
            }
            const wires = lines.filter((line) => line.from === "node:" + step && line.to === "line:" + id);
            let connected = false;
            if (foundLabel && wires.length === 1) {
              for (const wire of wires) {
                connected =
                  touches(new DOMPoint(bounds.left + bounds.width / 2, bounds.bottom), wire.start) &&
                  touches(new DOMPoint(queueRect.left + queueRect.width / 2, queueRect.top), wire.end);
                break;
              }
            }
            outcomes.push({ id, step, text: textOf(button), queue: queueText, connected });
            break;
          }
        }
      }
      return { merges, outcomes };
    },
    { selector: wireSelector, sx: scale.sx, sy: scale.sy },
  );
  expect(await flow.locator('.decision, [data-from^="decision:"], [data-to^="decision:"]').count()).toBe(0);
  const expected = [...Map.groupBy(diagram.edges, (edge) => edge.to)].filter(([, edges]) => edges.length > 1);
  expect(geometry.merges).toHaveLength(expected.length);
  for (const [id, edges] of expected) {
    const shape = Option.getOrThrow(Option.fromUndefinedOr(geometry.merges.find((item) => item.stem.includes("node:" + id))));
    expect(shape).toMatchObject({ flat: true, centered: true, spaced: true, stem: ["node:" + id] });
    expect(shape.branches.map((lines) => lines.length)).toEqual(edges.map(() => 1));
    expect(shape.branches.flat().sort()).toEqual(edges.map((edge) => "line:" + edge.id).sort());
    expect(await flow.locator(wireSelector + '[data-to="node:' + id + '"]').count()).toBe(1);
  }
  const exits = diagram.edges.filter((edge) => diagram.steps.some((step) => step.id === edge.from));
  expect(geometry.outcomes).toHaveLength(exits.length);
  const ends = Option.getOrElse(Option.fromUndefinedOr(diagram.ends), () => []);
  for (const edge of exits) {
    const text = Option.getOrElse(
      Option.fromUndefinedOr(edge.guard),
      () => Option.getOrThrow(Option.fromUndefinedOr([...diagram.steps, ...ends].find((node) => node.id === edge.to))).title,
    );
    expect(Option.fromUndefinedOr(geometry.outcomes.find((item) => item.id === edge.id))).toEqual(
      Option.some({
        id: edge.id,
        step: edge.from,
        text,
        queue: text,
        connected: true,
      }),
    );
  }
}

// Check the compiled SVG in diagram units and CSS pixels. The horizontal break
// must straddle the apex of a different path's semicircle at every zoom.
async function checkCrossings(flow: Locator, scale: number) {
  const transform = await flow.locator("..").evaluate((stage) => {
    const matrix = new DOMMatrixReadOnly(getComputedStyle(stage).transform);
    return { sx: matrix.a, sy: matrix.d };
  });
  const result = await flow.evaluate((el, { sx, sy }) => {
    const attrOf = (element: Element, name: string): string => {
      for (const attr of element.attributes) {
        if (attr.name === name) return attr.value;
      }
      throw new Error("Missing attribute " + name);
    };
    const paths = Array.from(el.querySelectorAll<SVGPathElement>(".wires > path"));
    const arcs: { path: number; x: number; y: number; height: number }[] = [];
    const gaps: { path: number; x: number; y: number; width: number }[] = [];
    for (const [path, line] of paths.entries()) {
      let hasPrevious = false;
      let prevX = 0;
      let prevY = 0;
      for (const segment of attrOf(line, "d").split(/(?=[MLA])/)) {
        const cmd = segment.slice(0, 1);
        if (cmd !== "M" && cmd !== "L" && cmd !== "A") continue;
        const numbers = segment.slice(1).trim().split(/\s+/).map(Number);
        let prevNum = 0;
        let lastNum = 0;
        let rx = 0;
        let ry = 0;
        let rotation = 0;
        let large = 0;
        let sweep = 0;
        let idx = 0;
        for (const n of numbers) {
          if (idx === 0) rx = n;
          else if (idx === 1) ry = n;
          else if (idx === 2) rotation = n;
          else if (idx === 3) large = n;
          else if (idx === 4) sweep = n;
          prevNum = lastNum;
          lastNum = n;
          idx++;
        }
        const pointX = prevNum;
        const pointY = lastNum;
        if (hasPrevious) {
          const dx = pointX - prevX;
          const dy = pointY - prevY;
          const length = Math.hypot(dx * sx, dy * sy);
          if (cmd === "A") {
            if (rx !== 5 || ry !== 5 || rotation !== 0 || large !== 0 || sweep !== Number(dy > 0) || dx !== 0 || Math.abs(dy) !== 10) {
              throw new Error("Expected a right-facing semicircle of radius 5");
            }
            arcs.push({ path, x: pointX + rx, y: pointY - dy / 2, height: length });
          } else if (cmd === "M") {
            if (dy !== 0 || Math.abs(dx) !== 6) throw new Error("Expected a horizontal gap of 6");
            gaps.push({ path, x: pointX - dx / 2, y: pointY, width: length });
          }
        }
        prevX = pointX;
        prevY = pointY;
        hasPrevious = true;
      }
    }
    const paired = (a: { path: number; x: number; y: number }, b: { path: number; x: number; y: number }) =>
      a.path !== b.path && Math.hypot(a.x - b.x, a.y - b.y) < 0.001;
    return {
      markers: Array.from(el.querySelectorAll("path")).filter((path) => path.hasAttribute("marker-end") || getComputedStyle(path).markerEnd !== "none").length,
      heights: arcs.map((arc) => arc.height),
      widths: gaps.map((gap) => gap.width),
      paired: arcs.every((arc) => gaps.some((gap) => paired(arc, gap))) && gaps.every((gap) => arcs.some((arc) => paired(arc, gap))),
    };
  }, transform);
  expect(result.markers).toBe(0);
  expect(result.heights.length).toBeGreaterThan(0);
  expect(result.paired).toBe(true);
  for (const height of result.heights) expect(height).toBeCloseTo(10 * scale, 4);
  for (const width of result.widths) expect(width).toBeCloseTo(6 * scale, 4);
}

async function checkBadges(flow: Locator) {
  const badges = await flow.locator(".activity").evaluateAll((cards) => {
    const textOf = (node: Node): string => {
      let out = "";
      for (const child of node.childNodes) {
        if (child instanceof Text) out += child.data;
        else out += textOf(child);
      }
      return out;
    };
    return cards.flatMap((card) => {
      const box = card.getBoundingClientRect();
      let nameTop = Number.POSITIVE_INFINITY;
      let foundName = false;
      for (const nameEl of card.querySelectorAll(".copy .name")) {
        nameTop = nameEl.getBoundingClientRect().top;
        foundName = true;
        break;
      }
      const result: Array<{ label: string; corner: boolean; stacked: boolean; clear: boolean }> = [];
      for (const item of card.querySelectorAll(":scope > .step-count.finished")) {
        const badge = item.getBoundingClientRect();
        let visitsBottom = Number.POSITIVE_INFINITY;
        for (const visits of item.querySelectorAll(":scope > .visits")) {
          visitsBottom = visits.getBoundingClientRect().bottom;
          break;
        }
        for (const metric of item.querySelectorAll<HTMLElement>(":scope > .step-metric")) {
          result.push({
            label: textOf(metric),
            corner: badge.top < box.top && badge.bottom > box.top && badge.left < box.right && badge.right > box.right,
            stacked: visitsBottom <= metric.getBoundingClientRect().top && metric.scrollWidth <= metric.clientWidth + 1,
            clear: foundName && badge.bottom <= nameTop + 1,
          });
          break;
        }
      }
      return result;
    });
  });
  expect(badges).toHaveLength(workflow.steps.length);
  for (const badge of badges) expect(badge).toMatchObject({ corner: true, stacked: true, clear: true });
  return badges;
}

const cases = ["workflows", "refinement"].flatMap((tab) =>
  [390, 1280].flatMap((width) =>
    (["light", "dark"] as const).flatMap((colorScheme) => (["graph", "legacy", "grouped"] as const).map((version) => ({ tab, width, version, colorScheme }))),
  ),
);

const questions = [
  { name: "Did all required tests pass", answers: ["Yes", "No"] },
  { name: "How risky is this release", answers: ["Low", "Medium", "High"] },
  { name: "Which team should review this change first", answers: ["Web", "API", "Mobile", "Data", "Infra", "QA"] },
  {
    name: "Can the release owner roll out this change in every region before the scheduled maintenance window begins",
    answers: ["Deploy", "Hold"],
  },
];
const firstQuestion = Option.getOrThrow(Option.fromUndefinedOr(questions[0]));
const releaseGraph: WorkflowGraph = {
  name: "Release review",
  description: "",
  steps: questions.map(({ name }) => ({ name, description: "", kind: "code", ...nullWorkflow })),
  edges: [
    { from: "run starts", to: firstQuestion.name, when: "always" },
    ...questions.flatMap(({ name, answers }, index) =>
      answers.map((when) => ({
        from: name,
        to: Option.match(Option.fromUndefinedOr(questions[index + 1]), { onNone: () => "run ends", onSome: (next) => next.name }),
        when,
      })),
    ),
  ],
};

test.each([390, 1280])(
  "each answer connects its task to a matching queue at %i px",
  async (width) => {
    const page = await Option.getOrThrow(maybeBrowser).newPage({ viewport: { width, height: 844 }, colorScheme: width === 390 ? "light" : "dark" });
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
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
      await canvas.evaluate((el) => el.scrollIntoView({ block: "center" }));
      for (const [index, { name, answers }] of questions.entries()) {
        const task = flow.locator('.activity[data-step="step-' + index + '"]');
        expect(await task.locator(".name").innerText()).toBe(name);
        const layout = await task.evaluate((card) => {
          const bounds = card.getBoundingClientRect();
          let outcomesTop = Number.POSITIVE_INFINITY;
          for (const outcomes of card.querySelectorAll(".outcomes")) {
            outcomesTop = outcomes.getBoundingClientRect().top;
            break;
          }
          const title = document.createRange();
          for (const nameEl of card.querySelectorAll(".name")) {
            title.selectNodeContents(nameEl);
            break;
          }
          const rows = Array.from(title.getClientRects());
          return {
            wrapped: rows.length > 1,
            fits:
              rows.length > 0 && rows.every((row) => row.left > bounds.left && row.right < bounds.right && row.top > bounds.top && row.bottom < outcomesTop),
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
  },
  30_000,
);

async function checkModels({
  root,
  canvas,
  flow,
  phone,
}: {
  readonly root: Locator;
  readonly canvas: Locator;
  readonly flow: Locator;
  readonly phone: boolean;
}) {
  const panels = root.locator(".canvas + .model-panels");
  const groups = panels.locator("#model-groups .model-group");
  expect(await panels.locator("h2").allTextContents()).toEqual(["Model groups", "Step assignments"]);
  expect(await groups.locator("h3").allTextContents()).toEqual(["Drafting", "Screening"]);
  const choices = groups.locator(".model-choice");
  expect(await choices.locator(".model-rank").allTextContents()).toEqual(["1", "2", "1"]);
  expect(await choices.locator(".model-name").allTextContents()).toEqual(["claude-opus-5-5", "claude-opus-5-5", "Jev"]);
  expect(await choices.locator(".model-connector").allTextContents()).toEqual(["Personal", "Studio", "Review team"]);
  expect(
    await choices.locator(".model-identity .glyph").evaluateAll((icons) =>
      icons.map((icon) => {
        for (const attr of icon.attributes) {
          if (attr.name === "data-symbol") return attr.value;
        }
        return "";
      }),
    ),
  ).toEqual(["anthropic", "anthropic", "typesafe"]);
  expect(await groups.locator('.model-choice[aria-current="true"] .model-connector').allTextContents()).toEqual(["Studio", "Review team"]);
  expect(await choices.locator(".model-allowance").allTextContents()).toEqual([
    "5h · 0% remaining",
    "5h · 62.5% remaining\n7d · Unavailable",
    "Subscription windows unsupported",
  ]);
  const assignedSteps = panels.locator("#step-assignments .step-assignment");
  expect(await assignedSteps.locator(".step-name").allTextContents()).toEqual(["Review", "Reply"]);
  expect(await assignedSteps.locator(".step-kind").allTextContents()).toEqual(["Decision", "Agentic"]);
  expect(await assignedSteps.locator(".assigned-group").allTextContents()).toEqual(["Screening", "Drafting"]);
  expect(await assignedSteps.locator(".model-name").allTextContents()).toEqual(["Jev", "claude-opus-5-5"]);
  expect(await assignedSteps.locator(".model-connector").allTextContents()).toEqual(["Review team", "Studio"]);
  expect(await panels.locator("button, input, select, textarea, a[href], [contenteditable=true]").count()).toBe(0);
  expect(await panels.evaluate((panel) => Array.from(panel.querySelectorAll<HTMLElement>("*")).every((el) => el.tabIndex < 0))).toBe(true);
  expect(
    await panels.locator("h2, h3, .model-choice, .step-assignment").evaluateAll((items) =>
      items.every((item) => {
        const box = item.getBoundingClientRect();
        const style = getComputedStyle(item);
        return (
          box.left >= 0 &&
          box.right <= innerWidth &&
          box.height > 0 &&
          item.scrollWidth <= item.clientWidth + 1 &&
          style.visibility === "visible" &&
          Number.parseFloat(style.fontSize) >= 12
        );
      }),
    ),
  ).toBe(true);

  const models = flow.locator('.activity[data-step="step-2"] > .badges > button.model');
  expect(await models.count()).toBe(2);
  expect(await models.locator('.glyph[data-symbol="anthropic"] > svg').count()).toBe(2);
  expect(Option.getOrElse(Option.fromNullOr(await models.first().getAttribute("aria-label")), () => "")).toContain(
    "claude-opus-5-5. Personal. Drafting · 1 of 2",
  );
  const active = models.nth(1);
  expect(Option.getOrElse(Option.fromNullOr(await active.getAttribute("aria-label")), () => "")).toContain("claude-opus-5-5. Studio. Drafting · 2 of 2");
  expect(Option.fromNullOr(await active.getAttribute("data-active"))).toEqual(Option.some("true"));
  expect(Option.isNone(Option.fromNullOr(await models.first().getAttribute("data-active")))).toBeTrue();
  expect(Option.getOrElse(Option.fromNullOr(await models.first().getAttribute("aria-label")), () => "")).toContain("5h · 0% remaining");
  await centerInCanvas({ canvas, target: active });
  if (phone) await active.tap();
  else await active.hover();
  const hint = root.getByRole("tooltip");
  await hint.waitFor();
  for (const text of ["claude-opus-5-5", "Studio", "Drafting · 2 of 2", "Active for new tasks", "5h · 62.5% remaining", "7d · Unavailable"]) {
    expect(Option.getOrElse(Option.fromNullOr(await hint.textContent()), () => "")).toContain(text);
  }
  if (phone) await active.tap();
  else await root.page().mouse.move(1, 1);
  await hint.waitFor({ state: "hidden" });
}

test.each(cases)(
  "$tab at $width px in $colorScheme with $version data",
  async ({ tab, width, colorScheme, version }) => {
    const measured = version !== "graph";
    const grouped = version === "grouped";
    const phone = width === 390;
    const page = await Option.getOrThrow(maybeBrowser).newPage({
      viewport: { width, height: 844 },
      isMobile: phone,
      hasTouch: phone,
      colorScheme,
    });

    page.setDefaultTimeout(8_000);
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    try {
      await serveDashboard(page, version, errors);
      await page.goto("https://skill-sync.test/#" + tab);
      const root = page.locator("#" + tab);
      if (tab === "refinement") await root.locator('[data-section="Steps"]').evaluate((el) => el.scrollIntoView());
      if (measured) await root.locator(".workflow-bar").getByText(/As of/).waitFor();
      else await root.getByText("Task counts and metrics unavailable", { exact: true }).waitFor();
      const canvas = root.locator(".canvas");
      const flow = canvas.locator(".stage > .flow");
      const edge = flow.locator('[data-edge="edge-1"]');
      const waiting = edge.locator("button.queued");
      const review = flow.locator('[data-step="step-1"]');
      const runningButton = review.locator("button.running");
      const current = root.locator('[data-mode="now"]');
      const finished = root.locator('[data-mode="arrivals"]');
      const summary = root.locator(".workflow-summary");
      const checkInProgress = async () => {
        await waiting.waitFor();
        expect(Option.fromNullOr(await current.getAttribute("aria-pressed"))).toEqual(Option.some("true"));
        expect(await root.locator("[data-hours]:visible, [data-stat]:visible, [data-metric]:visible, #units:visible").count()).toBe(0);
        expect(await summary.locator("button:enabled").allInnerTexts()).toEqual(["1 waiting", "1 running"]);
        expect(await summary.locator(".measurement, .usage, .missing").count()).toBe(0);
        expect(await flow.locator(".step-metric, .wait, .terminal .count").count()).toBe(0);
        expect(await waiting.innerText()).toBe("1 waiting");
        expect(Option.getOrElse(Option.fromNullOr(await waiting.getAttribute("aria-label")), () => "")).toContain("1 waiting");
        expect(await runningButton.innerText()).toBe("1 running");
        expect(await flow.locator("button.running.zero:enabled").count()).toBe(workflow.steps.length - 1);
      };
      const capture = async (view: "in-progress" | "finished") => {
        await centerInCanvas({ canvas, target: view === "in-progress" ? review : flow.locator('[data-step="step-4"]') });
        await page.mouse.move(1, 1);
        await root.locator(".editor:has(.canvas)").screenshot({ path: "dist/" + tab + "-" + colorScheme + "-" + view + ".png" });
        await canvas.evaluate((el) => el.scrollIntoView({ block: "center" }));
      };
      if (measured) await waiting.waitFor();
      else await edge.waitFor();
      await canvas.evaluate((el) => el.scrollIntoView({ block: "center" }));
      const initial = await viewport(canvas);
      expect(Math.abs(initial.entry)).toBeLessThan(1);
      expect(initial.overflow).toBe("clip");
      expect(initial.scroll).toEqual({ x: 0, y: 0 });
      expect(await root.locator(".editor:has(.canvas)").evaluate((el) => el.classList.contains("light"))).toBe(colorScheme === "light");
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
        await canvas.evaluate((el) => el.scrollIntoView({ block: "center" }));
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

      const frame = Option.getOrThrow(Option.fromNullOr(await canvas.boundingBox()));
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
      expect(Option.fromNullOr(await flow.locator(wireSelector + '.traced[data-to="merge:end"]').getAttribute("data-from"))).toEqual(
        Option.some("line:edge-8"),
      );
      expect(await flow.locator(".traced.merge").count()).toBe(1);
      if (grouped && !phone) await capture("in-progress");
      await centerInCanvas({ canvas, target: edge });
      await edge.hover();
      // Both halves of the edge and the merge stem, without neighbouring outcomes.
      const traced = () =>
        flow.locator(wireSelector + ".traced").evaluateAll((lines) =>
          lines
            .map((line) => {
              for (const attr of line.attributes) {
                if (attr.name === "data-from") return attr.value;
              }
              return "";
            })
            .sort(),
        );
      const route = ["line:edge-1", "merge:step-1", "node:step-0"];
      expect(await traced()).toEqual(route);
      expect(await flow.locator(".outcome.traced").allTextContents()).toEqual(["needs review"]);
      await centerInCanvas({ canvas, target: flow.locator('[data-outcome="edge-1"]') });
      await flow.locator('[data-outcome="edge-1"]').hover();
      expect(await traced()).toEqual(route);
      await centerInCanvas({ canvas, target: edge });
      await page.mouse.move(1, 1);
      expect(await flow.locator(".traced").count()).toBe(0);
      const wireScale = await flow.locator("..").evaluate((stage) => {
        const matrix = new DOMMatrixReadOnly(getComputedStyle(stage).transform);
        return { sx: matrix.a, sy: matrix.d };
      });
      const wire = await flow.evaluate((el, { sx, sy }) => {
        const flowRect = el.getBoundingClientRect();
        for (const line of el.querySelectorAll<SVGPathElement>('.wires > path[data-from="node:step-0"][data-to="line:edge-1"]')) {
          const point = line.getPointAtLength(line.getTotalLength() - 7);
          return { x: flowRect.left + point.x * sx, y: flowRect.top + point.y * sy };
        }
        throw new Error("Missing wire");
      }, wireScale);
      await page.mouse.move(wire.x, wire.y);
      expect(await traced()).toEqual(route);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);

      const reset = root.getByRole("button", { name: "Reset zoom" });
      const readViewportState = () =>
        page.evaluate(() => {
          const prop: string = "visualViewport";
          const vv: unknown = Reflect.get(window, prop);
          return { scroll: scrollY, scale: vv instanceof VisualViewport ? vv.scale : 1 };
        });
      const before = await readViewportState();
      const { x, y } = await canvas.evaluate((el) => {
        const rect = el.getBoundingClientRect();
        return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
      });
      await page.mouse.move(x, y);
      const maybeSession = phone ? Option.some(await page.context().newCDPSession(page)) : Option.none();
      const release = Date.now() / 1000;
      if (Option.isSome(maybeSession)) {
        const points = (gap: number) => [
          { id: 1, x: x - gap, y },
          { id: 2, x: x + gap, y },
        ];
        await maybeSession.value.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: points(40), timestamp: release - 1 });
        await maybeSession.value.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: points(60), timestamp: release - 0.8 });
        await maybeSession.value.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [], timestamp: release - 0.6 });
      } else {
        await page.mouse.wheel(0, -150);
      }
      await reset.filter({ hasText: phone ? "150%" : "135%" }).waitFor();
      const zoom = await reset.innerText();
      const zoomed = await viewport(canvas);
      await checkCrossings(flow, zoomed.width / initial.width);
      expect(Math.round((zoomed.width / initial.width) * 100) + "%").toBe(zoom);
      const input = await page.evaluateHandle(() => {
        const events: string[] = [];
        for (const type of ["touchstart", "touchend", "pointerdown", "pointermove", "pointerup", "pointercancel", "focus", "click"]) {
          document.addEventListener(
            type,
            (event) => {
              const path: ReadonlyArray<unknown> = event.composedPath();
              for (const eventTarget of path) {
                if (eventTarget instanceof Element) {
                  events.push(type + " " + eventTarget.tagName + "." + eventTarget.className + (event instanceof PointerEvent ? " " + event.pointerId : ""));
                }
                break;
              }
            },
            true,
          );
        }
        return events;
      });
      if (Option.isSome(maybeSession)) {
        // Stop the finger before lifting it so the next tap opens the list instead of stopping a fling.
        await maybeSession.value.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }], timestamp: release - 0.4 });
        await maybeSession.value.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: x + 22, y: y - 60 }], timestamp: release - 0.2 });
        await maybeSession.value.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [], timestamp: release });
      } else await drag({ canvas, dx: 22, dy: -60 });
      const moved = await viewport(canvas);
      expect(Math.abs(moved.x - zoomed.x - 22)).toBeLessThan(1);
      expect(Math.abs(moved.y - zoomed.y + 60)).toBeLessThan(1);
      expect(moved.scroll).toEqual(initial.scroll);
      expect(await root.locator("dialog[open], .canvas.dragging").count()).toBe(0);
      expect(await readViewportState()).toEqual(before);

      if (measured) {
        const canvasRect = await canvas.evaluate((el) => {
          const rect = el.getBoundingClientRect();
          return { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom };
        });
        const hitTarget = await waiting.evaluate((el, frameRect) => {
          const box = el.getBoundingClientRect();
          const rootNode = el.getRootNode();
          let hit = false;
          if (rootNode instanceof ShadowRoot) {
            for (const top of rootNode.elementsFromPoint(box.x + box.width / 2, box.y + box.height / 2)) {
              hit = top === el;
              break;
            }
          }
          return {
            inside: box.left >= frameRect.left && box.right <= frameRect.right && box.top >= frameRect.top && box.bottom <= frameRect.bottom,
            hit,
            box: { x: box.x, y: box.y, width: box.width, height: box.height },
            frame: frameRect,
          };
        }, canvasRect);
        expect(hitTarget).toMatchObject({ inside: true, hit: true });
        if (phone) await waiting.tap();
        else await waiting.click();
        const dialog = root.locator("dialog[open]");
        expect({ events: await input.jsonValue(), target: hitTarget, errors, opened: await dialog.count() }).toMatchObject({ opened: 1 });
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
        expect(Option.fromNullOr(await finished.getAttribute("aria-pressed"))).toEqual(Option.some("true"));
        expect(await root.locator('[data-hours="24"]:visible, [data-stat="p90"]:visible, [data-metric="time"]:visible').count()).toBe(3);
        expect(await summary.innerText()).toContain("3 finished");
        expect(await summary.innerText()).toContain("p90: 5s");
        expect(await root.locator(".workflow-count, .stage button.running, .stage button.queued").count()).toBe(0);
        const visitCount = review.locator(".step-count.finished > .visits");
        expect(await visitCount.innerText()).toBe("2 ran · 66.7%");
        expect(await edge.innerText()).toContain("2 · 66.7%");
        expect(await flow.locator(".terminal .count").innerText()).toBe("3 · 100%");
        expect(await edge.locator(".wait").innerText()).toBe("p90: 2s");
        await checkJunctions(flow);
        for (const badge of await checkBadges(flow)) expect(badge.label).toBe("p90: 5s");
        if (grouped && !phone) {
          await canvas.evaluate((el) => el.scrollIntoView({ block: "center" }));
          await capture("finished");
        }
        expect(await root.locator("[data-stat]").allTextContents()).toEqual(["Average", "p50", "p90", "p99"]);
        await root.locator('[data-stat="average"]').click();
        const average = grouped ? "Average: 2.4s" : "Average: Unavailable";
        await review.locator(".step-count.finished > .step-metric").filter({ hasText: average }).waitFor();
        expect(await summary.innerText()).toContain(average);
        expect(await visitCount.innerText()).toBe("2 ran · 66.7%");
        if (grouped) expect(await root.locator("#step-assignments .model-connector").allTextContents()).toEqual(["Review team", "Studio"]);
        await root.locator('[data-stat="p90"]').click();
        await root.locator('[data-hours="1"]').click();
        await edge.locator(".wait").filter({ hasText: "Not measured" }).waitFor();
        expect(await summary.innerText()).toContain("1 finished");
        expect(await visitCount.innerText()).toBe("1 ran · 100%");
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
        await canvas.evaluate((el) => el.scrollIntoView({ block: "center" }));
        await centerInCanvas({ canvas, target: runningButton });
        if (phone) await runningButton.tap();
        else await runningButton.click();
        expect(await dialog.locator("h2").innerText()).toBe("1 running now");
        expect(await dialog.innerText()).toContain("Task 43");
        await dialog.getByRole("button", { name: "Close task list" }).click();
      } else {
        expect(await root.locator(".workflow-bar").count()).toBe(0);
      }
      await reset.click();
      expect(await reset.innerText()).toBe("100%");
      expect(Math.abs((await viewport(canvas)).entry)).toBeLessThan(1);
      await canvas.evaluate((el) => el.scrollIntoView({ block: "center" }));
      const outside = await page.evaluate(() => scrollY);
      await page.mouse.move(2, 50);
      await page.mouse.wheel(0, -100);
      await page.waitForFunction((start) => scrollY < start, outside);
      expect(await reset.innerText()).toBe("100%");
      expect(errors).toEqual([]);
    } finally {
      await page.close();
    }
  },
  30_000,
);

// A background tab asked for each computer's figures every 15 s all day, about 16,300 requests a day from one laptop
// against the Worker's free allowance of 100,000 (jive-sh/skill-sync-service#3). The page's clock is Playwright's, so
// intervals pass at once; hidden and shown are the Page Visibility API's state and event, set as a browser sets them.
// The clock is paused before the page loads, so the page's time moves only when the test runs it on: left running, it
// also moved with the runner's own time between steps, and a slow runner reached the next read early
// (jive-sh/skill-sync-service#14).
test("Skill refinement asks for figures every 15 s while visible, never while hidden, and at once when shown again", async () => {
  const INTERVAL = 15_000;
  const page = await Option.getOrThrow(maybeBrowser).newPage({ viewport: { width: 1280, height: 844 } });
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const isFigures = (url: string) => new URL(url).pathname === "/dashboard/refinement-figures";
  let asked = 0;
  page.on("request", (request) => {
    if (isFigures(request.url())) asked++;
  });
  const answered = () => page.waitForResponse((response) => isFigures(response.url()));
  const requested = () => page.waitForRequest((request) => isFigures(request.url()), { timeout: 5_000 });
  // The next read is scheduled once the page has taken the answer, a few tasks after the response arrives.
  const taken = () => Bun.sleep(500);
  const setVisibility = (state: "hidden" | "visible") =>
    page.evaluate((next) => {
      Object.defineProperty(document, "visibilityState", { configurable: true, get: () => next });
      Object.defineProperty(document, "hidden", { configurable: true, get: () => next === "hidden" });
      document.dispatchEvent(new Event("visibilitychange"));
    }, state);
  try {
    await page.clock.install();
    // A minute on, later than this test can run to, so the clock is never already past it. Nothing on the way to the
    // first read waits on a timer, so the page loads with its clock paused.
    await page.clock.pauseAt(Date.now() + 60_000);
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
}, 30_000);
