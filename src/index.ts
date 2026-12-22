import {
  invalidPathReason, isSkillName, skillOf, type FoldersRequest, type FoldersResponse, type ListFilesResponse,
  type PutFileRequest, MACHINE_MISMATCH_STATUS,
} from "@jive-sh/skill-sync";
import { loginOptions, loginVerify, registerOptions, registerVerify } from "./auth";
import type { Env } from "./env";
import { refinementFigures, type SnapshotTable } from "./hub";
import { authorizeMachine, createSessionChallenge, revokeDeviceToken, startMachineSession } from "./machines";
import { approvePage, dashboardPage, mcpPage, registerPage, signInPage } from "./pages";
import { prefsFor, SKILL_OF_PATH } from "./prefs";
import { devSessionCookie, endSession, hasSession } from "./session";
import { approveSignInRequest, claimSignInRequest, createSignInRequest, openSignInRequest } from "./sign-in-requests";
import { json, sha256Bytes } from "./util";

export { Hub } from "./hub";

/**
 * The service behind skill-sync: a file index in D1, file contents in R2 addressed by hash.
 *
 * MCP clients authenticate to the hub with separate scoped credentials. A browser proves a passkey, which opens a session for itself and
 * approves a machine's sign-in request; the machine's daemon claims its device token (`sign-in-requests.ts`), starts
 * a session with it by signing a challenge with its Jive machine key (`machines.ts`), and presents the session's token on
 * every other request. The daemon cannot do a passkey ceremony — it may have no browser, and nobody is
 * watching it — which is the whole reason the exchange exists. Live connections (daemons and dashboards) go to the `Hub` Durable Object.
 */

interface FileRow {
  readonly path: string;
  readonly hash: string | null;
  readonly seq: number;
  readonly edited_at: number;
  readonly updated_by_id: string;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;
    const method = request.method;

    try {
      if (path === "/mcp" || path === "/dashboard/mcp") return hub(env).fetch(request);
      if (method === "POST" && /^\/comments\/[\w-]+$/.test(path)) {
        return hub(env).fetch(request);
      }
      // Passkey routes authenticate themselves and must come before the bearer check.
      if (method === "GET" && path === "/register") return registerPage(await isClaimed(env));
      if (method === "POST" && path === "/register/options") return await registerOptions(request, env);
      if (method === "POST" && path === "/register/verify") return await registerVerify(request, env);
      // A machine signing in: the daemon opens and claims a request; a passkey on any computer approves it.
      if (method === "POST" && path === "/cli/sign-in-requests") return await createSignInRequest(request, env);
      if (method === "POST" && path === "/cli/sign-in-requests/claim") return await claimSignInRequest(request, env);
      if (method === "GET" && path === "/approve") {
        const requestId = url.searchParams.get("request") ?? "";
        return approvePage({ requestId, machineId: (await openSignInRequest(env, requestId))?.machineId ?? null });
      }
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
        return new Response(null, { status: 303, headers: { location: "/", "set-cookie": await endSession(request, env) } });
      }
      if (method === "POST" && path === "/dev/approve" && env.DEV_TOKEN) {
        // Local development only, as /dev/session: approves a sign-in request without a passkey, for the end-to-end test.
        if (url.searchParams.get("token") !== env.DEV_TOKEN) return json({ error: "unauthorized" }, 401);
        const machine = await approveSignInRequest(env, url.searchParams.get("request") ?? "");
        return machine === undefined ? json({ error: "no open request" }, 410) : json({ ok: true, machine });
      }
      if (method === "GET" && path === "/dev/session" && env.DEV_TOKEN) {
        if (url.searchParams.get("token") !== env.DEV_TOKEN) return json({ error: "unauthorized" }, 401);
        return new Response(null, { status: 303, headers: { location: "/", "set-cookie": devSessionCookie(env.DEV_TOKEN) } });
      }
      if (method === "GET" && path === "/dashboard/live") {
        // The cookie is SameSite=Strict, but a WebSocket handshake is checked by Origin as well, because
        // that is the one header a hostile page cannot forge from a browser.
        if (request.headers.get("origin") !== url.origin) return json({ error: "bad origin" }, 403);
        if (!(await hasSession(request, env))) return json({ error: "unauthorized" }, 401);
        return await toHub(env, request, "dashboard");
      }
      if (method === "GET" && path === "/dashboard/refinement-figures") {
        if (!(await hasSession(request, env))) return json({ error: "unauthorized" }, 401);
        const figures = await refinementFigures(env, url.searchParams.get("machineKey") ?? "", url.searchParams.get("workflow") ?? "");
        return figures === undefined ? json({ error: "no figures reported for that machine and workflow" }, 404) : json(figures);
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

      if (method === "GET" && path === "/daemon") return await toHub(env, request, "daemon", { machineKey, deviceHash: caller.deviceHash });
      if (method === "POST" && path === "/folders") return await registerFolders(request, env, machineKey);
      if (method === "GET" && path === "/files") return await listFiles(url, env);
      if (method === "GET" && path === "/skills") return await listSkills(env);
      if (method === "PUT" && path.startsWith("/skills/")) return await addSkill(path, env);
      if (method === "GET" && path.startsWith("/content/")) return await getContent(path, env);
      if (method === "PUT" && path === "/files") return await putFile(request, env, machineKey);
      return json({ error: "not found" }, 404);
    } catch (cause) {
      return json({ error: cause instanceof Error ? cause.message : String(cause) }, 500);
    }
  },
};

