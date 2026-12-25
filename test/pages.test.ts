import { afterAll, beforeAll, expect, mock, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { generateKeyPairSync } from "node:crypto";
import { approvePage, dashboardPage, mcpPage, registerPage, signInPage } from "../src/pages";

/**
 * People see a computer by its ID, never its Jive machine key. These tests run the dashboard's own script in a DOM, feed
 * it a snapshot and refinement reports with a named computer and one with no ID, and check that nothing rendered
 * (text, attributes, labels) holds a key.
 */

/** A Jive machine key as jive-daemon reports one: the raw P-256 point, base64url. */
const jiveKey = (): string => {
  const { publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  return (publicKey.export({ format: "der", type: "spki" }) as Buffer).subarray(-65).toString("base64url");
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
const staticPages = await Promise.all([
  signInPage(), registerPage(true), registerPage(false), mcpPage(),
  approvePage({ requestId: "r", machineId: "panda" }), approvePage({ requestId: "r", machineId: null }),
].map((response) => response.text()));

/** The one socket the page opens, standing in for the hub. */
class FakeSocket {
  static readonly OPEN = 1;
  static last: FakeSocket | undefined;
  readonly readyState = FakeSocket.OPEN;
  readonly sent: string[] = [];
  onopen: (() => void) | undefined;
  onmessage: ((event: { data: string }) => void) | undefined;
  onclose: (() => void) | undefined;
  constructor(readonly url: string) { FakeSocket.last = this; }
  send(data: string) { this.sent.push(data); }
}
const deliver = (message: unknown) => FakeSocket.last!.onmessage!({ data: JSON.stringify(message) });
const settle = () => new Promise((resolve) => setTimeout(resolve, 50));

const folder = (skills: unknown[]) => ({ path: "/Users/someone/.claude/skills", enabled: true, state: "idle", detail: null,
  lastActivityAt: null, lastActivity: null, skills });
const snapshot = {
  type: "snapshot", version: VERSION, publishedVersion: null,
  machineIds: { [NAMED]: "panda", [NO_ID]: null },
  skills: [{ name: "pr-watch", files: [
    { path: "pr-watch/SKILL.md", hash: "a".repeat(64), editedAt: 2, updatedByKey: NO_ID },
    { path: "pr-watch/notes.md", hash: "b".repeat(64), editedAt: 1, updatedByKey: NAMED },
  ] }],
  accounts: [],
  machines: [
    { key: NAMED, id: "panda", online: true, daemonVersion: "0.34.0", lastSeen: null, discordBot: null, slackBot: null,
      folders: [folder([{ name: "pr-watch", synced: true, local: true, files: [] }])] },
    { key: NO_ID, id: null, online: false, daemonVersion: null, lastSeen: 0, discordBot: null, slackBot: null, folders: [folder([])] },
  ],
};
const notRunning = (machineKey: string) =>
  ({ type: "refinement", machineKey, reportedAt: 0, refinement: { state: "notRunning", reason: "no agent is signed in" } });

beforeAll(() => {
  GlobalRegistrator.register({ url: "https://skill-sync.test/#computers" });
  Object.assign(globalThis, { WebSocket: FakeSocket });
  Object.assign(window, { WebSocket: FakeSocket });
  const [, afterBody] = dashboard.split("<body>");
  const [body, script] = afterBody!.split('<script type="module">');
  document.body.innerHTML = body!;
  new Function(script!.replace("</script></body></html>", ""))();
  FakeSocket.last!.onopen!();
});
afterAll(async () => {
  const { refinementRoot } = await import("../src/client/refinement.tsx");
  refinementRoot?.unmount();
  await new Promise<void>(resolve => setImmediate(resolve));
  await GlobalRegistrator.unregister();
});

test("the Skills & computers tab names each computer by its ID, or No ID, and never by its key", async () => {
  deliver(snapshot);
  await settle();
  const page = document.body.innerHTML;
  const machines = document.getElementById("machines")!.textContent!;
  expect(machines).toContain("panda");
  expect(machines).toContain("No ID");
  // Who last edited each synced file: the named computer by its ID, the other as No ID.
  expect(document.getElementById("skills")!.textContent).toContain("last edited on No ID");
  expectNoKey(page);
});

test("renaming a computer with no ID shows an empty field, not its key", async () => {
  const renames = [...document.querySelectorAll<HTMLButtonElement>("#machines button.rename")].filter((button) => button.textContent === "Rename");
  renames[1]!.click();
  await settle();
  const input = document.querySelector<HTMLInputElement>("#machines .head input")!;
  expect(input.value).toBe("");
  expect(input.getAttribute("aria-label")).toBe("New ID for No ID");
  expectNoKey(document.body.innerHTML);
});

test("Workflows uses the dashboard computer list and only refreshes the graph for changed declarations", () => {
  const source = (window as any).skillSyncWorkflows;
  expect(document.querySelectorAll("nav.tabs button")[3]?.textContent).toBe("Workflows");
  expect(document.getElementById("tab-workflows")?.hidden).toBeTrue();
  expect(document.querySelector('link[href^="/workflows.css"]')).toBeNull();
  deliver(snapshot);
  expect(source.current()).toEqual({ active: false, machines: [{ id: "panda", online: true }] });
  const changes: unknown[] = [];
  const changed = (event: Event) => changes.push((event as CustomEvent).detail);
  window.addEventListener("skill-sync-workflows", changed);
  deliver(snapshot);
  deliver({ type: "workflowCatalogChanged", machineKey: NAMED });
  deliver({ type: "workflowCatalogChanged", machineKey: NO_ID });
  expect(changes).toEqual(["panda"]);
  window.removeEventListener("skill-sync-workflows", changed);
  expectNoKey(document.body.innerHTML);
});

test("the Skill refinement tab heads each computer with its ID, or No ID, and never its key", async () => {
  document.getElementById("tab-refinement")!.hidden = false;
  deliver(notRunning(NAMED));
  deliver(notRunning(NO_ID));
  // The tab's two imports from the platform are only drawn for a running workflow; these reports are not running.
  // The platform's dashboard, drawn for a running workflow, stands in as its header, recording where it would fetch figures.
  const figuresUrls: string[] = [];
  mock.module("@jive-sh/workflow-platform/dashboard", () => ({
    WorkflowsDashboard: (props: { header: unknown; figuresUrl: (workflow: string) => string; renderSteps: unknown }) => {
      expect(typeof props.renderSteps).toBe("function");
      figuresUrls.push(props.figuresUrl("pr-watch"));
      return props.header;
    },
  }));
  mock.module("@jive-sh/workflow-platform/dashboard/dashboard.css", () => ({}));
  const reason = "no configured account is bound to a writer: claude .claude claude-opus-4 (model not offered by any step)";
  deliver({ type: "refinement", machineKey: NAMED, reportedAt: 0,
    refinement: { state: "running", data: { view: { workflows: [] }, figures: {}, draftingNotRunning: reason } } });
  await import("../src/client/refinement.tsx");
  await settle();
  const tab = document.getElementById("refinement")!;
  const headings = [...tab.querySelectorAll("strong")].map((heading) => heading.textContent);
  expect(headings.sort()).toEqual(["No ID", "panda"]);
  // A running workflow whose computer has no bound writer still draws its diagram, and says why nothing drafts there.
  expect(tab.textContent).toContain(`Local drafting is not running: ${reason}`);
  expect(tab.textContent!.match(/Local drafting is not running/g)).toHaveLength(1);
  expectNoKey(tab.innerHTML);
  // Its figures are asked for by the computer's ID, never its key.
  expect(new Set(figuresUrls)).toEqual(new Set(["/dashboard/refinement-figures?machine=panda&workflow=pr-watch"]));
  document.getElementById("tab-refinement")!.hidden = true;
  deliver(snapshot);
  await settle();
  expect(tab.childElementCount).toBe(0);
});

test("no other page holds a machine key", () => {
  for (const html of staticPages) expect(html).not.toMatch(ANY_KEY);
});
