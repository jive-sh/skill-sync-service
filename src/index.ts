import { MACHINE_MISMATCH_STATUS, type FoldersResponse } from "@jive-sh/skill-sync";
import { Option, Predicate, Schema } from "effect";
import { Query } from "effect-qb";
import { isClaimed, loginOptions, loginVerify, registerOptions, registerVerify } from "./auth";
import { batch, folders, rows, skills } from "./database";
import { devTokenOf, skillsRepositoryVarsOf, type Env } from "./env";
import { refinementFigures, type SnapshotTable } from "./hub";
import { authorizeMachine, createSessionChallenge, revokeDeviceToken, startMachineSession } from "./machines";
import { approvePage, dashboardPage, mcpPage, registerPage, signInPage } from "./pages";
import { prefsFor } from "./prefs";
import { devSessionCookie, endSession, hasSession } from "./session";
import { approveSignInRequest, claimSignInRequest, createSignInRequest, openSignInRequest } from "./sign-in-requests";
import { getSkillsRepository, getState, isRetiredFileRoute, reportHead, retiredFileRoute } from "./skills-repository";
import { json } from "./util";

export { Hub } from "./hub";

/**
 * The service behind skill-sync. Daemons sync skill files through the GitHub repository the deployment names
 * (`skills-repository.ts`), with git; this service holds no skill file and only tracks the repository's latest commit.
 *
 * MCP clients authenticate to the hub with separate scoped credentials. A browser proves a passkey, which opens a session for itself and
 * approves a machine's sign-in request; the machine's daemon claims its device token (`sign-in-requests.ts`), starts
 * a session with it by signing a challenge with its Jive machine key (`machines.ts`), and presents the session's token on
 * every other request. The daemon cannot do a passkey ceremony — it may have no browser, and nobody is
 * watching it — which is the whole reason the exchange exists. Live connections (daemons and dashboards) go to the `Hub` Durable Object.
 */