async function isClaimed(env: Env): Promise<boolean> {
  const row = await env.DB.prepare("SELECT COUNT(*) AS n FROM credentials").first<{ n: number }>();
  return (row?.n ?? 0) > 0;
}

/** One hub for the whole service: every machine and dashboard has to meet in the same place. */
const hub = (env: Env) => env.HUB.get(env.HUB.idFromName("global"));

/** Tells the hub which tables a write changed, so open dashboards get a snapshot with the change. */
async function refreshDashboards(env: Env, tables: ReadonlyArray<SnapshotTable>): Promise<void> {
  await hub(env).fetch("https://hub/refresh", { method: "POST", body: JSON.stringify({ tables }) });
}

/**
 * Hands a WebSocket to the hub. A daemon's carries its machine and the hash of the device token its session started
 * from, which MCP and comment routes are bound to; both are set here, over anything the request sent.
 */
async function toHub(env: Env, request: Request, kind: "daemon" | "dashboard", daemon?: { readonly machineKey: string; readonly deviceHash: string }): Promise<Response> {
  if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") return json({ error: "expected a WebSocket" }, 426);
  const headers = new Headers(request.headers);
  headers.set("x-hub-kind", kind);
  headers.delete("x-hub-machine-key");
  headers.delete("x-hub-device-hash");
  if (daemon !== undefined) {
    headers.set("x-hub-machine-key", daemon.machineKey);
    headers.set("x-hub-device-hash", daemon.deviceHash);
  }
  return await hub(env).fetch(new Request("https://hub/connect", { headers }));
}

/**
 * Records the folders and skills a machine found and answers with what it should sync.
 *
 * A folder seen for the first time starts off: nothing syncs into a folder until you tick it, so a folder
 * detected by mistake is never written to. One that exists keeps its checkbox. The skills reported
 * replace what was recorded for this machine, and are only shown on the dashboard: what syncs is the
 * synced list, the same for every folder.
 *
 * The daemon is the source of truth for what a machine has. A folder or skill it no longer reports is
 * deleted, so nothing is kept for things that no longer exist, and a folder that comes back is treated as new.
 *
 * Daemons report every few minutes and almost always report what they did last time, so only the
 * difference is written: rows no longer reported are deleted, new ones inserted, and a skill whose file
 * list changed updated. A report that changes nothing writes no rows and refreshes no dashboard.
 */
async function registerFolders(request: Request, env: Env, machineKey: string): Promise<Response> {
  const body = await request.json() as Partial<FoldersRequest>;
  const folders: FoldersRequest["folders"] = (Array.isArray(body.folders) ? body.folders : [])
    .filter((folder) => typeof folder?.path === "string" && Array.isArray(folder.skills));
  const reported = folders.flatMap((folder) => folder.skills.map((skill) => [folder.path, skill.name]));
  const now = Date.now();

  const results = await env.DB.batch([
    env.DB.prepare("DELETE FROM folders WHERE machine_key = ? AND path NOT IN (SELECT value FROM json_each(?))")
      .bind(machineKey, JSON.stringify(folders.map((folder) => folder.path))),
    // NOT IN builds the reported list once; a correlated NOT EXISTS walked it again for every row, reading rows × skills.
    env.DB.prepare(`DELETE FROM skills WHERE machine_key = ? AND (folder, skill) NOT IN (
                      SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]') FROM json_each(?))`)
      .bind(machineKey, JSON.stringify(reported)),
    ...folders.flatMap((folder) => [
      env.DB.prepare(`INSERT INTO folders (machine_key, path, enabled, detected_at) VALUES (?, ?, 0, ?)
                      ON CONFLICT(machine_key, path) DO NOTHING`).bind(machineKey, folder.path, now),
      ...folder.skills.map((skill) => env.DB.prepare(`INSERT INTO skills (machine_key, folder, skill, files) VALUES (?, ?, ?, ?)
                                                       ON CONFLICT(machine_key, folder, skill) DO UPDATE SET files = excluded.files
                                                       WHERE files IS NOT excluded.files`)
        .bind(machineKey, folder.path, skill.name, JSON.stringify(skill.files))),
    ]),
  ]);

  if (results.some((result) => result.meta.changes > 0)) await refreshDashboards(env, ["folders", "skills"]);
  const response: FoldersResponse = { folders: await prefsFor(env, machineKey) };
  return json(response);
}

