import {
  invalidPathReason,
  isSkillName,
  MACHINE_MISMATCH_STATUS,
  skillOf,
  type FoldersRequest,
  type FoldersResponse,
  type ListFilesResponse,
} from "@jive-sh/skill-sync";
import { Option, Predicate, Schema } from "effect";
import { Function, Query, Table } from "effect-qb";
import { Query as SqliteQuery } from "effect-qb/sqlite";
import { isClaimed, loginOptions, loginVerify, registerOptions, registerVerify } from "./auth";
import { batch, files, firstRow, folders, machines, rows, skills, syncedSkills } from "./database";
import { devTokenOf, skillsRepositoryVarsOf, type Env } from "./env";
import { refinementFigures, type SnapshotTable } from "./hub";
import { authorizeMachine, createSessionChallenge, revokeDeviceToken, startMachineSession } from "./machines";
import { approvePage, dashboardPage, mcpPage, registerPage, signInPage } from "./pages";
import { prefsFor } from "./prefs";
import { devSessionCookie, endSession, hasSession } from "./session";
import { approveSignInRequest, claimSignInRequest, createSignInRequest, openSignInRequest } from "./sign-in-requests";
import { getSkillsRepository, getState, reportHead } from "./skills-repository";
import { json, sha256Bytes } from "./util";

export { Hub } from "./hub";

/**
 * The service behind skill-sync. While the deployment names a skills repository (`skills-repository.ts`), daemons sync
 * skill files through it with git, and this service only tracks its latest commit. Daemons that predate that, or a
 * deployment that names none, sync through the file index in D1 and file contents in R2 addressed by hash.
 *
 * MCP clients authenticate to the hub with separate scoped credentials. A browser proves a passkey, which opens a session for itself and
 * approves a machine's sign-in request; the machine's daemon claims its device token (`sign-in-requests.ts`), starts
 * a session with it by signing a challenge with its Jive machine key (`machines.ts`), and presents the session's token on
 * every other request. The daemon cannot do a passkey ceremony — it may have no browser, and nobody is
 * watching it — which is the whole reason the exchange exists. Live connections (daemons and dashboards) go to the `Hub` Durable Object.
 */

const FileHashFieldSchema = Schema.Struct({ hash: Schema.OptionFromNullOr(Schema.String) });
const encodeFileHash = Schema.encodeSync(FileHashFieldSchema);

const ConflictResponseSchema = Schema.Struct({
  error: Schema.String,
  currentHash: Schema.OptionFromNullOr(Schema.String),
  currentEditedAt: Schema.Finite,
});
const encodeConflict = Schema.encodeSync(ConflictResponseSchema);

const ClearDeletedAtSchema = Schema.Struct({ deleted_at: Schema.OptionFromNullOr(Schema.Number) });
const encodeClearDeletedAt = Schema.encodeSync(ClearDeletedAtSchema);

const FileHashSchema = Schema.Struct({ path: Schema.String, hash: Schema.String });
const FolderSkillSchema = Schema.Struct({
  name: Schema.String,
  files: Schema.Array(Schema.Union([Schema.String, FileHashSchema])),
});
const FolderEntrySchema = Schema.Struct({
  path: Schema.String,
  skills: Schema.Array(FolderSkillSchema),
});

const PutFileBodySchema = Schema.Struct({
  path: Schema.OptionFromOptionalKey(Schema.Unknown),
  hash: Schema.OptionFromOptionalKey(Schema.Unknown),
  content: Schema.OptionFromOptionalKey(Schema.Unknown),
  editedAt: Schema.OptionFromOptionalKey(Schema.Unknown),
  ifHash: Schema.OptionFromOptionalKey(Schema.Unknown),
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
        if (Option.isNone(maybeRepository)) return json({ error: "this deployment names no skills repository: files sync through this service" }, 404);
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
  const rawBody: unknown = await request.json();
  const rawFolders: unknown = Predicate.isObject(rawBody) ? rawBody["folders"] : [];
  const reportedFolders: Array<FoldersRequest["folders"][number]> = Array.isArray(rawFolders)
    ? rawFolders.flatMap((entry) =>
        Option.match(Schema.decodeUnknownOption(FolderEntrySchema)(entry), {
          onNone: () => [],
          onSome: (decoded) => [
            {
              path: decoded.path,
              skills: decoded.skills.map((skill) => ({
                name: skill.name,
                files: skill.files.map((file) => (typeof file === "string" ? { path: file, hash: "" } : file)),
              })),
            },
          ],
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
        Query.insert(skills, {
          machine_key: machineKey,
          folder: folder.path,
          skill: skill.name,
          files: JSON.stringify(skill.files),
        }).pipe(
          SqliteQuery.onConflict(["machine_key", "folder", "skill"], {
            update: { files: Query.excluded(skills.files) },
            where: Query.isDistinctFrom(skills.files, Query.excluded(skills.files)),
          }),
          Query.returning({ skill: skills.skill }),
        ),
      ),
    ]),
  ]);

  if (changed.some((count) => count > 0)) await refreshDashboards(env, ["folders", "skills"]);
  const response: FoldersResponse = { folders: await prefsFor(env, machineKey) };
  return json(response);
}

