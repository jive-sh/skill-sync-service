import {
  isMachineId, isMachineKey, isRetiredMachineKey, jiveSignedMessage, MACHINE_ID_RULE, MACHINE_KEY_HEADER, MACHINE_MISMATCH_STATUS,
  MACHINE_NEEDS_ID_ERROR, machineSessionMessage, SESSION_ENDED_ERROR, UPGRADE_REQUIRED_ERROR, UPGRADE_REQUIRED_STATUS,
  type MachineMismatch, type MachineSession, type MachineSessionRequest, type SessionChallenge,
} from "@jive-sh/skill-sync";
import type { Env } from "./env";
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

/**
 * Whether `signature`, unpadded base64url of P-256 r‖s, is the Jive machine key `key`'s signature of `message`, as
 * jive-daemon makes it: over `jiveSignedMessage(message)`, never `message` itself. False for anything malformed.
 */
export async function verifyMachineSignature(input: { readonly key: string; readonly message: string; readonly signature: string }): Promise<boolean> {
  if (!isMachineKey(input.key) || !/^[A-Za-z0-9_-]{86}$/.test(input.signature)) return false;
  try {
    const key = await crypto.subtle.importKey("raw", fromBase64Url(input.key), { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
    return await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key, fromBase64Url(input.signature),
      new TextEncoder().encode(jiveSignedMessage(input.message)));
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

/** The machine's ID, or undefined for no such machine or one that has no ID yet (`needs_id`). */
export async function machineIdOf(env: Env, key: string): Promise<string | undefined> {
  const row = await env.DB.prepare("SELECT id FROM machines WHERE key = ? AND needs_id = 0").bind(key).first<{ id: string }>();
  return row?.id;
}

export async function machineKeyOf(env: Env, id: string): Promise<string | undefined> {
  const row = await env.DB.prepare("SELECT key FROM machines WHERE id = ? AND needs_id = 0").bind(id).first<{ key: string }>();
  return row?.key;
}

/** The device token the request carries, as its row: the token a sign-in gave, which only starts sessions. */
async function deviceTokenOf(request: Request, env: Env): Promise<{ readonly token_hash: string; readonly machine_key: string } | null> {
  const presented = readDeviceToken(request);
  if (!presented) return null;
  return await env.DB.prepare("SELECT token_hash, machine_key FROM device_tokens WHERE token_hash = ?")
    .bind(await sha256Hex(presented)).first<{ token_hash: string; machine_key: string }>();
}

/** The refusal of a token issued to another machine than the one whose key the request names. */
async function anotherMachine(env: Env, tokenKey: string): Promise<MachineMismatch> {
  const tokenMachine = await machineIdOf(env, tokenKey) ?? "a machine with no ID";
  return { error: `this token was issued to "${tokenMachine}", but the request comes from a computer with another Jive machine key`, tokenMachine };
}

/** `POST /cli/session-challenges`, with the device token: a challenge for the machine key to sign (`SessionChallenge`). */
export async function createSessionChallenge(request: Request, env: Env): Promise<Response> {
  const device = await deviceTokenOf(request, env);
  if (device === null) return json({ error: "unauthorized" }, 401);
  const challenge = randomToken();
  await env.DB.prepare("INSERT INTO session_challenges (challenge_hash, token_hash, expires_at) VALUES (?, ?, ?)")
    .bind(await sha256Hex(challenge), device.token_hash, Date.now() + CHALLENGE_TTL_MS).run();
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
  const device = await deviceTokenOf(request, env);
  if (device === null) return json({ error: "unauthorized" }, 401);
  const key = request.headers.get(MACHINE_KEY_HEADER);
  if (key === null || !isMachineKey(key)) return json({ error: UPGRADE_REQUIRED_ERROR }, UPGRADE_REQUIRED_STATUS);
  const body = await request.json().catch(() => ({})) as Partial<Record<keyof MachineSessionRequest, unknown>>;
  if (typeof body.challenge !== "string" || typeof body.signature !== "string") return json({ error: "challenge and signature are required" }, 400);
  const now = Date.now();
  const used = await env.DB.prepare("DELETE FROM session_challenges WHERE challenge_hash = ? AND token_hash = ? RETURNING expires_at")
    .bind(await sha256Hex(body.challenge), device.token_hash).first<{ expires_at: number }>();
  if (used === null || used.expires_at < now) return json({ error: "the challenge expired or was already used: start the session again" }, 400);
  const message = machineSessionMessage(body.challenge);
  if (!(await verifyMachineSignature({ key, message, signature: body.signature }))) {
    return json({ error: "the signature is not this computer's Jive machine key's signature of the challenge" }, 400);
  }

  if (device.machine_key !== key) {
    const retired = body.retiredKey as Partial<Record<"key" | "signature", unknown>> | undefined;
    const proven = isLegacyKey(device.machine_key) || (
      typeof retired?.key === "string" && typeof retired.signature === "string" && retired.key === device.machine_key
      && await verifyRetiredKeySignature({ key: retired.key, message, signature: retired.signature }));
    if (!proven) return json(await anotherMachine(env, device.machine_key), MACHINE_MISMATCH_STATUS);
    const holder = await env.DB.prepare("SELECT id FROM machines WHERE key = ?").bind(key).first<{ id: string }>();
    if (holder !== null) {
      return json({ error: `this computer's Jive machine key already signed in as "${holder.id}": run \`skill-sync logout\`, then \`skill-sync login\`` }, 409);
    }
    await env.DB.prepare("UPDATE machines SET key = ? WHERE key = ?").bind(key, device.machine_key).run();
  }

  const machine = await env.DB.prepare("SELECT id, needs_id FROM machines WHERE key = ?").bind(key).first<{ id: string; needs_id: number }>();
  if (machine === null) return json({ error: "unauthorized" }, 401);
  if (machine.needs_id !== 0) return json({ error: MACHINE_NEEDS_ID_ERROR }, 409);
  const sessionToken = randomToken();
  await env.DB.batch([
    env.DB.prepare("DELETE FROM session_challenges WHERE expires_at < ?").bind(now),
    env.DB.prepare("DELETE FROM machine_sessions WHERE token_hash = ? AND ended_at < ?").bind(device.token_hash, now - ENDED_SESSION_KEPT_MS),
    env.DB.prepare("UPDATE machine_sessions SET ended_at = ? WHERE token_hash = ? AND ended_at IS NULL").bind(now, device.token_hash),
    env.DB.prepare("INSERT INTO machine_sessions (session_hash, token_hash, created_at) VALUES (?, ?, ?)")
      .bind(await sha256Hex(sessionToken), device.token_hash, now),
    env.DB.prepare("UPDATE device_tokens SET last_seen = ? WHERE token_hash = ?").bind(now, device.token_hash),
  ]);
  const session: MachineSession = { id: machine.id, sessionToken };
  return json(session);
}

/**
 * `DELETE /cli/token`, with the device token: revokes it, and every session it started (ON DELETE CASCADE). It names
 * no key, so a daemon whose machine key is unreachable can still sign out.
 */
export async function revokeDeviceToken(request: Request, env: Env): Promise<boolean> {
  const presented = readDeviceToken(request);
  if (!presented) return false;
  const result = await env.DB.prepare("DELETE FROM device_tokens WHERE token_hash = ?").bind(await sha256Hex(presented)).run();
  return result.meta.changes > 0;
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
  const presented = readDeviceToken(request);
  if (!presented) return { kind: "unauthorized" };
  const presentedKey = request.headers.get(MACHINE_KEY_HEADER);
  if (presentedKey === null || !isMachineKey(presentedKey)) return { kind: "refused", status: UPGRADE_REQUIRED_STATUS, error: UPGRADE_REQUIRED_ERROR };
  const presentedHash = await sha256Hex(presented);
  if (env.DEV_TOKEN && presented === env.DEV_TOKEN) {
    await env.DB.prepare("INSERT INTO machines (key, id, created_at) VALUES (?, ?, ?) ON CONFLICT(key) DO NOTHING")
      .bind(presentedKey, `dev-${(await sha256Hex(presentedKey)).slice(0, 12)}`, Date.now()).run();
    return { kind: "machine", machineKey: presentedKey, deviceHash: presentedHash };
  }

  const row = await env.DB.prepare(`SELECT s.ended_at, d.token_hash, d.machine_key FROM machine_sessions s
                                    JOIN device_tokens d ON d.token_hash = s.token_hash WHERE s.session_hash = ?`)
    .bind(presentedHash).first<{ ended_at: number | null; token_hash: string; machine_key: string }>();
  if (row === null) return { kind: "unauthorized" };
  if (row.ended_at !== null) return { kind: "refused", status: 401, error: SESSION_ENDED_ERROR };
  if (presentedKey !== row.machine_key) return { kind: "anotherMachine", refusal: await anotherMachine(env, row.machine_key) };

  // The dashboard shows last_seen only for a machine whose daemon is offline, and the hub stamps it when
  // a daemon disconnects; a daemon makes requests every minute or so, so writing each one is pointless.
  await env.DB.prepare("UPDATE device_tokens SET last_seen = ?1 WHERE token_hash = ?2 AND (last_seen IS NULL OR last_seen < ?1 - ?3)")
    .bind(Date.now(), row.token_hash, LAST_SEEN_INTERVAL_MS).run();
  return { kind: "machine", machineKey: row.machine_key, deviceHash: row.token_hash };
}

/** How stale a token's last_seen may get while it is in use. */
const LAST_SEEN_INTERVAL_MS = 5 * 60_000;

/** Gives the machine `key` the ID `id`, or says why it keeps the one it has. A machine with no ID gets its first. */
export async function renameMachine(env: Env, input: { readonly key: string; readonly id: string }): Promise<{ readonly refused?: string }> {
  if (!isMachineId(input.id)) return { refused: `"${input.id}" is not a machine ID: use ${MACHINE_ID_RULE}` };
  try {
    const result = await env.DB.prepare("UPDATE machines SET id = ?, needs_id = 0 WHERE key = ?").bind(input.id, input.key).run();
    return result.meta.changes === 0 ? { refused: "no such machine" } : {};
  } catch (cause) {
    if (String(cause).includes("UNIQUE constraint failed: machines.id")) return { refused: `another machine is already called "${input.id}"` };
    throw cause;
  }
}