const FileHashSchema = Schema.Struct({ path: Schema.String, hash: Schema.String });
const FolderSkillSchema = Schema.Struct({
  name: Schema.String,
  files: Schema.Array(Schema.Union([Schema.String, FileHashSchema])),
});
const FolderEntrySchema = Schema.Struct({
  path: Schema.String,
  skills: Schema.Array(FolderSkillSchema),
});

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;
    const method = request.method;

    try {
      if (path === "/mcp" || path === "/dashboard/mcp" || path === "/dashboard/workflows") return hub(env).fetch(request);
      if (method === "POST" && /^\/comments\/[\w-]+$/.test(path)) {
        return hub(env).fetch(request);
      }
      // Answered to anyone, before any sign-in is checked: the answer reads and writes nothing, and says only where files sync now.
      if (isRetiredFileRoute(path)) return retiredFileRoute(getSkillsRepository(skillsRepositoryVarsOf(env)));
      // Passkey routes authenticate themselves and must come before the bearer check.
      if (method === "GET" && path === "/register") return registerPage(await isClaimed(env));
      if (method === "POST" && path === "/register/options") return await registerOptions(request, env);
      if (method === "POST" && path === "/register/verify") return await registerVerify(request, env);
      // A machine signing in: the daemon opens and claims a request; a passkey on any computer approves it.
      if (method === "POST" && path === "/cli/sign-in-requests") return await createSignInRequest(request, env);
      if (method === "POST" && path === "/cli/sign-in-requests/claim") return await claimSignInRequest(request, env);
      if (method === "GET" && path === "/approve") {
        const requestId = Option.getOrElse(Option.fromNullOr(url.searchParams.get("request")), () => "");
        const maybeOpen = await openSignInRequest(env, requestId);
        return approvePage({ requestId, maybeMachineId: Option.map(maybeOpen, (open) => open.machineId) });
      }
      // The Figma link `skill-sync figma-login` prints, and where Figma sends the browser back (`oauth/figma.ts`).
      if (method === "GET" && (path === "/figma/sign-in" || path === "/figma/callback")) return hub(env).fetch(request);
      if (method === "POST" && path === "/login/options") return await loginOptions(request, env);
      if (method === "POST" && path === "/login/verify") return await loginVerify(request, env);

      // Browser routes, authenticated by the session cookie.
      if (method === "GET" && path === "/mcp-clients") {
        return (await hasSession(request, env)) ? mcpPage() : Response.redirect(url.origin);
      }
      if (method === "GET" && path === "/") {
        return (await hasSession(request, env)) ? dashboardPage(env.CF_VERSION_METADATA.id) : signInPage();
      }
      if (method === "POST" && path === "/logout") {
        return new Response("", { status: 303, headers: { location: "/", "set-cookie": await endSession(request, env) } });
      }
      const maybeDevToken = devTokenOf(env);
      if (method === "POST" && path === "/dev/approve" && Option.isSome(maybeDevToken)) {
        // Local development only, as /dev/session: approves a sign-in request without a passkey, for the end-to-end test.
        if (!Option.contains(Option.fromNullOr(url.searchParams.get("token")), maybeDevToken.value)) return json({ error: "unauthorized" }, 401);
        const maybeMachine = await approveSignInRequest(
          env,
          Option.getOrElse(Option.fromNullOr(url.searchParams.get("request")), () => ""),
        );
        return Option.match(maybeMachine, {
          onNone: () => json({ error: "no open request" }, 410),
          onSome: (machine) => json({ ok: true, machine }),
        });
      }
      if (method === "GET" && path === "/dev/session" && Option.isSome(maybeDevToken)) {
        if (!Option.contains(Option.fromNullOr(url.searchParams.get("token")), maybeDevToken.value)) return json({ error: "unauthorized" }, 401);
        return new Response("", { status: 303, headers: { location: "/", "set-cookie": devSessionCookie(maybeDevToken.value) } });
      }
      if (method === "GET" && path === "/dashboard/live") {
        // The cookie is SameSite=Strict, but a WebSocket handshake is checked by Origin as well, because
        // that is the one header a hostile page cannot forge from a browser.
        if (!Option.contains(Option.fromNullOr(request.headers.get("origin")), url.origin)) return json({ error: "bad origin" }, 403);
        if (!(await hasSession(request, env))) return json({ error: "unauthorized" }, 401);
        return await toHub(env, request, "dashboard", Option.none());
      }
      if (method === "GET" && path === "/dashboard/refinement-figures") {
        if (!(await hasSession(request, env))) return json({ error: "unauthorized" }, 401);
        const maybeFigures = await refinementFigures(
          env,
          Option.getOrElse(Option.fromNullOr(url.searchParams.get("machine")), () => ""),
          Option.getOrElse(Option.fromNullOr(url.searchParams.get("workflow")), () => ""),
        );
        return Option.match(maybeFigures, {
          onNone: () => json({ error: "no figures reported for that machine and workflow" }, 404),
          onSome: (figures) => json(figures),
        });
      }

      // These take the device token, which does nothing else: it starts sessions, and signing out revokes it.
      if (method === "POST" && path === "/cli/session-challenges") return await createSessionChallenge(request, env);
      if (method === "POST" && path === "/cli/sessions") return await startMachineSession(request, env);
      if (method === "DELETE" && path === "/cli/token") return await revokeToken(request, env);
      const caller = await authorizeMachine(request, env);
      if (caller.kind === "unauthorized") return json({ error: "unauthorized" }, 401);
      if (caller.kind === "refused") return json({ error: caller.error }, caller.status);
      if (caller.kind === "anotherMachine") return json(caller.refusal, MACHINE_MISMATCH_STATUS);
      const { machineKey } = caller;
      // Only a signed-in daemon asks Figma for tokens through this service's app.
      if (method === "POST" && path === "/figma/token") return hub(env).fetch(request);

      if (method === "GET" && path === "/daemon") return await toHub(env, request, "daemon", Option.some({ machineKey, deviceHash: caller.deviceHash }));
      if (method === "POST" && path === "/folders") return await registerFolders(request, env, machineKey);
      if (path === "/skills-repository" || path === "/skills-repository/head") {
        const maybeRepository = getSkillsRepository(skillsRepositoryVarsOf(env));
        if (Option.isNone(maybeRepository)) return json({ error: "this deployment names no skills repository, so no skill files sync" }, 404);
        if (method === "GET" && path === "/skills-repository") return await getState(env.DB, maybeRepository.value);
        if (method === "PUT" && path === "/skills-repository/head") {
          return await reportHead({
            request,
            db: env.DB,
            repository: maybeRepository.value,
            machineKey,
            now: Date.now(),
            announceChanged: () => tellDaemonsChanged(env),
          });
        }
      }
      return json({ error: "not found" }, 404);
    } catch (cause) {
      return json({ error: cause instanceof Error ? cause.message : String(cause) }, 500);
    }
  },
};

/** One hub for the whole service: every machine and dashboard has to meet in the same place. */
const hub = (env: Env) => env.HUB.get(env.HUB.idFromName("global"));

/** Has the hub send `changed` to every connected daemon, so each syncs now rather than at its next poll. */
async function tellDaemonsChanged(env: Env): Promise<void> {
  await hub(env).fetch("https://hub/changed", { method: "POST" });
}

/** Tells the hub which tables a write changed, so open dashboards get a snapshot with the change. */
async function refreshDashboards(env: Env, tables: ReadonlyArray<SnapshotTable>): Promise<void> {
  await hub(env).fetch("https://hub/refresh", { method: "POST", body: JSON.stringify({ tables }) });
}

/**
 * Hands a WebSocket to the hub. A daemon's carries its machine and the hash of the device token its session started
 * from, which MCP and comment routes are bound to; both are set here, over anything the request sent.
 */
