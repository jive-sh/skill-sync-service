import {
  invalidPathReason, isSkillName, skillOf, type FoldersRequest, type FoldersResponse, type ListFilesResponse,
  type PutFileRequest, MACHINE_MISMATCH_STATUS,
} from "@jive-sh/skill-sync";
import { Option, Schema } from "effect";
import { Function, Query, Table } from "effect-qb";
import { Query as SqliteQuery } from "effect-qb/sqlite";
import { isClaimed, loginOptions, loginVerify, registerOptions, registerVerify } from "./auth";
import { batch, files, firstRow, folders, machines, rows, skills, syncedSkills } from "./database";
import type { Env } from "./env";
import { refinementFigures, type SnapshotTable } from "./hub";
import { authorizeMachine, createSessionChallenge, revokeDeviceToken, startMachineSession } from "./machines";
import { approvePage, dashboardPage, mcpPage, registerPage, signInPage } from "./pages";
import { prefsFor } from "./prefs";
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
      if (path === "/mcp" || path === "/dashboard/mcp" || path === "/dashboard/workflows") return hub(env).fetch(request);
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
      if (method === "POST" && path === "/dev/bucket-changes" && env.DEV_TOKEN) {
        // Local development only, as /dev/session: local Wrangler sends no R2 notifications, so the end-to-end test hands
        // the notifications R2 would send to what the Queue consumer runs.
        if (url.searchParams.get("token") !== env.DEV_TOKEN) return json({ error: "unauthorized" }, 401);
        for (const body of await request.json() as unknown[]) await recordBucketChange(env, body);
        return json({ ok: true });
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
        const figures = await refinementFigures(env, url.searchParams.get("machine") ?? "", url.searchParams.get("workflow") ?? "");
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

  /**
   * The skills bucket's change notifications (wrangler.jsonc `queues.consumers`). A message that fails is retried alone
   * until its last try, which logs that the change was not recorded.
   */
  async queue(batch: MessageBatch<unknown>, env: Env): Promise<void> {
    for (const message of batch.messages) {
      try {
        await recordBucketChange(env, message.body);
        message.ack();
      } catch (cause) {
        const reason = cause instanceof Error ? cause.message : String(cause);
        if (message.attempts < BUCKET_CHANGE_ATTEMPTS) {
          console.error(`skills bucket: message ${message.id} failed on attempt ${message.attempts} of ${BUCKET_CHANGE_ATTEMPTS} and is retried: ${reason}`);
          message.retry();
        } else {
          console.error(`skills bucket: the change to ${bucketChangeKey(message.body)} was not recorded: its notification failed all ${BUCKET_CHANGE_ATTEMPTS} attempts (${reason}). `
            + "Every computer keeps the version it has until that file changes again.");
          message.ack();
        }
      }
    }
  },
};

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
  const reportedFolders: FoldersRequest["folders"] = (Array.isArray(body.folders) ? body.folders : [])
    .filter((folder) => typeof folder?.path === "string" && Array.isArray(folder.skills));
  const reportedPaths = new Set(reportedFolders.map((folder) => folder.path));
  const reportedSkills = new Set(reportedFolders.flatMap((folder) => folder.skills.map((skill) => skillKey(folder.path, skill.name))));
  const now = Date.now();

  // What the machine had is read first, so each row it no longer reports is deleted by its key. A list of every
  // reported row in one statement would pass D1's limit of 100 bound parameters on a machine with many skills.
  const [knownFolders, knownSkills] = await Promise.all([
    rows(env.DB, Query.select({ path: folders.path }).pipe(Query.from(folders), Query.where(Query.eq(folders.machine_key, machineKey)))),
    rows(env.DB, Query.select({ folder: skills.folder, skill: skills.skill }).pipe(
      Query.from(skills), Query.where(Query.eq(skills.machine_key, machineKey)))),
  ]);
  // Every write returns the rows it changed, so a report that changes nothing is seen to change nothing.
  const changed = await batch(env.DB, [
    ...knownFolders.filter((row) => !reportedPaths.has(row.path)).map((row) => Query.delete(folders).pipe(
      Query.where(Query.and(Query.eq(folders.machine_key, machineKey), Query.eq(folders.path, row.path))),
      Query.returning({ path: folders.path }))),
    ...knownSkills.filter((row) => !reportedSkills.has(skillKey(row.folder, row.skill))).map((row) => Query.delete(skills).pipe(
      Query.where(Query.and(Query.eq(skills.machine_key, machineKey), Query.eq(skills.folder, row.folder), Query.eq(skills.skill, row.skill))),
      Query.returning({ skill: skills.skill }))),
    ...reportedFolders.flatMap((folder) => [
      Query.upsert(folders, { machine_key: machineKey, path: folder.path, enabled: 0, detected_at: now }, ["machine_key", "path"]).pipe(
        Query.returning({ path: folders.path })),
      ...folder.skills.map((skill) => Query.insert(skills, {
        machine_key: machineKey, folder: folder.path, skill: skill.name, files: JSON.stringify(skill.files),
      }).pipe(
        SqliteQuery.onConflict(["machine_key", "folder", "skill"], {
          update: { files: Query.excluded(skills.files) },
          where: Query.isDistinctFrom(skills.files, Query.excluded(skills.files)),
        }),
        Query.returning({ skill: skills.skill }))),
    ]),
  ]);

  if (changed.some((count) => count > 0)) await refreshDashboards(env, ["folders", "skills"]);
  const response: FoldersResponse = { folders: await prefsFor(env, machineKey) };
  return json(response);
}

