/**
 * End-to-end check of skill-sync against a local copy of this service, using the daemon's real sync code.
 *
 *   bunx wrangler d1 migrations apply jive-skill-sync-db --local --persist-to .e2e/state
 *   bunx wrangler dev --port 8799 --local --persist-to .e2e/state --var DEV_TOKEN:devtok
 *   bun test/e2e.ts
 *
 * Start from an empty state directory every run: the checks assume a fresh database, and a second run
 * against the first run's rows fails checks that have nothing to do with the change being tested.
 *
 * Two machines, A and B, each with one skills folder, plus a dashboard connection to tick skills.
 */
import { existsSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { generateKeyPairSync, sign } from "node:crypto";

const SS = join(import.meta.dir, "../../skill-sync/src/internal");
const { syncOnce } = await import(`${SS}/sync.ts`);
const { localSkills } = await import(`${SS}/folders.ts`);
const { DAEMON_VERSION_HEADER, MACHINE_KEY_HEADER } = await import(`${SS}/wire.ts`);

const E = "http://localhost:8799";
const T = "devtok";
const root = join(import.meta.dir, "../.e2e/folders");
rmSync(root, { recursive: true, force: true });
const folders = { A: `${root}/a/skills`, B: `${root}/b/skills` } as const;
type Machine = keyof typeof folders;
for (const folder of Object.values(folders)) mkdirSync(folder, { recursive: true });

/** D signs in for real, so it holds a real Ed25519 key; every other machine is named by a made-up key, which DEV_TOKEN accepts. */
const signedIn = (() => {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  return { key: publicKey.export({ format: "jwk" }).x!, sign: (message: string) => sign(null, Buffer.from(message), privateKey).toString("base64url") };
})();
const key = (machine: string) => machine === "D" ? signedIn.key : machine.repeat(43);
/** The ID the service gives a machine DEV_TOKEN brings in. */
const idOf = async (machine: string) => "dev-" + (await sha256(key(machine))).slice(0, 12);

const cfg =(machine: Machine) => ({ endpoint: E, token: T, machineKey: key(machine), exclude: [] as string[] });
const headers = (machine: string) => ({ authorization: `Bearer ${T}`, [MACHINE_KEY_HEADER]: key(machine), "content-type": "application/json" });
const states = { A: { cursor: 0, known: {} }, B: { cursor: 0, known: {} } } as Record<Machine, { cursor: number; known: Record<string, string> }>;
let failed = 0;
const check = (label: string, ok: boolean, detail?: unknown) => {
  console.log(`${ok ? "PASS" : "FAIL"} ${label}${ok ? "" : ` ${JSON.stringify(detail)}`}`);
  if (!ok) failed++;
};

async function register(machine: Machine): Promise<string[]> {
  const folder = folders[machine];
  const response = await fetch(`${E}/folders`, {
    method: "POST", headers: headers(machine),
    body: JSON.stringify({ folders: [{ path: folder, skills: localSkills(folder, cfg(machine)) }] }),
  });
  return (await response.json()).folders[0].skills;
}
async function sync(machine: Machine) {
  return await syncOnce(cfg(machine), folders[machine], states[machine], new Set(await register(machine)));
}
const read = (machine: Machine, path: string) => existsSync(join(folders[machine], path)) ? readFileSync(join(folders[machine], path), "utf8") : undefined;
/** Writes a file with an explicit edit time, so "later" does not depend on how fast the test runs. */
function edit(machine: Machine, path: string, text: string, at: number) {
  const file = join(folders[machine], path);
  mkdirSync(join(file, ".."), { recursive: true });
  writeFileSync(file, text);
  utimesSync(file, new Date(at), new Date(at));
}
async function sha256(text: string) {
  return new Bun.CryptoHasher("sha256").update(text).digest("hex");
}
async function serverFiles() {
  return (await (await fetch(`${E}/files?since=0`, { headers: headers("A") })).json()).files as { path: string; hash: string | null; editedAt: number }[];
}

const cookie = (await fetch(`${E}/dev/session?token=${T}`, { redirect: "manual" })).headers.get("set-cookie")!.split(";")[0];
const snapshots: any[] = [];
const dashboard = new WebSocket(`${E.replace("http", "ws")}/dashboard/live`, { headers: { cookie, origin: E } } as any);
/** Each computer's refinement reports, which come beside the snapshots. */
const refinementReports: any[] = [];
dashboard.onmessage = (event) => {
  const message = JSON.parse(event.data as string);
  (message.type === "refinement" ? refinementReports : snapshots).push(message);
};
await new Promise((resolve) => (dashboard.onopen = resolve));
const tick = async (skill: string, synced: boolean) => {
  dashboard.send(JSON.stringify({ type: "setSkill", skill, synced }));
  await Bun.sleep(500);
};

const t0 = Date.now() - 3_600_000;

// Folders are opt-in: a folder seen for the first time syncs nothing until it is ticked.
const firstPrefs = await (await fetch(`${E}/folders`, {
  method: "POST", headers: headers("A"),
  body: JSON.stringify({ folders: [{ path: folders.A, skills: [] }] }),
})).json();
check("a folder seen for the first time starts unticked", firstPrefs.folders.length === 0, firstPrefs);
await fetch(`${E}/folders`, { method: "POST", headers: headers("B"), body: JSON.stringify({ folders: [{ path: folders.B, skills: [] }] }) });
for (const machine of ["A", "B"] as const) {
  dashboard.send(JSON.stringify({ type: "setFolder", machineKey: key(machine), path: folders[machine], enabled: true }));
}
await Bun.sleep(500);

// One machine saving repeatedly: the case that used to report a conflict on every save.
edit("A", "foo/SKILL.md", "v1", t0);
check("a skill off the list is not pushed", (await sync("A")).pushed.length === 0);
await tick("foo", true);
check("A pushes foo once it is on the list", (await sync("A")).pushed.includes("foo/SKILL.md"));
edit("A", "foo/SKILL.md", "v2", t0 + 1000);
let report = await sync("A");
check("A saving again pushes v2, with no revert", report.pushed.includes("foo/SKILL.md") && read("A", "foo/SKILL.md") === "v2", report);
edit("A", "foo/SKILL.md", "v3", t0 + 2000);
report = await sync("A");
check("A saving a third time pushes v3", report.pushed.includes("foo/SKILL.md") && read("A", "foo/SKILL.md") === "v3", report);
report = await sync("B");
check("B pulls v3", read("B", "foo/SKILL.md") === "v3", report);
report = await sync("B");
check("B's next cycle changes nothing (a pull is not mistaken for an edit)", report.pushed.length === 0 && report.pulled.length === 0, report);

// Two machines edit the same file: the later edit wins everywhere, whichever syncs first.
edit("A", "foo/SKILL.md", "A at +10s", t0 + 10_000);
edit("B", "foo/SKILL.md", "B at +20s", t0 + 20_000);
await sync("A");
report = await sync("B");
check("B's later edit replaces A's on the server", report.pushed.includes("foo/SKILL.md"), report);
await sync("A");
check("A takes B's later edit", read("A", "foo/SKILL.md") === "B at +20s");

edit("A", "foo/SKILL.md", "A at +40s", t0 + 40_000);
edit("B", "foo/SKILL.md", "B at +30s", t0 + 30_000);
await sync("B");
check("B's edit goes up first", (await serverFiles()).find((f) => f.path === "foo/SKILL.md")?.editedAt === t0 + 30_000);
await sync("A");
await sync("B");
check("A's later edit wins even though it synced second", read("A", "foo/SKILL.md") === "A at +40s" && read("B", "foo/SKILL.md") === "A at +40s");

// A file restored with an old modification time loses to the server at once, rather than retrying forever.
edit("B", "foo/SKILL.md", "restored, edited long ago", t0 - 60_000);
report = await sync("B");
check("an older edit is replaced by the server's version in the same cycle", read("B", "foo/SKILL.md") === "A at +40s", report);

// No special files: a .local file is just a file of the skill.
edit("A", "foo/notes.local", "plain file", t0 + 50_000);
await sync("A");
await sync("B");
check(".local files sync like any other file", read("B", "foo/notes.local") === "plain file");

// Deleting a synced skill deletes it everywhere and takes it off the list.
rmSync(join(folders.A, "foo"), { recursive: true });
report = await sync("A");
check("A sends the deletion of every file", report.pushed.includes("foo/SKILL.md (deleted)") && report.pushed.includes("foo/notes.local (deleted)"), report);
await Bun.sleep(300);
check("foo leaves the list on the dashboard", !snapshots.at(-1).skills.some((s: any) => s.name === "foo"), snapshots.at(-1).skills);
report = await sync("B");
check("B deletes its copy, directory and all", !existsSync(join(folders.B, "foo")), report);
check("A does not bring it back", (await sync("A")).pulled.length === 0 && !existsSync(join(folders.A, "foo")));

// Unticking leaves every copy where it is and stops syncing.
edit("A", "bar/SKILL.md", "bar v1", t0 + 60_000);
await tick("bar", true);
await sync("A");
await sync("B");
await tick("bar", false);
edit("B", "bar/SKILL.md", "bar edited after unticking", t0 + 70_000);
report = await sync("B");
check("after unticking, an edit is not pushed", report.pushed.length === 0, report);
check("after unticking, both copies stay", read("A", "bar/SKILL.md") === "bar v1" && read("B", "bar/SKILL.md") === "bar edited after unticking");

// Lock names never sync: a .lock file an older daemon put on the server is not written to disk.
await fetch(`${E}/files`, {
  method: "PUT", headers: headers("A"),
  body: JSON.stringify({ path: "qux/held.lock", hash: await sha256("lock"), content: btoa("lock"), machine: "A", editedAt: t0 + 80_000 }),
});
await tick("qux", true);
report = await sync("B");
check("a .lock file on the server is never written to disk", read("B", "qux/held.lock") === undefined && !report.pulled.includes("qux/held.lock"), report);
await tick("qux", false);

// The list `skill-sync list` shows: ticked skills only, never deleted or unticked ones.
await tick("bar", true);
await tick("baz", true);
const listed = (await (await fetch(`${E}/skills`, { headers: headers("A") })).json()).skills;
check("GET /skills lists exactly the ticked skills", JSON.stringify(listed.map((s: any) => s.name)) === '["bar","baz"]', listed);
check("a listed skill reports its files and latest edit", listed[0].files === 1 && listed[0].editedAt === t0 + 60_000 && listed[0].editedBy === await idOf("A"), listed[0]);
check("a listed skill reports the words in its SKILL.md as the server holds it", listed[0].words === 2, listed[0]);
check("a skill ticked before any push has no files yet", listed[1].files === 0 && listed[1].editedAt === null && listed[1].words === null, listed[1]);
check("GET /skills needs a token", (await fetch(`${E}/skills`)).status === 401);

// A daemon from before this change cannot write with its old rules.
const old = await fetch(`${E}/files`, {
  method: "PUT", headers: headers("A"),
  body: JSON.stringify({ path: "x/SKILL.md", baseHash: null, hash: null, content: null, machine: "A" }),
});
check("a write without editedAt is refused with an upgrade message", old.status === 400 && (await old.text()).includes("upgrade"));

// Versions: npm's latest at the top, and each connected daemon's own; an old daemon that sends none still connects.
const daemon = async (machine: string, version?: string) => {
  const ws = new WebSocket(`${E.replace("http", "ws")}/daemon`, {
    headers: { ...headers(machine), ...(version === undefined ? {} : { [DAEMON_VERSION_HEADER]: version }) },
  } as any);
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
  return ws;
};
const machineView = (machine: string) => snapshots.at(-1).machines.find((m: any) => m.key === key(machine));
const daemonA = await daemon("A", "0.0.1");
const daemonB = await daemon("B");
await Bun.sleep(500);
check("the snapshot carries npm's latest version", /^\d+\.\d+\.\d+/.test(snapshots.at(-1).publishedVersion ?? ""), snapshots.at(-1).publishedVersion);
check("a daemon's reported version is shown", machineView("A")?.online === true && machineView("A")?.daemonVersion === "0.0.1", machineView("A"));
check("a daemon that reports no version connects, version unknown", machineView("B")?.online === true && machineView("B")?.daemonVersion === null, machineView("B"));

// Account usage: each machine's latest reading per account is stored, malformed entries are dropped, the same account
// on two machines is one entry, and an offline machine's readings stay.
const accounts = () => snapshots.at(-1).accounts as any[];
const account = (tool: string, kind: string, value: string) => accounts().find((a) => a.tool === tool && a.key.kind === kind && (a.key.email ?? a.key.id ?? a.key.home) === value);
check("a daemon that has sent no usage shows no accounts", JSON.stringify(accounts()) === "[]", accounts());
const fromCli = {
  tool: "claude", home: ".claude-work", identity: { id: "org-1", email: "work@example.com", plan: "max" },
  limits: { state: "reading", asOf: t0, source: "account", windows: [
    { name: "5-hour", minutes: 300, usedPercent: 48, resetsAt: t0 + 3_600_000 },
    { name: "weekly Fable", minutes: 10080, usedPercent: 0, resetsAt: null },
  ] },
  // Session w1 ran on A; w2 ran on A and was later resumed on B.
  local: { state: "spend", periodDays: 30, currency: "USD", exponent: 6, partial: false, provider: null, sessions: [
    { id: "w1", amount: 800_000_000, lastActiveAt: t0 },
    { id: "w2", amount: 74_880_000, lastActiveAt: t0 },
  ] },
};
const bedrock = {
  tool: "claude", home: ".claude-bedrock", identity: null, limits: { state: "none", reason: "Amazon Bedrock has no plan limits" },
  local: { state: "spend", periodDays: 30, currency: "USD", exponent: 6, partial: false, provider: "bedrock", sessions: [{ id: "b1", amount: 4_750_000, lastActiveAt: t0 }] },
};
const codexSaved = {
  tool: "codex", home: ".codex-team", identity: null,
  limits: { state: "reading", asOf: 1793019227405, source: "saved", cliFailure: "`codex` was not found", windows: [{ name: "5-hour", minutes: 300, usedPercent: 24, resetsAt: null }],
    spent: { used: { amountMinor: 100, currency: "USD", exponent: 2 }, limit: null } },
  local: { state: "tokens", periodDays: 30, sessions: [{ id: "c1", amount: 288_000_000, lastActiveAt: t0 }, { id: "c2", amount: 165_427, lastActiveAt: t0 }] },
};
const grokSpend = {
  tool: "grok", home: ".grok", identity: null, limits: { state: "none", reason: "only in Grok's interactive /usage" },
  local: { state: "spend", periodDays: 30, currency: "USD", exponent: 6, partial: false, provider: null, sessions: [{ id: "g1", amount: 1_370_000, lastActiveAt: 1793019227405 }] },
};
const unknownCodex = { tool: "codex", home: ".codex", identity: null, limits: { state: "unknown", reason: "Codex's rate-limit record changed shape" }, local: { state: "none" } };
daemonA.send(JSON.stringify({ type: "usage", accounts: [
  fromCli,
  bedrock,
  unknownCodex,
  codexSaved,
  grokSpend,
  // The shape daemons before 0.5.0 sent.
  { tool: "claude", home: ".claude-old", state: "reading", asOf: t0, windows: [{ minutes: 300, usedPercent: 48, resetsAt: null }] },
  { ...fromCli, home: ".claude-bad-asof", limits: { ...fromCli.limits, asOf: "yesterday" } },
  { ...fromCli, home: ".claude-bad-source", limits: { ...fromCli.limits, source: "guess" } },
  { ...fromCli, home: ".claude-bad-identity", identity: { id: 1, email: "x", plan: null } },
  { ...codexSaved, home: ".codex-bad-tokens", local: { ...codexSaved.local, sessions: "lots" } },
  // The shape daemons before 0.7.0 sent: one total and a count of sessions.
  { ...fromCli, home: ".claude-totals", local: { state: "spend", asOf: t0, periodDays: 30, spent: { amountMinor: 87488, currency: "USD", exponent: 2 }, sessions: 67, partial: false, provider: null } },
  { ...bedrock, home: ".claude-bad-provider", local: { ...bedrock.local, provider: "vertex" } },
  { tool: "gemini", home: ".gemini", identity: null, limits: { state: "none", reason: "" }, local: { state: "none" } },
] }));
await Bun.sleep(500);
const sentByA = () => accounts().flatMap((a) => a.machines).filter((m: any) => m.machineKey === key("A")).map((m: any) => m.usage);
check("a daemon's accounts are kept, malformed and old-shape entries dropped",
  Bun.deepEquals(sentByA().map((usage: any) => usage.home).sort(), [bedrock, fromCli, unknownCodex, codexSaved, grokSpend].map((usage) => usage.home).sort()), sentByA());
check("a machine's sessions are added up for it", Bun.deepEquals(sentByA().find((usage: any) => usage.home === ".claude-work")?.local,
  { state: "spend", asOf: t0, periodDays: 30, spent: { amountMinor: 874_880_000, currency: "USD", exponent: 6 }, sessions: 2, partial: false, provider: null }), sentByA());
check("an account its tool names is keyed by email", account("claude", "email", "work@example.com")?.machines.length === 1, accounts());
check("an account its tool cannot name is one folder on one machine, unidentified",
  account("grok", "unidentified", ".grok")?.key.machineKey === key("A") && account("claude", "unidentified", ".claude-bedrock")?.tool === "claude", accounts());

// The same account on machine B, read later and in another folder: one entry, B's newer limits, both machines' use added.
const fromCliOnB = {
  ...fromCli, home: ".claude",
  limits: { ...fromCli.limits, asOf: t0 + 60_000, windows: [{ name: "5-hour", minutes: 300, usedPercent: 60, resetsAt: t0 + 3_600_000 }] },
  local: { ...fromCli.local, sessions: [
    // w1's file copied from A: the same session, the same last activity.
    { id: "w1", amount: 800_000_000, lastActiveAt: t0 },
    // w2 resumed here: its cost covers the whole session.
    { id: "w2", amount: 90_000_000, lastActiveAt: t0 + 60_000 },
    { id: "w3", amount: 125_120_000, lastActiveAt: t0 + 60_000 },
  ] },
};
const unreadableOnB = { ...codexSaved, identity: { id: "dev@example.com", email: "dev@example.com", plan: null }, home: ".codex", local: { state: "unknown", reason: "could not read" } };
const tokensOnA = { ...codexSaved, identity: { id: "dev@example.com", email: "dev@example.com", plan: null }, home: ".codex-dev" };
daemonB.send(JSON.stringify({ type: "usage", accounts: [fromCliOnB, unreadableOnB] }));
daemonA.send(JSON.stringify({ type: "usage", accounts: [fromCli, bedrock, unknownCodex, codexSaved, grokSpend, tokensOnA] }));
await Bun.sleep(500);
const work = account("claude", "email", "work@example.com");
check("the same email on two machines is one account, listing both", Bun.deepEquals(work?.machines.map((m: any) => m.machineKey), [key("A"), key("B")]), work);
check("its limits are the freshest reading", work?.limits.asOf === t0 + 60_000 && work?.limits.windows[0].usedPercent === 60, work?.limits);
check("its local use counts each session once across machines", work?.localTotal.state === "spend" && work?.localTotal.spent.amountMinor === 800_000_000 + 90_000_000 + 125_120_000
  && work?.localTotal.sessions === 3 && work?.localTotal.partial === false, work?.localTotal);
const workOn = (machine: string) => work?.machines.find((m: any) => m.machineKey === key(machine))?.usage.local;
check("a copied session counts on the machine that reported it first", workOn("A")?.spent.amountMinor === 800_000_000 && workOn("A")?.sessions === 1, workOn("A"));
check("a resumed session counts on the machine where it was last active", workOn("B")?.spent.amountMinor === 90_000_000 + 125_120_000 && workOn("B")?.sessions === 2, workOn("B"));
const dev = account("codex", "email", "dev@example.com");
check("a machine whose use could not be read makes the total a lower bound", dev?.localTotal.state === "tokens" && dev?.localTotal.count === 288_165_427
  && dev?.localTotal.partial === true, dev?.localTotal);
check("each machine's reading says when it was sent", work?.machines.every((m: any) => typeof m.reportedAt === "number" && m.reportedAt >= t0), work?.machines);

daemonA.close();
await Bun.sleep(500);
check("an offline machine shows no version", machineView("A")?.online === false && machineView("A")?.daemonVersion === null, machineView("A"));
check("an offline machine's readings stay", account("grok", "unidentified", ".grok")?.machines[0].usage.local.spent.amountMinor === 1_370_000
  && account("claude", "email", "work@example.com")?.machines.length === 2, accounts());

// A folder a machine stops sending is gone from it.
daemonB.send(JSON.stringify({ type: "usage", accounts: [fromCliOnB] }));
await Bun.sleep(500);
check("a folder a daemon stops sending is deleted", Bun.deepEquals(account("codex", "email", "dev@example.com")?.machines.map((m: any) => m.machineKey), [key("A")]), accounts());
daemonB.close();

// `skill-sync add`: an agent puts a skill on the synced list without the dashboard.
const addSkill = (skill: string) => fetch(`${E}/skills/${encodeURIComponent(skill)}`, { method: "PUT", headers: headers("A") });
const syncedNames = async () => ((await (await fetch(`${E}/skills`, { headers: headers("A") })).json()) as { skills: { name: string }[] }).skills.map((s) => s.name);
const first = await addSkill("agent-added");
check("PUT /skills/<name> adds a skill to the list", first.status === 200 && (await first.json() as { added: boolean }).added === true && (await syncedNames()).includes("agent-added"));
const again = await addSkill("agent-added");
check("adding it again changes nothing", again.status === 200 && (await again.json() as { added: boolean }).added === false);
const bad = await addSkill("Not_A_Skill");
check("a name that is not a skill name is refused", bad.status === 400 && !(await syncedNames()).includes("Not_A_Skill"));
const anonymous = await fetch(`${E}/skills/agent-added`, { method: "PUT" });
check("adding needs a machine token", anonymous.status === 401);
await tick("agent-added", false);
check("the dashboard can still untick it", !(await syncedNames()).includes("agent-added"));

// A folder report writes only what changed: a report that changes nothing reaches no dashboard, and every
// kind of change (a new skill, a changed file list, a skill or folder gone) still does.
const reportC = async (folderList: { path: string; skills: { name: string; files: { path: string; hash: string }[] }[] }[]) => {
  await fetch(`${E}/folders`, { method: "POST", headers: headers("C"), body: JSON.stringify({ folders: folderList }) });
  await Bun.sleep(500);
};
const localOnC = (path: string) => (machineView("C")?.folders.find((f: any) => f.path === path)?.skills ?? [])
  .filter((s: any) => s.local).map((s: any) => ({ name: s.name, files: s.files }));
const x1 = { name: "x", files: [{ path: "x/SKILL.md", hash: "h1" }] };
const y1 = { name: "y", files: [{ path: "y/SKILL.md", hash: "h1" }] };
await reportC([{ path: "/c/one", skills: [x1, y1] }, { path: "/c/two", skills: [x1] }]);
check("a new machine's skills reach the dashboard", Bun.deepEquals(localOnC("/c/one"), [x1, y1]) && Bun.deepEquals(localOnC("/c/two"), [x1]), machineView("C"));
const before = snapshots.length;
await reportC([{ path: "/c/one", skills: [x1, y1] }, { path: "/c/two", skills: [x1] }]);
check("reporting the same skills again sends no snapshot", snapshots.length === before, snapshots.length - before);
const x2 = { name: "x", files: [{ path: "x/SKILL.md", hash: "h2" }, { path: "x/more.md", hash: "h3" }] };
await reportC([{ path: "/c/one", skills: [x2] }, { path: "/c/two", skills: [x1] }]);
check("a changed file list replaces the old one and a skill no longer reported is gone",
  Bun.deepEquals(localOnC("/c/one"), [x2]) && Bun.deepEquals(localOnC("/c/two"), [x1]), machineView("C"));
await reportC([{ path: "/c/one", skills: [x2] }]);
check("a folder no longer reported is gone", Bun.deepEquals(machineView("C")?.folders.map((f: any) => f.path), ["/c/one"]), machineView("C"));
await reportC([{ path: "/c/one", skills: [x2] }, { path: "/c/two", skills: [] }]);
check("a folder that comes back is new: unticked, its old skills gone", Bun.deepEquals(localOnC("/c/two"), [])
  && machineView("C")?.folders.find((f: any) => f.path === "/c/two")?.enabled === false, machineView("C"));

// Signing a machine in through a sign-in request, with the daemon's own calls: the page approves, only the claim
// secret collects the token, once. /dev/approve stands in for the passkey, which needs a real authenticator.
const { openSignInRequest, claimSignInRequest } = await import(`${SS}/server.ts`);
const opened = await openSignInRequest({ endpoint: E, key: signedIn.key, id: "d" });
const requestId = new URL(opened.url).searchParams.get("request");
// wrangler dev serves this service as its production host, so the page is fetched from the local copy by path.
const approvePageHere = `${E}/approve?request=${requestId}`;
check("a sign-in request gives a page on this service and a claim secret", new URL(opened.url).pathname === "/approve" && requestId !== null
  && typeof opened.claimSecret === "string" && !opened.url.includes(opened.claimSecret), opened.url);
check("the page names the machine it signs in", (await (await fetch(approvePageHere)).text()).includes("Signing in <strong>d</strong>"));
const claimAs = (claimSecret: string) => claimSignInRequest({ endpoint: E, claimSecret, machineKey: signedIn });
check("before approval the claim is pending", (await claimAs(opened.claimSecret)).state === "pending");
check("a wrong secret claims nothing", (await claimAs("guess")).state === "expired");
check("approving needs a passkey", (await fetch(`${E}/dev/approve?request=${requestId}`, { method: "POST" })).status === 401);
check("approved with the passkey", (await fetch(`${E}/dev/approve?request=${requestId}&token=${T}`, { method: "POST" })).status === 200);
const claimed = await claimAs(opened.claimSecret);
check("the claim then carries the machine's token and ID", claimed.state === "approved" && claimed.id === "d", claimed);
const issued = claimed.state === "approved" ? claimed.token : "";
check("the token works for d", (await fetch(`${E}/skills`, { headers: { authorization: `Bearer ${issued}`, [MACHINE_KEY_HEADER]: key("D") } })).status === 200);
check("and only for d's key", (await fetch(`${E}/skills`, { headers: { authorization: `Bearer ${issued}`, [MACHINE_KEY_HEADER]: key("E") } })).status === 403);
check("a request yields its token once", (await claimAs(opened.claimSecret)).state === "expired");
check("its page then says it expired", (await (await fetch(approvePageHere)).text()).includes("has expired"));
check("a sign-in request needs a machine key and ID", (await fetch(`${E}/cli/sign-in-requests`, { method: "POST", body: "{}" })).status === 400);
check("a daemon from before machine keys is told to upgrade",
  (await fetch(`${E}/cli/sign-in-requests`, { method: "POST", body: JSON.stringify({ machine: "d" }) })).status === 426);
check("the old 127.0.0.1 hand-off is gone", (await fetch(`${E}/cli/login?port=4000&machine=D`)).status !== 200);

// A token copied from one machine onto another: the service names a machine only from the token's row, and
// refuses a request from a machine configured as another one, saying whose token it is.
const { TokenOfAnotherMachine } = await import(`${SS}/server.ts`);
const copied = "token-issued-to-A";
const inserted = Bun.spawnSync(["bunx", "wrangler", "d1", "execute", "jive-skill-sync-db", "--local", "--persist-to", join(import.meta.dir, "../.e2e/state"),
  "--command", `INSERT INTO device_tokens (token_hash, machine_key, created_at) VALUES ('${await sha256(copied)}', '${key("A")}', 0)`], { cwd: join(import.meta.dir, "..") });
check("a token issued to A is stored", inserted.exitCode === 0, inserted.stderr.toString().slice(-300));
const as = (machine: string) => ({ authorization: `Bearer ${copied}`, [MACHINE_KEY_HEADER]: key(machine), "content-type": "application/json" });
check("the token works from A", (await fetch(`${E}/skills`, { headers: as("A") })).status === 200);
const fromB = await fetch(`${E}/skills`, { headers: as("B") });
const fromBBody = await fromB.json() as { tokenMachine?: string };
check("from a machine with B's key it is refused, naming A", fromB.status === 403 && fromBBody.tokenMachine === await idOf("A"), { status: fromB.status, fromBBody });
check("a request that names no machine key is told to upgrade", (await fetch(`${E}/skills`, { headers: { authorization: `Bearer ${copied}` } })).status === 426);
const copiedWrite = await fetch(`${E}/files`, {
  method: "PUT", headers: as("B"),
  body: JSON.stringify({ path: "copied/SKILL.md", hash: await sha256("c"), content: btoa("c"), editedAt: Date.now() }),
});
check("a write from B with A's token is refused and not stored",
  copiedWrite.status === 403 && !(await serverFiles()).some((file) => file.path === "copied/SKILL.md"), copiedWrite.status);
const copiedRevoke = await fetch(`${E}/cli/token`, { method: "DELETE", headers: as("B") });
check("B cannot revoke A's token", copiedRevoke.status === 403 && (await fetch(`${E}/skills`, { headers: as("A") })).status === 200, copiedRevoke.status);
const copiedSocket = new WebSocket(`${E.replace("http", "ws")}/daemon`, { headers: as("B") } as any);
const socketOutcome = await new Promise<string>((resolve) => {
  copiedSocket.onopen = () => resolve("open");
  copiedSocket.onerror = () => resolve("refused");
});
check("B's daemon cannot connect to the hub with A's token", socketOutcome === "refused", socketOutcome);
const wroteAsA = await fetch(`${E}/files`, {
  method: "PUT", headers: as("A"),
  body: JSON.stringify({ path: "owned/SKILL.md", hash: await sha256("o"), content: btoa("o"), editedAt: Date.now(), machine: "Z" }),
});
const owned = ((await (await fetch(`${E}/files?since=0`, { headers: as("A") })).json()).files as { path: string; updatedBy: string }[])
  .find((file) => file.path === "owned/SKILL.md");
check("an edit is recorded as the token's machine's, whatever the body says", wroteAsA.status === 200 && owned?.updatedBy === await idOf("A"), owned);
const copiedDaemon = await syncOnce({ endpoint: E, token: copied, machineKey: key("B"), exclude: [] }, folders.B, { cursor: 0, known: {} }, new Set(["foo"]))
  .then(() => undefined, (cause: unknown) => cause);
check("B's daemon learns the token is A's", copiedDaemon instanceof TokenOfAnotherMachine && copiedDaemon.tokenMachine === await idOf("A"), String(copiedDaemon));

// Skill refinement: a daemon's report is stored and passed to every open dashboard, kept while its machine is offline and
// sent to a page opened later; a limit set on the page reaches that machine's daemon and no other.
const reportsOf = (machine: string) => refinementReports.filter((report) => report.machineKey === key(machine));
const limitsTo = (ws: WebSocket) => {
  const received: any[] = [];
  ws.onmessage = (event) => { const message = JSON.parse(String(event.data)); if (message.type === "setLimit") received.push(message); };
  return received;
};
const daemonR = await daemon("R");
const daemonS = await daemon("S");
const limitsToR = limitsTo(daemonR);
const limitsToS = limitsTo(daemonS);
const figuresOfR = { name: "Skill refinement", hours: 24, steps: [] };
const pageData = { view: { at: 1, groups: [] }, runsNow: [], cpu: { limit: 4, use: null }, figures: { "Skill refinement": figuresOfR } };
daemonR.send(JSON.stringify({ type: "refinement", refinement: { state: "running", data: pageData } }));
daemonS.send(JSON.stringify({ type: "refinement", refinement: { state: "notRunning", reason: "this machine has no copy of the autonomous-skill-refinement skill" } }));
await Bun.sleep(500);
check("a running workflow's report reaches the dashboard as the daemon sent it",
  JSON.stringify(reportsOf("R").at(-1)?.refinement) === JSON.stringify({ state: "running", data: pageData }), reportsOf("R").at(-1));
check("a machine that runs no workflow says why", reportsOf("S").at(-1)?.refinement.reason === "this machine has no copy of the autonomous-skill-refinement skill", reportsOf("S").at(-1));
daemonR.send(JSON.stringify({ type: "refinement", refinement: { state: "running", data: { view: "not an object" } } }));
await Bun.sleep(500);
check("a report not in the dashboard's shape is dropped", reportsOf("R").length === 1, reportsOf("R").length);
const figuresRoute = (query: Record<string, string>, headers: Record<string, string>) => fetch(`${E}/dashboard/refinement-figures?${new URLSearchParams(query)}`, { headers });
const figuresRead = await figuresRoute({ machineKey: key("R"), workflow: "Skill refinement" }, { cookie });
check("an opened workflow's figures are served as its machine reported them", figuresRead.status === 200 && JSON.stringify(await figuresRead.json()) === JSON.stringify(figuresOfR), figuresRead.status);
check("a workflow the machine did not report has no figures", (await figuresRoute({ machineKey: key("R"), workflow: "toString" }, { cookie })).status === 404);
check("a machine whose workflow is not running has no figures", (await figuresRoute({ machineKey: key("S"), workflow: "Skill refinement" }, { cookie })).status === 404);
check("figures are served only to a signed-in page", (await figuresRoute({ machineKey: key("R"), workflow: "Skill refinement" }, {})).status === 401);
dashboard.send(JSON.stringify({ type: "setLimit", machineKey: key("R"), workflow: "Skill refinement", limit: "agents", value: 2 }));
await Bun.sleep(500);
check("a limit set on the page reaches that machine's daemon", JSON.stringify(limitsToR) === JSON.stringify([{ type: "setLimit", workflow: "Skill refinement", limit: "agents", value: 2 }]), limitsToR);
check("and no other machine's", limitsToS.length === 0, limitsToS);
daemonR.close();
await Bun.sleep(500);
const laterReports: any[] = [];
const laterPage = new WebSocket(`${E.replace("http", "ws")}/dashboard/live`, { headers: { cookie, origin: E } } as any);
laterPage.onmessage = (event) => { const message = JSON.parse(event.data as string); if (message.type === "refinement") laterReports.push(message); };
await new Promise((resolve) => (laterPage.onopen = resolve));
await Bun.sleep(500);
check("a page opened later gets each machine's last report, an offline machine's included",
  laterReports.map((report) => `${report.machineKey}:${report.refinement.state}`).sort().join(",") === [`${key("R")}:running`, `${key("S")}:notRunning`].sort().join(","), laterReports);
laterPage.close();
daemonS.close();

// Discord bot token: the hub passes it to that machine's daemon and keeps it nowhere; it refuses one for an offline machine,
// for a daemon too old to take one, and text that is no token. The daemon's report of its bot reaches the page, and lasts as
// long as its connection.
// Shaped to pass the check, not as a real token is: push protection refuses one that looks real.
const DISCORD_TOKEN = `not-a-real-bot-token.${"x".repeat(50)}`;
const notDelivered = () => snapshots.filter((message) => message.type === "discordBotTokenNotDelivered");
const setToken = async (machine: string, token: string) => {
  dashboard.send(JSON.stringify({ type: "setDiscordBotToken", machineKey: key(machine), token }));
  await Bun.sleep(500);
};
const daemonD = new WebSocket(`${E.replace("http", "ws")}/daemon`, {
  headers: { ...headers("D"), authorization: `Bearer ${issued}`, [DAEMON_VERSION_HEADER]: "0.30.0" },
} as never);
await new Promise((resolve, reject) => { daemonD.onopen = resolve; daemonD.onerror = reject; });
const tokensToD: any[] = [];
daemonD.onmessage = (event) => { const message = JSON.parse(String(event.data)); if (message.type === "setDiscordBotToken") tokensToD.push(message); };
await setToken("D", DISCORD_TOKEN);
check("a daemon that never said which bot it has gets no token, and the page says why", tokensToD.length === 0 && notDelivered().at(-1)?.reason.includes("before 0.25.0"), notDelivered().at(-1));
daemonD.send(JSON.stringify({ type: "discordBot", bot: { state: "none" } }));
await Bun.sleep(500);
check("a daemon with no bot shows none", JSON.stringify(machineView("D")?.discordBot) === JSON.stringify({ state: "none" }), machineView("D"));
await setToken("D", DISCORD_TOKEN);
check("a token set on the page reaches that machine's daemon as it was typed", JSON.stringify(tokensToD) === JSON.stringify([{ type: "setDiscordBotToken", token: DISCORD_TOKEN }]), tokensToD.length);
await setToken("Q", DISCORD_TOKEN);
check("one for an offline machine is refused, and the page says so", notDelivered().at(-1)?.machineKey === key("Q") && notDelivered().at(-1)?.reason.includes("offline"), notDelivered().at(-1));
await setToken("D", "not a token");
check("text that is no token never reaches the daemon", tokensToD.length === 1 && notDelivered().at(-1)?.reason.includes("not a Discord bot token"), notDelivered().at(-1));
daemonD.send(JSON.stringify({ type: "discordBot", bot: { state: "valid", name: "Jive", applicationId: "1535369508280078396" } }));
await Bun.sleep(500);
check("the bot the daemon reports is shown", JSON.stringify(machineView("D")?.discordBot) === JSON.stringify({ state: "valid", name: "Jive", applicationId: "1535369508280078396" }), machineView("D"));
daemonD.send(JSON.stringify({ type: "discordBot", bot: { state: "valid", name: "Jive", applicationId: "javascript:alert(1)" } }));
await Bun.sleep(500);
check("a report whose application id is no id is dropped", machineView("D")?.discordBot?.applicationId === "1535369508280078396", machineView("D"));

// DEV_TOKEN has no session row. Use a disposable session in the same local database as the signed-in daemon.
const slackSession = crypto.randomUUID();
const seeded = Bun.spawnSync(["bunx", "wrangler", "d1", "execute", "jive-skill-sync-db", "--local", "--persist-to", join(import.meta.dir, "../.e2e/state"),
  "--command", `INSERT INTO sessions VALUES ('${await sha256(slackSession)}', 0, ${Date.now() + 60_000})`], { cwd: join(import.meta.dir, "..") });
check("the local dashboard has a session for Slack setup", seeded.exitCode === 0);
const slackCookie = cookie.split("=")[0] + "=" + slackSession;
const setupPage = new WebSocket(`${E.replace("http", "ws")}/dashboard/live`, { headers: { cookie: slackCookie, origin: E } } as never);
const setupMessages: { type: string; machines?: { key: string; slackConnection?: string }[] }[] = [];
setupPage.onmessage = (event) => setupMessages.push(JSON.parse(String(event.data)));
await new Promise((resolve, reject) => { setupPage.onopen = resolve; setupPage.onerror = reject; });
const slackTokens = { botToken: "xoxb-" + "b".repeat(30), userToken: "xoxp-" + "p".repeat(30) };
const slackToD: string[] = [];
daemonD.addEventListener("message", (event) => {
  if (JSON.parse(String(event.data)).type === "setSlackTokens") slackToD.push(String(event.data));
});
daemonD.send(JSON.stringify({ type: "slackBot", bot: { state: "none" } }));
await Bun.sleep(500);
const slackConnection = setupMessages.filter((m) => m.type === "snapshot").at(-1)?.machines?.find((m) => m.key === key("D"))?.slackConnection;
const setSlack = JSON.stringify({ type: "setSlackTokens", machineKey: key("D"), slackConnection, ...slackTokens });
setupPage.send(setSlack);
await Bun.sleep(500);
check("the dashboard sends the Slack pair to the selected daemon", slackToD.length === 1 &&
  slackToD[0] === JSON.stringify({ type: "setSlackTokens", ...slackTokens }), slackToD.length);
daemonD.send(JSON.stringify({ type: "slackBot", bot: { state: "valid", name: "watch", teamId: "TONE", ...slackTokens } }));
await Bun.sleep(500);
check("both bot identities remain visible", machineView("D")?.slackBot?.teamId === "TONE" &&
  machineView("D")?.discordBot?.applicationId === "1535369508280078396", machineView("D")?.slackBot?.teamId);
await fetch(`${E}/logout`, { method: "POST", headers: { cookie: slackCookie }, redirect: "manual" });
setupPage.send(setSlack);
await Bun.sleep(500);
check("logging out prevents delivery over an open dashboard", slackToD.length === 1 &&
  setupMessages.at(-1)?.type === "slackTokensNotDelivered");
check("only the sender sees the refusal", !snapshots.some((m) => m.type === "slackTokensNotDelivered"));
const visible = JSON.stringify([snapshots, setupMessages]);
check("neither dashboard sees tokens or sign-in hashes", [...Object.values(slackTokens), slackSession, issued, await sha256(issued),
  await sha256(slackSession)].every((value) => !visible.includes(value)));
setupPage.close();
daemonD.close();
await Bun.sleep(500);
check("disconnecting clears the Slack identity", machineView("D")?.slackBot === null, machineView("D"));
check("an offline machine shows no bot", machineView("D")?.discordBot === null, machineView("D"));

dashboard.close();
console.log(failed === 0 ? "all passed" : `${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