async function toHub(
  env: Env,
  request: Request,
  kind: "daemon" | "dashboard",
  maybeDaemon: Option.Option<{ readonly machineKey: string; readonly deviceHash: string }>,
): Promise<Response> {
  const maybeUpgrade = Option.map(Option.fromNullOr(request.headers.get("upgrade")), (value) => value.toLowerCase());
  if (!Option.contains(maybeUpgrade, "websocket")) return json({ error: "expected a WebSocket" }, 426);
  const headers = new Headers(request.headers);
  headers.set("x-hub-kind", kind);
  headers.delete("x-hub-machine-key");
  headers.delete("x-hub-device-hash");
  if (Option.isSome(maybeDaemon)) {
    headers.set("x-hub-machine-key", maybeDaemon.value.machineKey);
    headers.set("x-hub-device-hash", maybeDaemon.value.deviceHash);
  }
  return await hub(env).fetch(new Request("https://hub/connect", { headers }));
}

/**
 * Records the folders and skills a machine found and answers with what it should sync.
 *
 * A folder seen for the first time starts off: nothing syncs into a folder until you tick it, so a folder
 * detected by mistake is never written to. One that exists keeps its checkbox. The skills reported
 * replace what was recorded for this machine, by name, and are only shown on the dashboard: what syncs is
 * the skills repository's to say. The files each skill holds, which daemons still send, are not kept.
 *
 * The daemon is the source of truth for what a machine has. A folder or skill it no longer reports is
 * deleted, so nothing is kept for things that no longer exist, and a folder that comes back is treated as new.
 *
 * Daemons report every few minutes and almost always report what they did last time, so only the
 * difference is written: rows no longer reported are deleted and new ones inserted. A report that changes
 * nothing writes no rows and refreshes no dashboard.
 */
async function registerFolders(request: Request, env: Env, machineKey: string): Promise<Response> {
  const rawBody: unknown = await request.json();
  const rawFolders: unknown = Predicate.isObject(rawBody) ? rawBody["folders"] : [];
  const reportedFolders: Array<typeof FolderEntrySchema.Type> = Array.isArray(rawFolders)
    ? rawFolders.flatMap((entry) =>
        Option.match(Schema.decodeUnknownOption(FolderEntrySchema)(entry), {
          onNone: () => [],
          onSome: (decoded) => [decoded],
        }),
      )
    : [];
  const reportedPaths = new Set(reportedFolders.map((folder) => folder.path));
  const reportedSkills = new Set(reportedFolders.flatMap((folder) => folder.skills.map((skill) => skillKey(folder.path, skill.name))));
  const now = Date.now();

  // What the machine had is read first, so each row it no longer reports is deleted by its key. A list of every
  // reported row in one statement would pass D1's limit of 100 bound parameters on a machine with many skills.
  const [knownFolders, knownSkills] = await Promise.all([
    rows(env.DB, Query.select({ path: folders.path }).pipe(Query.from(folders), Query.where(Query.eq(folders.machine_key, machineKey)))),
    rows(env.DB, Query.select({ folder: skills.folder, skill: skills.skill }).pipe(Query.from(skills), Query.where(Query.eq(skills.machine_key, machineKey)))),
  ]);
  // Every write returns the rows it changed, so a report that changes nothing is seen to change nothing.
  const changed = await batch(env.DB, [
    ...knownFolders
      .filter((row) => !reportedPaths.has(row.path))
      .map((row) =>
        Query.delete(folders).pipe(
          Query.where(Query.and(Query.eq(folders.machine_key, machineKey), Query.eq(folders.path, row.path))),
          Query.returning({ path: folders.path }),
        ),
      ),
    ...knownSkills
      .filter((row) => !reportedSkills.has(skillKey(row.folder, row.skill)))
      .map((row) =>
        Query.delete(skills).pipe(
          Query.where(Query.and(Query.eq(skills.machine_key, machineKey), Query.eq(skills.folder, row.folder), Query.eq(skills.skill, row.skill))),
          Query.returning({ skill: skills.skill }),
        ),
      ),
    ...reportedFolders.flatMap((folder) => [
      Query.upsert(folders, { machine_key: machineKey, path: folder.path, enabled: 0, detected_at: now }, ["machine_key", "path"]).pipe(
        Query.returning({ path: folders.path }),
      ),
      ...folder.skills.map((skill) =>
        Query.upsert(skills, { machine_key: machineKey, folder: folder.path, skill: skill.name }, ["machine_key", "folder", "skill"]).pipe(
          Query.returning({ skill: skills.skill }),
        ),
      ),
    ]),
  ]);

  if (changed.some((count) => count > 0)) await refreshDashboards(env, ["folders", "skills"]);
  const response: FoldersResponse = { folders: await prefsFor(env, machineKey) };
  return json(response);
}

/** A folder and skill as one string, to compare a reported skill with a recorded one. */
const skillKey = (folder: string, skill: string): string => JSON.stringify([folder, skill]);

/**
 * Revokes the device token the caller presented, with every session it started (`revokeDeviceToken`).
 *
 * Deleting the local file is not revocation: a token copied off a machine before it was decommissioned
 * would otherwise keep working forever, and nothing here would ever notice.
 */
async function revokeToken(request: Request, env: Env): Promise<Response> {
  if (!(await revokeDeviceToken(request, env))) return json({ error: "unauthorized" }, 401);
  await refreshDashboards(env, ["device_tokens"]);
  return json({ ok: true });
}
