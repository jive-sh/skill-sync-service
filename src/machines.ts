import {
  isMachineId,
  isMachineKey,
  isRetiredMachineKey,
  jiveSignedMessage,
  MACHINE_ID_RULE,
  MACHINE_KEY_HEADER,
  MACHINE_MISMATCH_STATUS,
  MACHINE_NEEDS_ID_ERROR,
  machineSessionMessage,
  SESSION_ENDED_ERROR,
  UPGRADE_REQUIRED_ERROR,
  UPGRADE_REQUIRED_STATUS,
  type MachineMismatch,
  type MachineSession,
  type SessionChallenge,
} from "@jive-sh/skill-sync";
import { Option, Schema } from "effect";
import { Query } from "effect-qb";
import { batch, deviceTokens, firstRow, machineKeys, machines, machineSessions, rows, sessionChallenges } from "./database";
import { devTokenOf, type Env } from "./env";
import { randomToken, readDeviceToken } from "./session";
import { json, sha256Hex } from "./util";

/**
 * Machines: each is named by its key (`isMachineKey`), the public half of the computer's Jive machine key, which
 * jive-daemon keeps and signs with, and has one ID (`isMachineId`), its only name, which the dashboard renames. Every
 * table that stores a machine stores its key and references `machines(key)`, so a rename touches `machines` alone, and
 * the UNIQUE and CHECK on `machines.id` keep two machines from sharing an ID or any from holding an invalid one. A
 * machine with `needs_id` has a placeholder ID that nothing shows (migration 0003), and starts no session until it has
 * a real one.
 */

/** The key a machine had before it proved its real one: what migration 0002 gave every machine known by name. */
const LEGACY_KEY_PREFIX = "legacy:";
export const isLegacyKey = (key: string): boolean => key.startsWith(LEGACY_KEY_PREFIX);

/** How long a session challenge can be answered. */
const CHALLENGE_TTL_MS = 5 * 60_000;
/** How long an ended session is kept, so a request still carrying it is told it ended rather than signed out. */
const ENDED_SESSION_KEPT_MS = 24 * 60 * 60_000;

const RetiredKeySchema = Schema.Struct({ key: Schema.String, signature: Schema.String });
const MachineSessionRequestSchema = Schema.Struct({
  challenge: Schema.String,
  signature: Schema.String,
  retiredKey: Schema.OptionFromOptionalKey(Schema.Unknown),
});

/**
 * Whether `signature`, unpadded base64url of P-256 r‖s, is the Jive machine key `key`'s signature of `message`, as
 * jive-daemon makes it: over `jiveSignedMessage(message)`, never `message` itself. False for anything malformed.
 */