/** Everything after the caller's cursor, oldest first, so a partial apply can resume where it stopped. */
async function listFiles(url: URL, env: Env): Promise<Response> {
  const since = Number(Option.getOrElse(Option.fromNullOr(url.searchParams.get("since")), () => "0"));
  const changes = await rows(
    env.DB,
    Query.select({
      path: files.path,
      hash: files.hash,
      seq: files.seq,
      edited_at: files.edited_at,
      updated_by_id: machines.id,
      needs_id: machines.needs_id,
    }).pipe(
      Query.from(files),
      Query.innerJoin(machines, Query.eq(machines.key, files.updated_by_key)),
      Query.where(Query.gt(files.seq, Number.isFinite(since) ? since : 0)),
      Query.orderBy(files.seq, "asc"),
      Query.limit(500),
    ),
  );

  const maybeLast = Option.fromUndefinedOr(changes[changes.length - 1]);
  const body: ListFilesResponse = {
    cursor: Option.match(maybeLast, { onNone: () => since, onSome: (last) => last.seq }),
    files: changes.map((row) => ({
      path: row.path,
      ...encodeFileHash({ hash: Option.fromNullOr(row.hash) }),
      editedAt: row.edited_at,
      updatedBy: row.needs_id === 0 ? row.updated_by_id : "a machine with no ID",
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
  const maybeObject = Option.fromNullOr(await env.CONTENT.get(path.slice("/content/".length)));
  if (Option.isNone(maybeObject)) return json({ error: "no such content" }, 404);
  return new Response(maybeObject.value.body, { headers: { "content-type": "application/octet-stream" } });
}

/**
 * Legacy writes use edit times. Conditional writes compare the current hash instead. A refused write
 * returns 409 with the version currently held.
 */
async function putFile(request: Request, env: Env, machineKey: string): Promise<Response> {
  // The dashboard still uses the 0.7 client package, whose wire type predates the optional condition.
  const rawBody: unknown = await request.json();
  const body = Option.getOrElse(Schema.decodeUnknownOption(PutFileBodySchema)(rawBody), () => ({
    path: Option.none(),
    hash: Option.none(),
    content: Option.none(),
    editedAt: Option.none(),
    ifHash: Option.none(),
  }));
  if (Option.isNone(body.path) || typeof body.path.value !== "string") {
    return json({ error: "path is required" }, 400);
  }
  const path = body.path.value;
  if (Option.isNone(body.editedAt) || typeof body.editedAt.value !== "number" || !Number.isFinite(body.editedAt.value)) {
    return json({ error: "editedAt is required; upgrade skill-sync with `skill-sync upgrade`" }, 400);
  }
  const editedAt = body.editedAt.value;

  let maybeIfHashCheck: Option.Option<Option.Option<string>> = Option.none();
  if (Option.isSome(body.ifHash)) {
    const maybeRawIfHash = Option.fromNullOr(body.ifHash.value);
    if (Option.isSome(maybeRawIfHash)) {
      if (typeof maybeRawIfHash.value !== "string" || !/^[a-f0-9]{64}$/.test(maybeRawIfHash.value)) {
        return json({ error: "ifHash must be a SHA-256 hash or null" }, 400);
      }
      maybeIfHashCheck = Option.some(Option.some(maybeRawIfHash.value));
    } else {
      maybeIfHashCheck = Option.some(Option.none());
    }
  }

  const maybeBadPath = Option.fromUndefinedOr(invalidPathReason(path));
  if (Option.isSome(maybeBadPath)) return json({ error: `rejected path: ${maybeBadPath.value}` }, 400);

  const maybeHash = Option.filter(body.hash, (value): value is string => typeof value === "string");
  const maybeContent = Option.filter(body.content, (value): value is string => typeof value === "string");
  if (Option.isSome(maybeHash) && Option.isNone(maybeContent)) return json({ error: "content is required unless deleting" }, 400);

  if (Option.isSome(maybeHash) && Option.isSome(maybeContent)) {
    const bytes = Uint8Array.from(atob(maybeContent.value), (character) => character.charCodeAt(0));
    // Content is addressed by hash, so storing it under a hash it does not have would hand every other
    // machine the wrong bytes under a name they trust. Only the server can check this.
    if ((await sha256Bytes(bytes)) !== maybeHash.value) {
      return json({ error: "content does not match the hash it was sent under" }, 400);
    }
    await env.CONTENT.put(maybeHash.value, bytes);
  }

  if (Option.isSome(maybeIfHashCheck)) {
    return await putFileIfHash(env, machineKey, {
      path,
      maybeHash,
      maybeIfHash: maybeIfHashCheck.value,
      editedAt: Math.floor(editedAt),
    });
  }

  // The latest edit wins: the write lands only if it was edited later than the version held, decided in
  // one statement so two machines writing at once cannot both win. The counter lives in the table rather
  // than a separate row for the same reason.
  const written = await rows(
    env.DB,
    Query.insert(files, {
      path,
      ...encodeFileHash({ hash: maybeHash }),
      seq: nextSeq(),
      updated_at: Date.now(),
      updated_by_key: machineKey,
      edited_at: Math.floor(editedAt),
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
      Query.returning({ path: files.path }),
    ),
  );

  if (written.length === 0) {
    const maybeCurrent = await heldVersion(env, path);
    const maybeCurrentHash = Option.flatMap(maybeCurrent, (current) => Option.fromNullOr(current.hash));
    // Already the version held: nothing to change, and nothing for the sender to apply.
    if (Option.isNone(maybeCurrentHash) && Option.isNone(maybeHash)) return json({ ok: true, unchanged: true });
    if (Option.isSome(maybeCurrentHash) && Option.isSome(maybeHash) && maybeCurrentHash.value === maybeHash.value) {
      return json({ ok: true, unchanged: true });
    }
    return json(
      encodeConflict({
        error: "a later edit is held",
        currentHash: maybeCurrentHash,
        currentEditedAt: Option.match(maybeCurrent, { onNone: () => 0, onSome: (current) => current.edited_at }),
      }),
      409,
    );
  }

  await markSkill(env, skillOf(path));
  // Every connected daemon syncs now rather than at its next poll — including the writer's, whose other
  // folders need the change too.
  await tellDaemonsChanged(env);
  return json({ ok: true });
}

/**
 * A write that lands only on the version it names (`PutFileRequest.ifHash`), whatever the edit times, decided in one
 * statement so a write landing in between makes this one 409. It takes an edit time later than the version it replaces,
 * so every daemon pulls it.
 */
async function putFileIfHash(
  env: Env,
  machineKey: string,
  input: { readonly path: string; readonly maybeHash: Option.Option<string>; readonly maybeIfHash: Option.Option<string>; readonly editedAt: number },
): Promise<Response> {
  // The edit time the write takes, as MAX(sent, held + 1): the one sent, or one past the replaced version's when that is later.
  const heldPlusOne = Function.add(files.edited_at, 1);
  const editedAt = Query.case().when(Query.gt(heldPlusOne, input.editedAt), heldPlusOne).else(input.editedAt);
  const written = Option.isNone(input.maybeIfHash)
    ? await rows(
        env.DB,
        Query.insert(files, {
          path: input.path,
          ...encodeFileHash({ hash: input.maybeHash }),
          seq: nextSeq(),
          updated_at: Date.now(),
          updated_by_key: machineKey,
          edited_at: input.editedAt,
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
          Query.returning({ path: files.path }),
        ),
      )
    : await rows(
        env.DB,
        Query.update(files, {
          ...encodeFileHash({ hash: input.maybeHash }),
          seq: nextSeq(),
          updated_at: Date.now(),
          updated_by_key: machineKey,
          edited_at: editedAt,
        }).pipe(Query.where(Query.and(Query.eq(files.path, input.path), Query.eq(files.hash, input.maybeIfHash.value))), Query.returning({ path: files.path })),
      );
  if (written.length === 0) {
    const maybeCurrent = await heldVersion(env, input.path);
    const maybeCurrentHash = Option.flatMap(maybeCurrent, (current) => Option.fromNullOr(current.hash));
    return json(
      encodeConflict({
        error: "the file does not hold the version named",
        currentHash: maybeCurrentHash,
        currentEditedAt: Option.match(maybeCurrent, { onNone: () => 0, onSome: (current) => current.edited_at }),
      }),
      409,
    );
  }
  await markSkill(env, skillOf(input.path));
  await tellDaemonsChanged(env);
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
  const liveFile = Query.select({ path: files.path }).pipe(Query.from(files), Query.where(Query.and(Query.isNotNull(files.hash), ofSkill)));
  await batch(env.DB, [
    Query.update(syncedSkills, encodeClearDeletedAt({ deleted_at: Option.none() })).pipe(
      Query.where(Query.and(Query.eq(syncedSkills.skill, skill), Query.exists(liveFile))),
    ),
    Query.update(syncedSkills, { deleted_at: Function.coalesce(syncedSkills.deleted_at, Date.now()) }).pipe(
      Query.where(Query.and(Query.eq(syncedSkills.skill, skill), Query.not(Query.exists(liveFile)))),
    ),
  ]);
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