/** Everything after the caller's cursor, oldest first, so a partial apply can resume where it stopped. */
async function listFiles(url: URL, env: Env): Promise<Response> {
  const since = Number(url.searchParams.get("since") ?? 0);
  const { results } = await env.DB
    .prepare(`SELECT files.path, files.hash, files.seq, files.edited_at,
                    CASE WHEN machines.needs_id = 0 THEN machines.id ELSE 'a machine with no ID' END AS updated_by_id
             FROM files JOIN machines ON machines.key = files.updated_by_key WHERE files.seq > ? ORDER BY files.seq ASC LIMIT 500`)
    .bind(Number.isFinite(since) ? since : 0).all<FileRow>();

  const rows = results ?? [];
  const body: ListFilesResponse = {
    cursor: rows.length > 0 ? rows[rows.length - 1]!.seq : since,
    files: rows.map((row) => ({
      path: row.path,
      hash: row.hash,
      editedAt: row.edited_at,
      updatedBy: row.updated_by_id,
    })),
  };
  return json(body);
}

/**
 * `PUT /skills/<name>`: puts a skill on the synced list, as ticking it on the dashboard does. For an agent
 * that has just written a skill, through `skill-sync add`. The daemon checks the skill's files before
 * asking; this only checks the name, since the files are not here yet.
 */
async function addSkill(path: string, env: Env): Promise<Response> {
  const skill = decodeURIComponent(path.slice("/skills/".length));
  if (!isSkillName(skill)) {
    return json({ error: `"${skill}" is not a skill name: lowercase letters and digits in hyphen-joined words, at most 64 characters` }, 400);
  }
  return await hub(env).fetch("https://hub/add-skill", { method: "POST", body: JSON.stringify({ skill }) });
}

/** The synced list with each skill's live file count and latest edit, for `skill-sync list`: the hub holds every table it needs. */
async function listSkills(env: Env): Promise<Response> {
  return await hub(env).fetch("https://hub/list-skills");
}

async function getContent(path: string, env: Env): Promise<Response> {
  const object = await env.CONTENT.get(path.slice("/content/".length));
  if (object === null) return json({ error: "no such content" }, 404);
  return new Response(object.body, { headers: { "content-type": "application/octet-stream" } });
}

/**
 * Legacy writes use edit times. Conditional writes compare the current hash instead. A refused write
 * returns 409 with the version currently held.
 */
async function putFile(request: Request, env: Env, machineKey: string): Promise<Response> {
  // The dashboard still uses the 0.7 client package, whose wire type predates the optional condition.
  const body = await request.json() as Partial<PutFileRequest> & { readonly ifHash?: unknown };
  const { path, editedAt, ifHash } = body;
  if (typeof path !== "string") {
    return json({ error: "path is required" }, 400);
  }
  if (typeof editedAt !== "number" || !Number.isFinite(editedAt)) {
    return json({ error: "editedAt is required; upgrade skill-sync with `skill-sync upgrade`" }, 400);
  }
  if (ifHash !== undefined && ifHash !== null && (typeof ifHash !== "string" || !/^[a-f0-9]{64}$/.test(ifHash))) {
    return json({ error: "ifHash must be a SHA-256 hash or null" }, 400);
  }

  const badPath = invalidPathReason(path);
  if (badPath) return json({ error: `rejected path: ${badPath}` }, 400);

  const hash = typeof body.hash === "string" ? body.hash : null;
  const content = typeof body.content === "string" ? body.content : null;
  if (hash !== null && content === null) return json({ error: "content is required unless deleting" }, 400);

  if (hash !== null && content !== null) {
    const bytes = Uint8Array.from(atob(content), (character) => character.charCodeAt(0));
    // Content is addressed by hash, so storing it under a hash it does not have would hand every other
    // machine the wrong bytes under a name they trust. Only the server can check this.
    if (await sha256Bytes(bytes) !== hash) {
      return json({ error: "content does not match the hash it was sent under" }, 400);
    }
    await env.CONTENT.put(hash, bytes);
  }

  if (ifHash !== undefined) return await putFileIfHash(env, machineKey, { path, hash, ifHash, editedAt: Math.floor(editedAt) });

  // The latest edit wins: the write lands only if it was edited later than the version held, decided in
  // one statement so two machines writing at once cannot both win. The counter lives in the table rather
  // than a separate row for the same reason.
  const result = await env.DB
    .prepare(`INSERT INTO files (path, hash, seq, updated_at, updated_by_key, edited_at)
              VALUES (?, ?, (SELECT IFNULL(MAX(seq), 0) + 1 FROM files), ?, ?, ?)
              ON CONFLICT(path) DO UPDATE SET
                hash = excluded.hash,
                seq = (SELECT IFNULL(MAX(seq), 0) + 1 FROM files),
                updated_at = excluded.updated_at,
                updated_by_key = excluded.updated_by_key,
                edited_at = excluded.edited_at
              WHERE excluded.edited_at > files.edited_at AND excluded.hash IS NOT files.hash`)
    .bind(path, hash, Date.now(), machineKey, Math.floor(editedAt)).run();

  if (result.meta.changes === 0) {
    const current = await env.DB.prepare("SELECT hash, edited_at FROM files WHERE path = ?")
      .bind(path).first<{ hash: string | null; edited_at: number }>();
    // Already the version held: nothing to change, and nothing for the sender to apply.
    if ((current?.hash ?? null) === hash) return json({ ok: true, unchanged: true });
    return json({ error: "a later edit is held", currentHash: current?.hash ?? null, currentEditedAt: current?.edited_at ?? 0 }, 409);
  }

  await markSkill(env, skillOf(path));
  // Every connected daemon syncs now rather than at its next poll — including the writer's, whose other
  // folders need the change too.
  await hub(env).fetch("https://hub/changed", { method: "POST" });
  return json({ ok: true });
}

