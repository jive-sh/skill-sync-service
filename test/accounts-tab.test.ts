import { afterAll, beforeAll, expect, test } from "bun:test";
import { chromium, type Browser, type Page } from "playwright-core";
import { dashboardPage } from "../src/pages";

/**
 * The Accounts tab in Chrome, at a phone's width and a laptop's, in both themes. The hub is simulated by one snapshot
 * with every kind of row the tab draws: two accounts each on its computers, a Claude folder nobody is signed in to, a
 * Bedrock folder, a folder reported by a daemon older than 0.45.4 (which says "signed out"), and an Antigravity account.
 * A folder that does not exist is never reported by the daemon (skill-sync's agents test pins that), so fox, which has
 * no ~/.claude-work, has no row for it.
 */

const now = Date.now();
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const [AGENTICLOUD, PANDA, FOX, ROSE] = ["key-agenticloud", "key-panda", "key-fox", "key-rose"];

const limit = (name: string, minutes: number, usedPercent: number, resetsIn: number) => ({ name, minutes, usedPercent, resetsAt: now + resetsIn });
const reading = (windows: ReadonlyArray<ReturnType<typeof limit>>) => ({ state: "reading", asOf: now - 60_000, source: "account", windows });
const spend = (dollars: number, provider: "bedrock" | null) => ({
  state: "spend", asOf: now - HOUR, periodDays: 30, spent: { amountMinor: dollars * 100, currency: "USD", exponent: 2 }, sessions: 2, partial: false, provider,
});
type Account = { tool: string; home: string; email: string | null; limits: object; local: object; machines: ReadonlyArray<string> };
const view = (account: Account) => {
  const identity = account.email === null ? null : { id: account.email, email: account.email, plan: null };
  return {
    tool: account.tool,
    key: account.email === null ? { kind: "unidentified", machineKey: account.machines[0], home: account.home } : { kind: "email", email: account.email },
    identity, limits: account.limits, localTotal: account.local,
    machines: account.machines.map((machineKey) => ({
      machineKey, reportedAt: machineKey === ROSE ? now - 2 * DAY : now - 30_000,
      usage: { tool: account.tool, home: account.home, identity, limits: account.limits, local: account.local },
    })),
  };
};

const accounts = [
  view({ tool: "antigravity", home: ".gemini", email: null, machines: [AGENTICLOUD],
    limits: reading([limit("5-hour", 300, 12, 3 * HOUR + 20 * 60_000), limit("weekly", 10080, 30, 5 * DAY + 2 * HOUR)]),
    local: { state: "unknown", reason: "Antigravity's use on this computer is not read" } }),
  view({ tool: "claude", home: ".claude", email: null, machines: [FOX],
    limits: { state: "none", reason: "Uses Amazon Bedrock, not a Claude account" }, local: spend(41, "bedrock") }),
  view({ tool: "claude", home: ".claude", email: null, machines: [AGENTICLOUD], limits: { state: "none", reason: "No one signed in" }, local: { state: "none" } }),
  view({ tool: "claude", home: ".claude", email: null, machines: [ROSE], limits: { state: "none", reason: "signed out" }, local: { state: "none" } }),
  view({ tool: "claude", home: ".claude-alex", email: "personal@example.com", machines: [AGENTICLOUD],
    limits: reading([limit("weekly", 10080, 25, 4 * DAY), limit("weekly Fable", 10080, 0, 4 * DAY)]), local: spend(12, null) }),
  view({ tool: "claude", home: ".claude-work", email: "work@example.com", machines: [PANDA, AGENTICLOUD],
    limits: reading([limit("5-hour", 300, 0, 2 * HOUR), limit("weekly", 10080, 69, 2 * DAY)]), local: spend(88, null) }),
  view({ tool: "codex", home: ".codex", email: "personal@example.com", machines: [AGENTICLOUD],
    limits: reading([limit("5-hour", 300, 3, 2 * HOUR), limit("weekly", 10080, 40, 3 * DAY)]),
    local: { state: "tokens", periodDays: 30, count: 1_200_000, sessions: 4 } }),
];
const machine = (key: string, id: string, online: boolean) =>
  ({ key, id, online, daemonVersion: "0.45.4", lastSeen: now, discordBot: null, slackBot: null, folders: [] });
const snapshot = {
  type: "snapshot", version: "test", publishedVersion: null, skills: [], accounts,
  machineIds: { [AGENTICLOUD]: "agenticloud", [PANDA]: "panda", [FOX]: "fox", [ROSE]: "rose" },
  machines: [machine(AGENTICLOUD, "agenticloud", true), machine(PANDA, "panda", true), machine(FOX, "fox", true), machine(ROSE, "rose", false)],
};

let browser: Browser;
beforeAll(async () => {
  // Chrome ships on the Ubuntu runner, as for the workflow gesture tests.
  browser = await chromium.launch({ channel: "chrome", headless: true });
});
afterAll(async () => { await browser?.close(); });

async function openAccounts(input: { readonly width: number; readonly colorScheme: "light" | "dark" }): Promise<{ page: Page; errors: string[] }> {
  const page = await browser.newPage({ viewport: { width: input.width, height: 900 }, colorScheme: input.colorScheme });
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.routeWebSocket("**/dashboard/live", (socket) => { socket.send(JSON.stringify(snapshot)); });
  await page.route("**/*", async (route) => {
    const url = new URL(route.request().url());
    if (url.origin === "https://skill-sync.test" && url.pathname === "/") {
      return route.fulfill({ contentType: "text/html", body: await dashboardPage("test").text() });
    }
    errors.push(route.request().url());
    return route.abort();
  });
  await page.goto("https://skill-sync.test/#accounts");
  await page.locator("#accounts tr.account").first().waitFor();
  return { page, errors };
}