/** Everything after the caller's cursor, oldest first, so a partial apply can resume where it stopped. */
async function listFiles(url: URL, env: Env): Promise<Response> {
  const since = Number(url.searchParams.get("since") ?? 0);
  const changes: ReadonlyArray<FileRow> = await rows(env.DB, Query.select({
    path: files.path, hash: files.hash, seq: files.seq, edited_at: files.edited_at,
    updated_by_id: Query.case().when(Query.eq(machines.needs_id, 0), machines.id).else("a machine with no ID"),
  }).pipe(
    Query.from(files),
    Query.innerJoin(machines, Query.eq(machines.key, files.updated_by_key)),
    Query.where(Query.gt(files.seq, Number.isFinite(since) ? since : 0)),
    Query.orderBy(files.seq, "asc"),
    Query.limit(500)));

  const body: ListFilesResponse = {
    cursor: changes.length > 0 ? changes[changes.length - 1]!.seq : since,
    files: changes.map((row) => ({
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
  return await putOnSyncedList(env, skill);
}

/** Asks the hub to put `skill` on the synced list (`Hub.setSkill`); answers with `AddSkillResponse`. */
const putOnSyncedList = (env: Env, skill: string): Promise<Response> =>
  hub(env).fetch("https://hub/add-skill", { method: "POST", body: JSON.stringify({ skill }) });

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

  if (!(await recordLaterEdit(env, { machineKey, path, hash, editedAt: Math.floor(editedAt) }))) {
    const current = await heldVersion(env, path);
    // Already the version held: nothing to change, and nothing for the sender to apply.
    if ((current?.hash ?? null) === hash) return json({ ok: true, unchanged: true });
    return json({ error: "a later edit is held", currentHash: current?.hash ?? null, currentEditedAt: current?.edited_at ?? 0 }, 409);
  }
  return json({ ok: true });
}

/**
 * Makes `hash` (null for a deletion) the version of `path` if it was edited later than the version held and differs from
 * it, then tells every daemon; returns whether it did. A daemon's push (`putFile`) and a change to the skills bucket
 * (`recordBucketObject`) both write the file list here, so the two cannot differ in what a change does.
 */
async function recordLaterEdit(env: Env, input: { readonly machineKey: string; readonly path: string; readonly hash: string | null; readonly editedAt: number }): Promise<boolean> {
  // The latest edit wins: the write lands only if it was edited later than the version held, decided in
  // one statement so two machines writing at once cannot both win. The counter lives in the table rather
  // than a separate row for the same reason.
  const written = await rows(env.DB, Query.insert(files, {
    path: input.path, hash: input.hash, seq: nextSeq(), updated_at: Date.now(), updated_by_key: input.machineKey, edited_at: input.editedAt,
  }).pipe(
    SqliteQuery.onConflict(["path"], {
      update: {
        hash: Query.excluded(files.hash),
        seq: nextSeq(),
        updated_at: Query.excluded(files.updated_at),
        updated_by_key: Query.excluded(files.updated_by_key),
        edited_at: Query.excluded(files.edited_at),
      },
      where: Query.and(Query.gt(Query.excluded(files.edited_at), files.edited_at), Query.isDistinctFrom(Query.excluded(files.hash), files.hash)),
    }),
    Query.returning({ path: files.path })));
  if (written.length === 0) return false;

  await markSkill(env, skillOf(input.path));
  // Every connected daemon syncs now rather than at its next poll — including the writer's, whose other
  // folders need the change too.
  await hub(env).fetch("https://hub/changed", { method: "POST" });
  return true;
}

/**
 * A write that lands only on the version it names (`PutFileRequest.ifHash`), whatever the edit times, decided in one
 * statement so a write landing in between makes this one 409. It takes an edit time later than the version it replaces,
 * so every daemon pulls it.
 */
async function putFileIfHash(env: Env, machineKey: string, input: { readonly path: string; readonly hash: string | null; readonly ifHash: string | null; readonly editedAt: number }): Promise<Response> {
  // The edit time the write takes, as MAX(sent, held + 1): the one sent, or one past the replaced version's when that is later.
  const heldPlusOne = Function.add(files.edited_at, 1);
  const editedAt = Query.case().when(Query.gt(heldPlusOne, input.editedAt), heldPlusOne).else(input.editedAt);
  const written = input.ifHash === null
    ? await rows(env.DB, Query.insert(files, {
      path: input.path, hash: input.hash, seq: nextSeq(), updated_at: Date.now(), updated_by_key: machineKey, edited_at: input.editedAt,
    }).pipe(
      SqliteQuery.onConflict(["path"], {
        update: {
          hash: Query.excluded(files.hash),
          seq: nextSeq(),
          updated_at: Query.excluded(files.updated_at),
          updated_by_key: Query.excluded(files.updated_by_key),
          edited_at: editedAt,
        },
        where: Query.isNull(files.hash),
      }),
      Query.returning({ path: files.path })))
    : await rows(env.DB, Query.update(files, {
      hash: input.hash, seq: nextSeq(), updated_at: Date.now(), updated_by_key: machineKey, edited_at: editedAt,
    }).pipe(
      Query.where(Query.and(Query.eq(files.path, input.path), Query.eq(files.hash, input.ifHash))),
      Query.returning({ path: files.path })));
  if (written.length === 0) {
    const current = await heldVersion(env, input.path);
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
  // A file is the skill's when its path is the skill's name or starts with it and a slash, as `skillOf` reads a path:
  // every path from "<skill>/" up to "<skill>0", since "0" is the character after "/".
  const ofSkill = Query.or(Query.eq(files.path, skill), Query.and(Query.gte(files.path, `${skill}/`), Query.lt(files.path, `${skill}0`)));
  await rows(env.DB, Query.update(syncedSkills, {
    deleted_at: Query.case()
      .when(Query.exists(Query.select({ path: files.path }).pipe(
        Query.from(files), Query.where(Query.and(Query.isNotNull(files.hash), ofSkill)))), null)
      .else(Function.coalesce(syncedSkills.deleted_at, Date.now())),
  }).pipe(Query.where(Query.eq(syncedSkills.skill, skill))));
  await refreshDashboards(env, ["files", "synced_skills"]);
}

/** The next value of the change counter `files.seq`, read in the statement that writes it so two writes never share one. */
const nextSeq = () => {
  const latest = Table.alias(files, "latest");
  return Function.add(Function.coalesce(Query.scalar(Query.select({ seq: Function.max(latest.seq) }).pipe(Query.from(latest))), 0), 1);
};

/** The version of `path` held now, for a write that was refused. */
const heldVersion = (env: Env, path: string) =>
  firstRow(env.DB, Query.select({ hash: files.hash, edited_at: files.edited_at }).pipe(Query.from(files), Query.where(Query.eq(files.path, path))));

/**
 * Changes made straight to the skills bucket (`SKILLS`) are recorded in the file list under this machine (migration 0005):
 * `files.updated_by_key` references `machines`, and `listFiles` joins on it. It has no device token, so it never signs in,
 * and no daemon can claim it: a Jive machine key is "B" and 86 base64url characters (`isMachineKey`).
 */
const SKILLS_BUCKET_MACHINE_KEY = "bucket:jive-skills";
/**
 * Tries of one change. They are an hour apart (wrangler.jsonc `retry_delay`), so the last is 23 hours after the first,
 * within the 24 hours Workers Free keeps a message.
 */
const BUCKET_CHANGE_ATTEMPTS = 24;

/** The part of an R2 event notification this reads (https://developers.cloudflare.com/r2/buckets/event-notifications/#message-format). */
const BucketChange = Schema.Struct({ object: Schema.Struct({ key: Schema.String }), eventTime: Schema.String });
const decodeBucketChange = Schema.decodeUnknownOption(BucketChange);

/**
 * Records one change notification from the skills bucket. Which object changed is all it takes from it: the object's
 * state now is what gets recorded (`recordBucketObject`), so a notification delivered twice, or after a later change to
 * the same key, records the newest state once.
 */
async function recordBucketChange(env: Env, body: unknown): Promise<void> {
  const maybeChange = decodeBucketChange(body);
  if (Option.isNone(maybeChange)) {
    console.error(`skills bucket: a notification with no object key or event time was dropped: ${JSON.stringify(body).slice(0, 500)}`);
    return;
  }
  const eventTime = Date.parse(maybeChange.value.eventTime);
  await recordBucketObject(env, maybeChange.value.object.key, Number.isFinite(eventTime) ? eventTime : Date.now());
}

/** The key a change notification names, for a log line; "an unreadable notification" when it names none. */
const bucketChangeKey = (body: unknown): string =>
  Option.match(decodeBucketChange(body), { onNone: () => "an unreadable notification", onSome: (change) => JSON.stringify(change.object.key) });

/**
 * Records `key`'s state in the skills bucket now as its version in the file list, through the same write as a daemon's push
 * (`recordLaterEdit`), with the object's upload time as its edit time: its bytes go to `CONTENT` under their SHA-256, where
 * daemons download content (`getContent`); a key with no object is recorded as deleted at `deletedAt`. A
 * `<skill>/SKILL.md` puts its skill on the synced list first, so each daemon is already syncing the skill when it is told
 * of the file.
 */
async function recordBucketObject(env: Env, key: string, deletedAt: number): Promise<void> {
  const badPath = invalidPathReason(key);
  if (badPath) {
    console.error(`skills bucket: ${JSON.stringify(key)} is not recorded: ${badPath}`);
    return;
  }
  const object = await env.SKILLS.get(key);
  if (object === null) {
    const written = await recordLaterEdit(env, { machineKey: SKILLS_BUCKET_MACHINE_KEY, path: key, hash: null, editedAt: deletedAt });
    console.log(`skills bucket: ${key} deleted, ${written ? "recorded" : "already recorded or a later edit is held"}`);
    return;
  }
  const bytes = new Uint8Array(await object.arrayBuffer());
  const hash = await sha256Bytes(bytes);
  await env.CONTENT.put(hash, bytes);
  const skill = skillOf(key);
  if (key === `${skill}/SKILL.md` && isSkillName(skill)) await putOnSyncedList(env, skill);
  const written = await recordLaterEdit(env, { machineKey: SKILLS_BUCKET_MACHINE_KEY, path: key, hash, editedAt: object.uploaded.getTime() });
  console.log(`skills bucket: ${key} at ${hash}, ${written ? "recorded" : "already recorded or a later edit is held"}`);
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