/**
 * A write that lands only on the version it names (`PutFileRequest.ifHash`), whatever the edit times, decided in one
 * statement so a write landing in between makes this one 409. It takes an edit time later than the version it replaces,
 * so every daemon pulls it.
 */
async function putFileIfHash(env: Env, machineKey: string, input: { readonly path: string; readonly hash: string | null; readonly ifHash: string | null; readonly editedAt: number }): Promise<Response> {
  const result = input.ifHash === null
    ? await env.DB
      .prepare(`INSERT INTO files (path, hash, seq, updated_at, updated_by_key, edited_at)
                VALUES (?1, ?2, (SELECT IFNULL(MAX(seq), 0) + 1 FROM files), ?3, ?4, ?5)
                ON CONFLICT(path) DO UPDATE SET
                  hash = excluded.hash,
                  seq = (SELECT IFNULL(MAX(seq), 0) + 1 FROM files),
                  updated_at = excluded.updated_at,
                  updated_by_key = excluded.updated_by_key,
                  edited_at = MAX(excluded.edited_at, files.edited_at + 1)
                WHERE files.hash IS NULL`)
      .bind(input.path, input.hash, Date.now(), machineKey, input.editedAt).run()
    : await env.DB
      .prepare(`UPDATE files SET
                  hash = ?1,
                  seq = (SELECT IFNULL(MAX(seq), 0) + 1 FROM files),
                  updated_at = ?2,
                  updated_by_key = ?3,
                  edited_at = MAX(?4, edited_at + 1)
                WHERE path = ?5 AND hash = ?6`)
      .bind(input.hash, Date.now(), machineKey, input.editedAt, input.path, input.ifHash).run();
  if (result.meta.changes === 0) {
    const current = await env.DB.prepare("SELECT hash, edited_at FROM files WHERE path = ?")
      .bind(input.path).first<{ hash: string | null; edited_at: number }>();
    return json({ error: "the file does not hold the version named", currentHash: current?.hash ?? null, currentEditedAt: current?.edited_at ?? 0 }, 409);
  }
  await markSkill(env, skillOf(input.path));
  await hub(env).fetch("https://hub/changed", { method: "POST" });
  return json({ ok: true });
}

/**
 * A skill whose last file was deleted is deleted: it leaves the list the dashboard shows, while staying
 * in the table so every daemon keeps syncing it and deletes its own copy. A file written to it again
 * brings it back.
 */
async function markSkill(env: Env, skill: string): Promise<void> {
  await env.DB.prepare(
    `UPDATE synced_skills SET deleted_at = CASE
       WHEN EXISTS (SELECT 1 FROM files WHERE hash IS NOT NULL AND ${SKILL_OF_PATH} = ?1) THEN NULL
       ELSE COALESCE(deleted_at, ?2) END
     WHERE skill = ?1`,
  ).bind(skill, Date.now()).run();
  await refreshDashboards(env, ["files", "synced_skills"]);
}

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