/** Each row of the table as read on screen: its kind, its cells' text, and where its text starts and ends. */
const readRows = (page: Page) => page.$$eval("#accounts tbody tr", (rows) => rows.map((row) => {
  // Only the text's own boxes: a range over the whole row would measure its cells, which touch the next row's.
  const texts = document.createTreeWalker(row, NodeFilter.SHOW_TEXT);
  const boxes: DOMRect[] = [];
  for (let node = texts.nextNode(); node !== null; node = texts.nextNode()) {
    if (node.textContent!.trim() === "") continue;
    const range = document.createRange();
    range.selectNodeContents(node);
    boxes.push(range.getBoundingClientRect());
  }
  const box = { top: Math.min(...boxes.map((rect) => rect.top)), bottom: Math.max(...boxes.map((rect) => rect.bottom)) };
  const first = row.querySelector("td")!;
  return {
    kind: row.classList.contains("provider") ? "provider" : row.classList.contains("account") ? "account" : "computer",
    cells: [...row.querySelectorAll("td")].map((cell) => (cell as HTMLElement).innerText.trim()),
    textTop: box.top, textBottom: box.bottom,
    ruleAbove: parseFloat(getComputedStyle(first).borderTopWidth) >= 1 && getComputedStyle(first).borderTopStyle === "solid",
  };
}));

for (const width of [390, 1280]) {
  for (const colorScheme of ["light", "dark"] as const) {
    test(`at ${width} px in the ${colorScheme} theme, each computer reads as part of the account above it`, async () => {
      const { page, errors } = await openAccounts({ width, colorScheme });
      const rows = await readRows(page);
      let checked = 0;
      rows.forEach((row, index) => {
        if (row.kind !== "account") return;
        const own = rows.slice(index + 1).findIndex((next) => next.kind !== "computer");
        const computers = rows.slice(index + 1, own === -1 ? undefined : index + 1 + own);
        expect(computers.length).toBeGreaterThan(0);
        const next = own === -1 ? undefined : rows[index + 1 + own];
        if (next === undefined || next.kind !== "account") return;
        // The space above a computer, inside its group, against the space below the group, before the next account.
        const inside = computers[0]!.textTop - row.textBottom;
        const between = next.textTop - computers.at(-1)!.textBottom;
        expect(between).toBeGreaterThanOrEqual(2 * Math.max(inside, 0));
        expect(between - inside).toBeGreaterThanOrEqual(12);
        expect(next.ruleAbove).toBe(true);
        expect(computers.every((computer) => !computer.ruleAbove)).toBe(true);
        checked++;
      });
      expect(checked).toBe(3);
      // Two accounts on their computers: work@example.com on panda and agenticloud, each listed under it.
      const work = rows.findIndex((row) => row.cells[0] === "work@example.com");
      expect(rows.slice(work + 1, work + 3).map((row) => row.cells[0])).toEqual(["panda", "agenticloud"]);
      expect(errors).toEqual([]);
      await page.close();
    });

    test(`at ${width} px in the ${colorScheme} theme, every folder without an account says why, Antigravity shows its limits, and labels are at least 14 px`, async () => {
      const { page, errors } = await openAccounts({ width, colorScheme });
      const rows = await readRows(page);
      expect(await page.locator("#accounts").innerText()).not.toContain("unidentified");
      expect(rows.filter((row) => row.kind === "provider").map((row) => row.cells[0])).toEqual(["Antigravity", "Claude on Bedrock", "Claude", "Codex"]);
      const folders = rows.filter((row) => row.kind === "account" && row.cells[0]!.startsWith("~/"));
      expect(folders.map((row) => row.cells[0]!.split("\n"))).toEqual([
        ["~/.gemini", "Signed in; account not named"],
        ["~/.claude", "Uses Amazon Bedrock, not a Claude account"],
        ["~/.claude", "No one signed in"],
        // A daemon before 0.45.4 sends its own words, shown as sent.
        ["~/.claude", "signed out"],
      ]);
      // The reason is beside the folder, so the limit columns do not repeat it.
      expect(folders.slice(1).map((row) => row.cells[1])).toEqual(["", "", ""]);
      // A folder that does not exist on a computer is never reported, so it has no row.
      expect(rows.some((row) => row.cells[0] === "~/.claude-work")).toBe(false);
      const antigravity = folders[0]!.cells;
      expect(antigravity[1]).toMatch(/^12%\nresets in 3 h/);
      expect(antigravity[2]).toMatch(/^30%\nresets in 5 d [12] h$/);
      expect(antigravity).toContain("unknown");
      const smallest = await page.$$eval("#accounts *", (elements) => Math.min(...elements
        .filter((element) => [...element.childNodes].some((node) => node.nodeType === Node.TEXT_NODE && node.textContent!.trim() !== ""))
        .map((element) => parseFloat(getComputedStyle(element).fontSize))));
      expect(smallest).toBeGreaterThanOrEqual(14);
      // The table scrolls inside its own box; the page itself never scrolls sideways.
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
      expect(errors).toEqual([]);
      await page.close();
    });
  }
}