export async function verifyMachineSignature(input: { readonly key: string; readonly message: string; readonly signature: string }): Promise<boolean> {
  if (!isMachineKey(input.key) || !/^[A-Za-z0-9_-]{86}$/.test(input.signature)) return false;
  try {
    const key = await crypto.subtle.importKey("raw", fromBase64Url(input.key), { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
    return await crypto.subtle.verify(
      { name: "ECDSA", hash: "SHA-256" },
      key,
      fromBase64Url(input.signature),
      new TextEncoder().encode(jiveSignedMessage(input.message)),
    );
  } catch {
    return false;
  }
}

/** Whether `signature` is the retired Ed25519 key `key`'s signature of `message` itself (`MachineSessionRequest.retiredKey`). */
export async function verifyRetiredKeySignature(input: { readonly key: string; readonly message: string; readonly signature: string }): Promise<boolean> {
  if (!isRetiredMachineKey(input.key) || !/^[A-Za-z0-9_-]{86}$/.test(input.signature)) return false;
  try {
    const key = await crypto.subtle.importKey("raw", fromBase64Url(input.key), { name: "Ed25519" }, false, ["verify"]);
    return await crypto.subtle.verify({ name: "Ed25519" }, key, fromBase64Url(input.signature), new TextEncoder().encode(input.message));
  } catch {
    return false;
  }
}

function fromBase64Url(value: string): ArrayBuffer {
  const decoded = atob(value.replaceAll("-", "+").replaceAll("_", "/"));
  const bytes = new Uint8Array(new ArrayBuffer(decoded.length));
  for (let index = 0; index < decoded.length; index += 1) bytes[index] = decoded.charCodeAt(index);
  return bytes.buffer;
}

/** The machine's ID, or none for no such machine or one that has no ID yet (`needs_id`). */
export async function machineIdOf(env: Env, key: string): Promise<Option.Option<string>> {
  const maybeRow = await firstRow(
    env.DB,
    Query.select({ id: machines.id }).pipe(Query.from(machines), Query.where(Query.and(Query.eq(machines.key, key), Query.eq(machines.needs_id, 0)))),
  );
  return Option.map(maybeRow, (row) => row.id);
}

export async function machineKeyOf(env: Env, id: string): Promise<Option.Option<string>> {
  const maybeRow = await firstRow(
    env.DB,
    Query.select({ key: machines.key }).pipe(Query.from(machines), Query.where(Query.and(Query.eq(machines.id, id), Query.eq(machines.needs_id, 0)))),
  );
  return Option.map(maybeRow, (row) => row.key);
}

/** The device token the request carries, as its row: the token a sign-in gave, which only starts sessions. */
async function deviceTokenOf(request: Request, env: Env): Promise<Option.Option<{ readonly token_hash: string; readonly machine_key: string }>> {
  const maybePresented = readDeviceToken(request);
  if (Option.isNone(maybePresented) || maybePresented.value.length === 0) return Option.none();
  return await firstRow(
    env.DB,
    Query.select({ token_hash: deviceTokens.token_hash, machine_key: deviceTokens.machine_key }).pipe(
      Query.from(deviceTokens),
      Query.where(Query.eq(deviceTokens.token_hash, await sha256Hex(maybePresented.value))),
    ),
  );
}

/** The refusal of a token issued to another machine than the one whose key the request names. */
async function anotherMachine(env: Env, tokenKey: string): Promise<MachineMismatch> {
  const tokenMachine = Option.getOrElse(await machineIdOf(env, tokenKey), () => "a machine with no ID");
  return { error: `this token was issued to "${tokenMachine}", but the request comes from a computer with another Jive machine key`, tokenMachine };
}

/** `POST /cli/session-challenges`, with the device token: a challenge for the machine key to sign (`SessionChallenge`). */
export async function createSessionChallenge(request: Request, env: Env): Promise<Response> {
  const maybeDevice = await deviceTokenOf(request, env);
  if (Option.isNone(maybeDevice)) return json({ error: "unauthorized" }, 401);
  const challenge = randomToken();
  await rows(
    env.DB,
    Query.insert(sessionChallenges, {
      challenge_hash: await sha256Hex(challenge),
      token_hash: maybeDevice.value.token_hash,
      expires_at: Date.now() + CHALLENGE_TTL_MS,
    }),
  );
  const answer: SessionChallenge = { challenge };
  return json(answer);
}

/**
 * `POST /cli/sessions` (`MachineSessionRequest`), with the device token and the Jive machine key in `MACHINE_KEY_HEADER`:
 * the key's signature of a challenge this device token asked for starts a session. Starting one ends the device token's
 * others. A device token whose machine is still stored under an older key moves to the Jive key here, with one UPDATE
 * that ON UPDATE CASCADE carries to every table: a key from before machine keys (`legacy:`) on the device token alone,
 * as `POST /cli/machine-key` did, and the Ed25519 key of skill-sync 0.32 and 0.33 only with that key's own signature.
 */
export async function startMachineSession(request: Request, env: Env): Promise<Response> {
  const maybeDevice = await deviceTokenOf(request, env);
  if (Option.isNone(maybeDevice)) return json({ error: "unauthorized" }, 401);
  const device = maybeDevice.value;
  const maybeKey = Option.fromNullOr(request.headers.get(MACHINE_KEY_HEADER));
  if (Option.isNone(maybeKey) || !isMachineKey(maybeKey.value)) return json({ error: UPGRADE_REQUIRED_ERROR }, UPGRADE_REQUIRED_STATUS);
  const key = maybeKey.value;
  const rawBody: unknown = await request.json().catch(() => ({}));
  const maybeBody = Schema.decodeUnknownOption(MachineSessionRequestSchema)(rawBody);
  if (Option.isNone(maybeBody)) return json({ error: "challenge and signature are required" }, 400);
  const body = maybeBody.value;
  const now = Date.now();
  const maybeUsed = await firstRow(
    env.DB,
    Query.delete(sessionChallenges).pipe(
      Query.where(
        Query.and(Query.eq(sessionChallenges.challenge_hash, await sha256Hex(body.challenge)), Query.eq(sessionChallenges.token_hash, device.token_hash)),
      ),
      Query.returning({ expires_at: sessionChallenges.expires_at }),
    ),
  );
  if (Option.isNone(maybeUsed) || maybeUsed.value.expires_at < now) {
    return json({ error: "the challenge expired or was already used: start the session again" }, 400);
  }
  const message = machineSessionMessage(body.challenge);
  if (!(await verifyMachineSignature({ key, message, signature: body.signature }))) {
    return json({ error: "the signature is not this computer's Jive machine key's signature of the challenge" }, 400);
  }

  if (device.machine_key !== key) {
    const maybeRetired = Option.flatMap(body.retiredKey, Schema.decodeUnknownOption(RetiredKeySchema));
    const proven =
      isLegacyKey(device.machine_key) ||
      (Option.isSome(maybeRetired) &&
        maybeRetired.value.key === device.machine_key &&
        (await verifyRetiredKeySignature({ key: maybeRetired.value.key, message, signature: maybeRetired.value.signature })));
    if (!proven) return json(await anotherMachine(env, device.machine_key), MACHINE_MISMATCH_STATUS);
    const maybeHolder = await machineOf(env, key);
    if (Option.isSome(maybeHolder)) {
      return json(
        { error: `this computer's Jive machine key already signed in as "${maybeHolder.value.id}": run \`skill-sync logout\`, then \`skill-sync login\`` },
        409,
      );
    }
    await rows(env.DB, Query.update(machineKeys, { key }).pipe(Query.where(Query.eq(machineKeys.key, device.machine_key))));
  }

  const maybeMachine = await machineOf(env, key);
  if (Option.isNone(maybeMachine)) return json({ error: "unauthorized" }, 401);
  if (maybeMachine.value.needs_id !== 0) return json({ error: MACHINE_NEEDS_ID_ERROR }, 409);
  const sessionToken = randomToken();
  await batch(env.DB, [
    Query.delete(sessionChallenges).pipe(Query.where(Query.lt(sessionChallenges.expires_at, now))),
    Query.delete(machineSessions).pipe(
      Query.where(Query.and(Query.eq(machineSessions.token_hash, device.token_hash), Query.lt(machineSessions.ended_at, now - ENDED_SESSION_KEPT_MS))),
    ),
    Query.update(machineSessions, { ended_at: now }).pipe(
      Query.where(Query.and(Query.eq(machineSessions.token_hash, device.token_hash), Query.isNull(machineSessions.ended_at))),
    ),
    Query.insert(machineSessions, { session_hash: await sha256Hex(sessionToken), token_hash: device.token_hash, created_at: now }),
    Query.update(deviceTokens, { last_seen: now }).pipe(Query.where(Query.eq(deviceTokens.token_hash, device.token_hash))),
  ]);
  const session: MachineSession = { id: maybeMachine.value.id, sessionToken };
  return json(session);
}

/**
 * `DELETE /cli/token`, with the device token: revokes it, and every session it started (ON DELETE CASCADE). It names
 * no key, so a daemon whose machine key is unreachable can still sign out.
 */
export async function revokeDeviceToken(request: Request, env: Env): Promise<boolean> {
  const maybePresented = readDeviceToken(request);
  if (Option.isNone(maybePresented) || maybePresented.value.length === 0) return false;
  const revoked = await rows(
    env.DB,
    Query.delete(deviceTokens).pipe(
      Query.where(Query.eq(deviceTokens.token_hash, await sha256Hex(maybePresented.value))),
      Query.returning({ token_hash: deviceTokens.token_hash }),
    ),
  );
  return revoked.length > 0;
}

/** The machine stored under `key`, with or without an ID. */
async function machineOf(env: Env, key: string): Promise<Option.Option<{ readonly id: string; readonly needs_id: number }>> {
  return await firstRow(
    env.DB,
    Query.select({ id: machines.id, needs_id: machines.needs_id }).pipe(Query.from(machines), Query.where(Query.eq(machines.key, key))),
  );
}

export type MachineCaller =
  /** `deviceHash` is the SHA-256 of the device token that started the session: what MCP and comment routes are bound to. */
  | { readonly kind: "machine"; readonly machineKey: string; readonly deviceHash: string }
  | { readonly kind: "unauthorized" }
  /** A daemon from before Jive machine keys, or a session that ended: `error` says what to do. */
  | { readonly kind: "refused"; readonly status: number; readonly error: string }
  /** The token is valid but was issued to another machine than the one whose key the daemon holds. */
  | { readonly kind: "anotherMachine"; readonly refusal: MachineMismatch };

/**
 * The machine a session token belongs to. The machine comes from the session's device token, never from the request,
 * so one machine's session cannot speak for another. The daemon names its Jive machine key in `MACHINE_KEY_HEADER`;
 * when that is not the session's machine the request is refused and told whose token it is. A request without the
 * header, or with a key that is not a Jive machine key, comes from a daemon older than Jive machine keys, and is
 * refused with a message to upgrade. Only the local-development token takes the key from the header, since it belongs
 * to no machine.
 */
export async function authorizeMachine(request: Request, env: Env): Promise<MachineCaller> {
  const maybePresented = readDeviceToken(request);
  if (Option.isNone(maybePresented) || maybePresented.value.length === 0) return { kind: "unauthorized" };
  const presented = maybePresented.value;
  const maybePresentedKey = Option.fromNullOr(request.headers.get(MACHINE_KEY_HEADER));
  if (Option.isNone(maybePresentedKey) || !isMachineKey(maybePresentedKey.value)) {
    return { kind: "refused", status: UPGRADE_REQUIRED_STATUS, error: UPGRADE_REQUIRED_ERROR };
  }
  const presentedKey = maybePresentedKey.value;
  const presentedHash = await sha256Hex(presented);
  if (Option.contains(devTokenOf(env), presented)) {
    await rows(
      env.DB,
      Query.upsert(
        machines,
        {
          key: presentedKey,
          id: `dev-${(await sha256Hex(presentedKey)).slice(0, 12)}`,
          created_at: Date.now(),
        },
        ["key"],
      ),
    );
    return { kind: "machine", machineKey: presentedKey, deviceHash: presentedHash };
  }

  const maybeRow = await firstRow(
    env.DB,
    Query.select({
      ended_at: machineSessions.ended_at,
      token_hash: deviceTokens.token_hash,
      machine_key: deviceTokens.machine_key,
    }).pipe(
      Query.from(machineSessions),
      Query.innerJoin(deviceTokens, Query.eq(deviceTokens.token_hash, machineSessions.token_hash)),
      Query.where(Query.eq(machineSessions.session_hash, presentedHash)),
    ),
  );
  if (Option.isNone(maybeRow)) return { kind: "unauthorized" };
  const row = maybeRow.value;
  if (Option.isSome(Option.fromNullOr(row.ended_at))) return { kind: "refused", status: 401, error: SESSION_ENDED_ERROR };
  if (presentedKey !== row.machine_key) return { kind: "anotherMachine", refusal: await anotherMachine(env, row.machine_key) };

  // The dashboard shows last_seen only for a machine whose daemon is offline, and the hub stamps it when
  // a daemon disconnects; a daemon makes requests every minute or so, so writing each one is pointless.
  const now = Date.now();
  await rows(
    env.DB,
    Query.update(deviceTokens, { last_seen: now }).pipe(
      Query.where(
        Query.and(
          Query.eq(deviceTokens.token_hash, row.token_hash),
          Query.or(Query.isNull(deviceTokens.last_seen), Query.lt(deviceTokens.last_seen, now - LAST_SEEN_INTERVAL_MS)),
        ),
      ),
    ),
  );
  return { kind: "machine", machineKey: row.machine_key, deviceHash: row.token_hash };
}

/** How stale a token's last_seen may get while it is in use. */
const LAST_SEEN_INTERVAL_MS = 5 * 60_000;

/** Gives the machine `key` the ID `id`, or says why it keeps the one it has. A machine with no ID gets its first. */
export async function renameMachine(env: Env, input: { readonly key: string; readonly id: string }): Promise<{ readonly maybeRefused: Option.Option<string> }> {
  if (!isMachineId(input.id)) return { maybeRefused: Option.some(`"${input.id}" is not a machine ID: use ${MACHINE_ID_RULE}`) };
  try {
    const renamed = await rows(
      env.DB,
      Query.update(machines, { id: input.id, needs_id: 0 }).pipe(Query.where(Query.eq(machines.key, input.key)), Query.returning({ key: machines.key })),
    );
    return { maybeRefused: renamed.length === 0 ? Option.some("no such machine") : Option.none() };
  } catch (cause) {
    if (String(cause).includes("UNIQUE constraint failed: machines.id")) {
      return { maybeRefused: Option.some(`another machine is already called "${input.id}"`) };
    }
    throw cause;
  }
}
