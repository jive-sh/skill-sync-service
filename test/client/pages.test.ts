import { afterAll, beforeAll, expect, mock, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { Option, Predicate } from "effect";
import { generateKeyPairSync } from "node:crypto";
import { runInThisContext } from "node:vm";
import "react";
import "react-dom/client";
import { approvePage, dashboardPage, mcpPage, registerPage, signInPage } from "../../src/pages";

/**
 * People see a computer by its ID, never its Jive machine key. These tests run the dashboard's own script in a DOM, feed
 * it a snapshot and refinement reports with a named computer and one with no ID, and check that nothing rendered
 * (text, attributes, labels) holds a key.
 */

const nullValue = (): unknown => JSON.parse("null");

/** A Jive machine key as jive-daemon reports one: the raw P-256 point, base64url. */
const jiveKey = (): string => {
  const { publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const exported = publicKey.export({ format: "der", type: "spki" });
  if (!Buffer.isBuffer(exported)) throw new Error("Expected DER Buffer");
  return exported.subarray(-65).toString("base64url");
};
const NAMED = jiveKey();
const NO_ID = jiveKey();
const ANY_KEY = /B[A-Za-z0-9_-]{86}/;
const expectNoKey = (html: string) => {
  expect(html).not.toContain(NAMED);
  expect(html).not.toContain(NO_ID);
  expect(html).not.toMatch(ANY_KEY);
};

const VERSION = "1.0.0";
// Read before the DOM is installed, since happy-dom replaces the global Response.
const dashboard = await dashboardPage(VERSION).text();
const staticPages = await Promise.all(
  [
    signInPage(),
    registerPage(true),
    registerPage(false),
    mcpPage(),
    approvePage({ requestId: "r", maybeMachineId: Option.some("panda") }),
    approvePage({ requestId: "r", maybeMachineId: Option.none() }),
  ].map((response) => response.text()),
);

/** The one socket the page opens, standing in for the hub. */
class FakeSocket {
  static readonly OPEN = 1;
  static maybeLast: Option.Option<FakeSocket> = Option.none();
  readonly readyState = FakeSocket.OPEN;
  readonly sent: string[] = [];
  onopen: () => void = () => {};
  onmessage: (event: { readonly data: string }) => void = () => {};
  onclose: () => void = () => {};
  constructor(readonly url: string) {
    FakeSocket.maybeLast = Option.some(this);
  }
  send(data: string) {
    this.sent.push(data);
  }
}
const deliver = (message: unknown) => Option.getOrThrow(FakeSocket.maybeLast).onmessage({ data: JSON.stringify(message) });
const settle = () => new Promise((resolve) => setTimeout(resolve, 50));

const elementById = (id: string): HTMLElement => Option.getOrThrow(Option.fromNullOr(document.getElementById(id)));
const textOf = (node: Node): string => Option.getOrElse(Option.fromNullOr(node.textContent), () => "");

interface WorkflowsSource {
  readonly current: () => unknown;
}
const isWorkflowsSource = (value: unknown): value is WorkflowsSource =>
  Predicate.isObject(value) && "current" in value && typeof value["current"] === "function";

const folder = (skills: unknown[]) => ({
  path: "/Users/someone/.claude/skills",
  enabled: true,
  state: "idle",
  detail: nullValue(),
  lastActivityAt: nullValue(),
  lastActivity: nullValue(),
  skills,
});
const snapshot = {
  type: "snapshot",
  version: VERSION,
  publishedVersion: nullValue(),
  machineIds: { [NAMED]: "panda", [NO_ID]: nullValue() },
  skills: [
    {
      name: "pr-watch",
      files: [
        { path: "pr-watch/SKILL.md", hash: "a".repeat(64), editedAt: 2, updatedByKey: NO_ID },
        { path: "pr-watch/notes.md", hash: "b".repeat(64), editedAt: 1, updatedByKey: NAMED },
      ],
    },
  ],
  accounts: [],
  machines: [
    {
      key: NAMED,
      id: "panda",
      online: true,
      daemonVersion: "0.34.0",
      lastSeen: nullValue(),
      discordBot: nullValue(),
      slackBot: nullValue(),
      folders: [folder([{ name: "pr-watch", synced: true, local: true, files: [] }])],
    },
    {
      key: NO_ID,
      id: nullValue(),
      online: false,
      daemonVersion: nullValue(),
      lastSeen: 0,
      discordBot: nullValue(),
      slackBot: nullValue(),
      folders: [folder([])],
    },
  ],
};
const notRunning = (machineKey: string) => ({
  type: "refinement",
  machineKey,
  reportedAt: 0,
  refinement: { state: "notRunning", reason: "no agent is signed in" },
});

beforeAll(() => {
  GlobalRegistrator.register({ url: "https://skill-sync.test/#computers" });
  Object.assign(globalThis, { WebSocket: FakeSocket });
  Object.assign(window, { WebSocket: FakeSocket });
  const bodyParts = dashboard.split("<body>");
  const afterBody = Option.getOrThrow(Option.fromUndefinedOr(bodyParts[1]));
  const scriptParts = afterBody.split('<script type="module">');
  const body = Option.getOrThrow(Option.fromUndefinedOr(scriptParts[0]));
  const script = Option.getOrThrow(Option.fromUndefinedOr(scriptParts[1]));
  document.body.innerHTML = body;
  runInThisContext(script.replace("</script></body></html>", ""));
  Option.getOrThrow(FakeSocket.maybeLast).onopen();
});
let maybeMountedRefinement: Option.Option<{ readonly unmount: () => void }> = Option.none();

afterAll(async () => {
  Option.map(maybeMountedRefinement, (root) => root.unmount());
  const { maybeRefinementRoot } = await import("../../src/client/refinement.tsx");
  Option.map(maybeRefinementRoot, (root) => root.unmount());
  await new Promise<void>((resolve) => setImmediate(resolve));
  await GlobalRegistrator.unregister();
});

test("folder rows distinguish automatic retries, unknown causes, required action and older daemons", () => {
  const outage =
    "Not syncing since 2027-01-01 00:43:00 UTC: this computer cannot reach GitHub. Nothing is lost: edits stay on this computer. They sync by themselves once it can reach GitHub again.";
  const unexpected = "Not syncing since 2027-01-01 00:43:00 UTC. The cause is unknown. This computer will try again automatically.";
  const signIn = "Not syncing. Sign in to Jive on this computer.";
  const state = { ...folder([]), state: "attention" };
  const automatic = { ...state, recovery: "automatic", detail: outage };
  const states = () =>
    [...document.querySelectorAll("#machines .folder .state")].map((node) => ({
      text: textOf(node),
      warning: node.classList.contains("warn"),
      ok: node.classList.contains("ok"),
    }));
  deliver({
    ...snapshot,
    machines: snapshot.machines.map((machine) => ({
      ...machine,
      folders: machine.online
        ? [
            automatic,
            { ...state, path: "/b", recovery: "manual", detail: signIn },
            { ...state, path: "/c", detail: outage },
            { ...state, path: "/d", recovery: "unknown", detail: unexpected },
            { ...automatic, path: "/e", enabled: false },
            { ...automatic, path: "/f", detail: nullValue() },
          ]
        : [automatic],
    })),
  });
  expect(states()).toEqual([
    { text: outage, warning: false, ok: false },
    { text: "needs attention: " + signIn, warning: true, ok: false },
    { text: "needs attention: " + outage, warning: true, ok: false },
    { text: unexpected, warning: false, ok: false },
    { text: "not syncing", warning: false, ok: false },
    { text: "Not syncing. Retrying automatically.", warning: false, ok: false },
    { text: "daemon offline", warning: false, ok: false },
  ]);
  deliver(snapshot);
  expect(states()).toEqual([
    { text: "in sync", warning: false, ok: true },
    { text: "daemon offline", warning: false, ok: false },
  ]);
});

test("the Skills & computers tab names each computer by its ID, or No ID, and never by its key", async () => {
  deliver(snapshot);
  await settle();
  const page = document.body.innerHTML;
  const machines = textOf(elementById("machines"));
  expect(machines).toContain("panda");
  expect(machines).toContain("No ID");
  // Who last edited each synced file: the named computer by its ID, the other as No ID.
  expect(textOf(elementById("skills"))).toContain("last edited on No ID");
  expectNoKey(page);
});

test("renaming a computer with no ID shows an empty field, not its key", async () => {
  const renames = [...document.querySelectorAll<HTMLButtonElement>("#machines button.rename")].filter((button) => textOf(button) === "Rename");
  Option.getOrThrow(Option.fromUndefinedOr(renames[1])).click();
  await settle();
  const maybeInput = Option.fromNullOr(document.querySelector("#machines .head input"));
  if (Option.isNone(maybeInput) || !(maybeInput.value instanceof HTMLInputElement)) throw new Error("Expected rename input");
  expect(maybeInput.value.value).toBe("");
  expect(Option.fromNullOr(maybeInput.value.getAttribute("aria-label"))).toEqual(Option.some("New ID for No ID"));
  expectNoKey(document.body.innerHTML);
});

test("Workflows uses the dashboard computer list and only refreshes the graph for changed declarations", () => {
  const rawSource: unknown = Reflect.get(window, "skillSyncWorkflows");
  if (!isWorkflowsSource(rawSource)) throw new Error("Expected window.skillSyncWorkflows");
  const maybeWorkflowsTab = Option.fromUndefinedOr(document.querySelectorAll("nav.tabs button")[3]);
  expect(Option.map(maybeWorkflowsTab, textOf)).toEqual(Option.some("Workflows"));
  expect(elementById("tab-workflows").hidden).toBeTrue();
  expect(Option.isNone(Option.fromNullOr(document.querySelector('link[href^="/workflows.css"]')))).toBeTrue();
  deliver(snapshot);
  expect(rawSource.current()).toEqual({ active: false, machines: [{ id: "panda", online: true }] });
  const changes: unknown[] = [];
  const changed = (event: Event) => {
    if (event instanceof CustomEvent) {
      const detail: unknown = event.detail;
      changes.push(detail);
    }
  };
  window.addEventListener("skill-sync-workflows", changed);
  deliver(snapshot);
  deliver({ type: "workflowCatalogChanged", machineKey: NAMED });
  deliver({ type: "workflowCatalogChanged", machineKey: NO_ID });
  expect(changes).toEqual(["panda"]);
  window.removeEventListener("skill-sync-workflows", changed);
  expectNoKey(document.body.innerHTML);
});

test("the Skill refinement tab heads each computer with its ID, or No ID, and never its key", async () => {
  elementById("tab-refinement").hidden = false;
  deliver(notRunning(NAMED));
  deliver(notRunning(NO_ID));
  // The tab's two imports from the platform are only drawn for a running workflow; these reports are not running.
  // The platform's dashboard, drawn for a running workflow, stands in as its header, recording where it would fetch figures.
  const figuresUrls: string[] = [];
  mock.module("@jive-sh/workflow-platform/dashboard", () => ({
    WorkflowsDashboard: (props: { readonly header: unknown; readonly figuresUrl: (workflow: string) => string; readonly renderSteps: unknown }) => {
      expect(typeof props.renderSteps).toBe("function");
      figuresUrls.push(props.figuresUrl("pr-watch"));
      return props.header;
    },
  }));
  mock.module("@jive-sh/workflow-platform/dashboard/dashboard.css", () => ({}));
  const reason = "no configured account is bound to a writer: claude .claude claude-opus-4 (model not offered by any step)";
  deliver({
    type: "refinement",
    machineKey: NAMED,
    reportedAt: 0,
    refinement: {
      state: "running",
      data: {
        cpu: { limit: 1, use: nullValue() },
        runsNow: [],
        view: { workflows: [] },
        figures: {},
        draftingNotRunning: reason,
      },
    },
  });
  const refinementModule = await import("../../src/client/refinement.tsx");
  if (Option.isNone(refinementModule.maybeRefinementRoot)) {
    maybeMountedRefinement = refinementModule.mountRefinement();
  }
  await settle();
  const tab = elementById("refinement");
  const headings = [...tab.querySelectorAll("strong")].map(textOf);
  expect(headings.sort()).toEqual(["No ID", "panda"]);
  // A running workflow whose computer has no bound writer still draws its diagram, and says why nothing drafts there.
  const tabText = textOf(tab);
  expect(tabText).toContain(`Local drafting is not running: ${reason}`);
  expect(Option.getOrElse(Option.fromNullOr(tabText.match(/Local drafting is not running/g)), () => [])).toHaveLength(1);
  expectNoKey(tab.innerHTML);
  // Its figures are asked for by the computer's ID, never its key.
  expect(new Set(figuresUrls)).toEqual(new Set(["/dashboard/refinement-figures?machine=panda&workflow=pr-watch"]));
  elementById("tab-refinement").hidden = true;
  deliver(snapshot);
  await settle();
  expect(tab.childElementCount).toBe(0);
});

test("no other page holds a machine key", () => {
  for (const html of staticPages) expect(html).not.toMatch(ANY_KEY);
});
