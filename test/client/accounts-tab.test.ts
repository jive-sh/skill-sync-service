import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { Option } from "effect";
import { chromium, type Browser, type Page } from "playwright-core";
import { dashboardPage } from "../../src/pages";

setDefaultTimeout(30_000);

/**
 * The Accounts tab in Chrome, at a phone's width and a laptop's, in both themes. The hub is simulated by one snapshot
 * with every kind of row the tab draws: two accounts each on its computers, a Claude folder nobody is signed in to, a
 * Bedrock folder, a folder reported by a daemon older than 0.45.4 (which says "signed out"), and an Antigravity account.
 * A folder that does not exist is never reported by the daemon (skill-sync's agents test pins that), so fox, which has
 * no ~/.claude-work, has no row for it.
 */

const nullValue = (): unknown => JSON.parse("null");
const now = Date.now();
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const AGENTICLOUD = "key-agenticloud";
const PANDA = "key-panda";
const FOX = "key-fox";
const ROSE = "key-rose";

const limit = (name: string, minutes: number, usedPercent: number, resetsIn: number) => ({ name, minutes, usedPercent, resetsAt: now + resetsIn });
const reading = (windows: ReadonlyArray<ReturnType<typeof limit>>) => ({ state: "reading", asOf: now - 60_000, source: "account", windows });
const spend = (dollars: number, maybeProvider: Option.Option<"bedrock">) => ({
  state: "spend",
  asOf: now - HOUR,
  periodDays: 30,
  spent: { amountMinor: dollars * 100, currency: "USD", exponent: 2 },
  sessions: 2,
  partial: false,
  provider: Option.getOrElse(maybeProvider, nullValue),
});
interface Account {
  readonly tool: string;
  readonly home: string;
  readonly maybeEmail: Option.Option<string>;
  readonly limits: object;
  readonly local: object;
  readonly machines: ReadonlyArray<string>;
}
const view = (account: Account) => {
  const identity = Option.match(account.maybeEmail, {
    onNone: nullValue,
    onSome: (email) => ({ id: email, email, plan: nullValue() }),
  });
  const key = Option.match(account.maybeEmail, {
    onNone: () => ({ kind: "unidentified", machineKey: Option.getOrThrow(Option.fromUndefinedOr(account.machines[0])), home: account.home }),
    onSome: (email) => ({ kind: "email", email }),
  });
  return {
    tool: account.tool,
    key,
    identity,
    limits: account.limits,
    localTotal: account.local,
    machines: account.machines.map((machineKey) => ({
      machineKey,
      reportedAt: machineKey === ROSE ? now - 2 * DAY : now - 30_000,
      usage: { tool: account.tool, home: account.home, identity, limits: account.limits, local: account.local },
    })),
  };
};

// Every kind of account row is followed by another account in its group, so the space after each kind is measured.
const antigravityLimits = reading([limit("5-hour", 300, 12, 3 * HOUR + 20 * 60_000), limit("weekly", 10080, 30, 5 * DAY + 2 * HOUR)]);
const antigravityUse = { state: "unknown", reason: "Antigravity's use on this computer is not read" };
const bedrock = { state: "none", reason: "Uses Amazon Bedrock, not a Claude account" };
const accounts = [
  view({ tool: "antigravity", home: ".gemini", maybeEmail: Option.none(), machines: [AGENTICLOUD], limits: antigravityLimits, local: antigravityUse }),
  view({ tool: "antigravity", home: ".gemini", maybeEmail: Option.none(), machines: [PANDA], limits: antigravityLimits, local: antigravityUse }),
  view({ tool: "claude", home: ".claude", maybeEmail: Option.none(), machines: [FOX], limits: bedrock, local: spend(41, Option.some("bedrock")) }),
  view({ tool: "claude", home: ".claude", maybeEmail: Option.none(), machines: [PANDA], limits: bedrock, local: spend(7, Option.some("bedrock")) }),
  view({
    tool: "claude",
    home: ".claude",
    maybeEmail: Option.none(),
    machines: [AGENTICLOUD],
    limits: { state: "none", reason: "No one signed in" },
    local: { state: "none" },
  }),
  view({
    tool: "claude",
    home: ".claude",
    maybeEmail: Option.none(),
    machines: [ROSE],
    limits: { state: "none", reason: "signed out" },
    local: { state: "none" },
  }),
  view({
    tool: "claude",
    home: ".claude-work",
    maybeEmail: Option.some("work@example.com"),
    machines: [PANDA, AGENTICLOUD],
    limits: reading([limit("5-hour", 300, 0, 2 * HOUR), limit("weekly", 10080, 69, 2 * DAY)]),
    local: spend(88, Option.none()),
  }),
  view({
    tool: "claude",
    home: ".claude-alex",
    maybeEmail: Option.some("personal@example.com"),
    machines: [AGENTICLOUD],
    limits: reading([limit("weekly", 10080, 25, 4 * DAY), limit("weekly Fable", 10080, 0, 4 * DAY)]),
    local: spend(12, Option.none()),
  }),
  view({
    tool: "codex",
    home: ".codex",
    maybeEmail: Option.some("personal@example.com"),
    machines: [AGENTICLOUD],
    limits: reading([limit("5-hour", 300, 3, 2 * HOUR), limit("weekly", 10080, 40, 3 * DAY)]),
    local: { state: "tokens", periodDays: 30, count: 1_200_000, sessions: 4 },
  }),
  view({
    tool: "codex",
    home: ".codex",
    maybeEmail: Option.some("work@example.com"),
    machines: [PANDA],
    limits: reading([limit("5-hour", 300, 8, 1 * HOUR), limit("weekly", 10080, 22, 6 * DAY)]),
    local: { state: "tokens", periodDays: 30, count: 300_000, sessions: 1 },
  }),
];
const machine = (key: string, id: string, online: boolean) => ({
  key,
  id,
  online,
  daemonVersion: "0.45.4",
  lastSeen: now,
  discordBot: nullValue(),
  slackBot: nullValue(),
  folders: [],
});
const snapshot = {
  type: "snapshot",
  version: "test",
  publishedVersion: nullValue(),
  skills: [],
  accounts,
  machineIds: { [AGENTICLOUD]: "agenticloud", [PANDA]: "panda", [FOX]: "fox", [ROSE]: "rose" },
  machines: [machine(AGENTICLOUD, "agenticloud", true), machine(PANDA, "panda", true), machine(FOX, "fox", true), machine(ROSE, "rose", false)],
};

let maybeBrowser: Option.Option<Browser> = Option.none();
beforeAll(async () => {
  // Chrome ships on the Ubuntu runner, as for the workflow gesture tests.
  maybeBrowser = Option.some(await chromium.launch({ channel: "chrome", headless: true }));
});
afterAll(async () => {
  if (Option.isSome(maybeBrowser)) await maybeBrowser.value.close();
});

async function openAccounts(input: { readonly width: number; readonly colorScheme: "light" | "dark" }): Promise<{ page: Page; errors: string[] }> {
  const page = await Option.getOrThrow(maybeBrowser).newPage({ viewport: { width: input.width, height: 900 }, colorScheme: input.colorScheme });
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.routeWebSocket("**/dashboard/live", (socket) => {
    socket.send(JSON.stringify(snapshot));
  });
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

/**
 * Each row of the table as read on screen: its kind, its cells' text, and where the text of its Account column starts
 * and ends. That column is what a phone shows; the limit columns are off-screen to the right there.
 */
const readRows = (page: Page) =>
  page.$$eval("#accounts tbody tr", (rows) =>
    rows.map((row) => {
      // Only the text's own boxes: a range over a cell would measure the cell, which touches the next row's.
      const cells: string[] = [];
      let textTop = Number.POSITIVE_INFINITY;
      let textBottom = Number.NEGATIVE_INFINITY;
      let ruleAbove = false;
      let cellIndex = 0;
      const walkText = (node: Node): void => {
        for (const child of node.childNodes) {
          if (child instanceof Text) {
            if (child.data.trim() !== "") {
              const range = document.createRange();
              range.selectNodeContents(child);
              const rect = range.getBoundingClientRect();
              textTop = Math.min(textTop, rect.top);
              textBottom = Math.max(textBottom, rect.bottom);
            }
          } else {
            walkText(child);
          }
        }
      };
      for (const cell of row.querySelectorAll("td")) {
        if (cellIndex === 0) {
          walkText(cell);
          const style = getComputedStyle(cell);
          ruleAbove = Number.parseFloat(style.borderTopWidth) >= 1 && style.borderTopStyle === "solid";
        }
        cells.push(cell.innerText.trim());
        cellIndex++;
      }
      return {
        kind: row.classList.contains("provider") ? "provider" : row.classList.contains("account") ? "account" : "computer",
        cells,
        textTop,
        textBottom,
        ruleAbove,
      };
    }),
  );

const cellText = (cells: ReadonlyArray<string>, index: number): string => Option.getOrThrow(Option.fromUndefinedOr(cells[index]));

for (const width of [390, 1280]) {
  for (const colorScheme of ["light", "dark"] as const) {
    test(`at ${width} px in the ${colorScheme} theme, each computer reads as part of the account above it`, async () => {
      const { page, errors } = await openAccounts({ width, colorScheme });
      const rows = await readRows(page);
      let checked = 0;
      rows.forEach((row, index) => {
        if (row.kind !== "account") return;
        const own = rows.slice(index + 1).findIndex((next) => next.kind !== "computer");
        const computers = rows.slice(index + 1, own === -1 ? rows.length : index + 1 + own);
        expect(computers.length).toBeGreaterThan(0);
        const maybeNext = own === -1 ? Option.none() : Option.fromUndefinedOr(rows[index + 1 + own]);
        if (Option.isNone(maybeNext) || maybeNext.value.kind !== "account") return;
        const next = maybeNext.value;
        // In the Account column: from the account's text to its first computer, against from its last computer to the
        // next account's text. A computer must sit at most half as far from its own account as from the next one.
        const firstComputer = Option.getOrThrow(Option.fromUndefinedOr(computers[0]));
        const lastComputer = Option.getOrThrow(Option.fromUndefinedOr(computers.at(-1)));
        const inside = firstComputer.textTop - row.textBottom;
        const between = next.textTop - lastComputer.textBottom;
        const accountLabel = cellText(row.cells, 0).replace("\n", " / ");
        const nextLabel = cellText(next.cells, 0).replace("\n", " / ");
        const firstGap = `Account column at ${width} px, ${colorScheme}: ${accountLabel} → first computer ${inside.toFixed(1)} px`;
        const spacing = `${firstGap}; last computer → ${nextLabel} ${between.toFixed(1)} px`;
        expect(between, spacing).toBeGreaterThanOrEqual(2 * Math.max(inside, 0));
        expect(between - inside, spacing).toBeGreaterThanOrEqual(12);
        expect(next.ruleAbove, spacing).toBe(true);
        const noComputerRuleAbove = computers.every((computer) => !computer.ruleAbove);
        expect(noComputerRuleAbove, spacing).toBe(true);
        checked++;
      });
      // Antigravity, Bedrock, a folder nobody is signed in to, an older daemon's folder, an account with limits on two
      // computers, and an account with limits on one.
      expect(checked).toBe(6);
      // Two accounts on their computers: work@example.com on panda and agenticloud, each listed under it.
      const work = rows.findIndex((row) => cellText(row.cells, 0) === "work@example.com");
      expect(rows.slice(work + 1, work + 3).map((row) => cellText(row.cells, 0))).toEqual(["panda", "agenticloud"]);
      expect(errors).toEqual([]);
      await page.close();
    }, 30_000);

    test(`at ${width} px in the ${colorScheme} theme, every folder without an account says why, Antigravity shows its limits, and labels are at least 14 px`, async () => {
      const { page, errors } = await openAccounts({ width, colorScheme });
      const rows = await readRows(page);
      expect(await page.locator("#accounts").innerText()).not.toContain("unidentified");
      expect(rows.filter((row) => row.kind === "provider").map((row) => cellText(row.cells, 0))).toEqual([
        "Antigravity",
        "Claude on Bedrock",
        "Claude",
        "Codex",
      ]);
      const folders = rows.filter((row) => row.kind === "account" && cellText(row.cells, 0).startsWith("~/"));
      expect(folders.map((row) => cellText(row.cells, 0).split("\n"))).toEqual([
        ["~/.gemini", "Signed in; account not named"],
        ["~/.gemini", "Signed in; account not named"],
        ["~/.claude", "Uses Amazon Bedrock, not a Claude account"],
        ["~/.claude", "Uses Amazon Bedrock, not a Claude account"],
        ["~/.claude", "No one signed in"],
        // A daemon before 0.45.4 sends its own words, shown as sent.
        ["~/.claude", "signed out"],
      ]);
      // The reason is beside the folder, so the limit columns do not repeat it.
      expect(folders.slice(2).map((row) => Option.getOrElse(Option.fromUndefinedOr(row.cells[1]), () => ""))).toEqual(["", "", "", ""]);
      // A folder that does not exist on a computer is never reported, so it has no row.
      expect(rows.some((row) => cellText(row.cells, 0) === "~/.claude-work")).toBe(false);
      const antigravity = Option.getOrThrow(Option.fromUndefinedOr(folders[0])).cells;
      expect(cellText(antigravity, 1)).toMatch(/^12%\nresets in 3 h/);
      expect(cellText(antigravity, 2)).toMatch(/^30%\nresets in 5 d [12] h$/);
      expect(antigravity).toContain("unknown");
      const smallest = await page.$$eval("#accounts *", (elements) =>
        Math.min(
          ...elements
            .filter((element) => [...element.childNodes].some((node) => node instanceof Text && node.data.trim() !== ""))
            .map((element) => Number.parseFloat(getComputedStyle(element).fontSize)),
        ),
      );
      expect(smallest).toBeGreaterThanOrEqual(14);
      // The table scrolls inside its own box; the page itself never scrolls sideways.
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
      expect(errors).toEqual([]);
      await page.close();
    }, 30_000);
  }
}
