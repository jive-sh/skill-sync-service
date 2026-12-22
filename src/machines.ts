import {
  isMachineId, isMachineKey, MACHINE_ID_RULE, MACHINE_KEY_HEADER, machineKeyMessage, UPGRADE_REQUIRED_ERROR, UPGRADE_REQUIRED_STATUS,
  type MachineKeyRegistered, type MachineKeyRegistration, type MachineMismatch,
} from "@jive-sh/skill-sync";
import type { Env } from "./env";
import { readDeviceToken } from "./session";
import { json, sha256Hex } from "./util";

/**
 * Machines: each is named by its key (`isMachineKey`), the public half of an Ed25519 key its daemon made, and has one
 * ID (`isMachineId`), its only name, which the dashboard renames. Every table that stores a machine stores its key and
 * references `machines(key)`, so a rename touches `machines` alone, and the UNIQUE and CHECK on `machines.id` keep two
 * machines from sharing an ID or any from holding an invalid one.
 */

/** The key a machine had before it proved its real one: what migration 0002 gave every machine known by name. */
const LEGACY_KEY_PREFIX = "legacy:";
export const isLegacyKey = (key: string): boolean => key.startsWith(LEGACY_KEY_PREFIX);

/** Whether `signature`, unpadded base64url, is `key`'s Ed25519 signature of `message`. False for anything malformed. */
export async function verifyMachineSignature(input: { readonly key: string; readonly message: string; readonly signature: string }): Promise<boolean> {
  if (!isMachineKey(input.key) || !/^[A-Za-z0-9_-]{86}$/.test(input.signature)) return false;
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

export async function machineIdOf(env: Env, key: string): Promise<string | undefined> {
  const row = await env.DB.prepare("SELECT id FROM machines WHERE key = ?").bind(key).first<{ id: string }>();
  return row?.id;
}

export async function machineKeyOf(env: Env, id: string): Promise<string | undefined> {
  const row = await env.DB.prepare("SELECT key FROM machines WHERE id = ?").bind(id).first<{ key: string }>();
  return row?.key;
}

/**
 * `POST /cli/machine-key` (`MachineKeyRegistration`), with the machine's token. A token issued before machines had
 * keys belongs to `legacy:<old name>`; with the key's signature over the token, that machine takes the key, and every
 * row stored under the old one follows it (ON UPDATE CASCADE). A token already bound to the key is confirmed, so the
 * daemon sends this at the start of every session. Either way the answer is the machine's ID.
 */
export async function registerMachineKey(request: Request, env: Env): Promise<Response> {
  const token = readDeviceToken(request);
  if (!token) return json({ error: "unauthorized" }, 401);
  const row = await env.DB.prepare("SELECT machine_key FROM device_tokens WHERE token_hash = ?")
    .bind(await sha256Hex(token)).first<{ machine_key: string }>();
  if (row === null) return json({ error: "unauthorized" }, 401);
  const body = await request.json().catch(() => ({})) as Partial<Record<keyof MachineKeyRegistration, unknown>>;
  if (typeof body.key !== "string" || typeof body.signature !== "string") return json({ error: "key and signature are required" }, 400);
  if (!(await verifyMachineSignature({ key: body.key, message: machineKeyMessage(token), signature: body.signature }))) {
    return json({ error: "the signature is not the key's signature of this token" }, 400);
  }
  if (row.machine_key !== body.key) {
    if (!isLegacyKey(row.machine_key)) {
      return json({ error: `this token belongs to the machine "${await machineIdOf(env, row.machine_key)}", whose key is another` }, 403);
    }
    if (await machineIdOf(env, body.key) !== undefined) {
      return json({ error: "this key already signed in as another machine: run `skill-sync logout`, then `skill-sync login`" }, 409);
    }
    await env.DB.prepare("UPDATE machines SET key = ? WHERE key = ?").bind(body.key, row.machine_key).run();
  }
  const id = await machineIdOf(env, body.key);
  if (id === undefined) return json({ error: "this token's machine no longer exists" }, 401);
  const registered: MachineKeyRegistered = { id };
  return json(registered);
}

export type MachineCaller =
  | { readonly kind: "machine"; readonly machineKey: string }
  | { readonly kind: "unauthorized" }
  /** A daemon from before machine keys, or a token not yet bound to its machine's key: `error` says what to do. */
  | { readonly kind: "refused"; readonly status: number; readonly error: string }
  /** The token is valid but was issued to another machine than the one whose key the daemon holds. */
  | { readonly kind: "anotherMachine"; readonly refusal: MachineMismatch };

/**
 * The machine a bearer token belongs to. The machine comes from the token's own row, never from the request,
 * so one machine's token cannot speak for another. The daemon names its machine key in `MACHINE_KEY_HEADER`;
 * when that is not the token's machine (a token file copied from another computer) the request is refused and
 * told whose token it is, rather than served as the token's machine, which would let one computer silently
 * overwrite another's folders and readings. A request without the header comes from a daemon that predates
 * machine keys, and is refused with a message to upgrade. Only the local-development token takes the key from
 * the header, since it belongs to no machine.
 */
export async function authorizeMachine(request: Request, env: Env): Promise<MachineCaller> {
  const presented = readDeviceToken(request);
  if (!presented) return { kind: "unauthorized" };
  const presentedKey = request.headers.get(MACHINE_KEY_HEADER);
  if (presentedKey === null) return { kind: "refused", status: UPGRADE_REQUIRED_STATUS, error: UPGRADE_REQUIRED_ERROR };
  if (env.DEV_TOKEN && presented === env.DEV_TOKEN) {
    await env.DB.prepare("INSERT INTO machines (key, id, created_at) VALUES (?, ?, ?) ON CONFLICT(key) DO NOTHING")
      .bind(presentedKey, `dev-${(await sha256Hex(presentedKey)).slice(0, 12)}`, Date.now()).run();
    return { kind: "machine", machineKey: presentedKey };
  }

  const row = await env.DB.prepare("SELECT token_hash, machine_key FROM device_tokens WHERE token_hash = ?")
    .bind(await sha256Hex(presented)).first<{ token_hash: string; machine_key: string }>();
  if (row === null) return { kind: "unauthorized" };
  if (isLegacyKey(row.machine_key)) {
    return { kind: "refused", status: 409, error: "this token predates machine keys: the daemon binds it to its key with POST /cli/machine-key first" };
  }
  if (presentedKey !== row.machine_key) {
    const tokenMachine = await machineIdOf(env, row.machine_key) ?? row.machine_key;
    return {
      kind: "anotherMachine",
      refusal: { error: `this token was issued to "${tokenMachine}", but the request comes from a machine with another key`, tokenMachine },
    };
  }

  // The dashboard shows last_seen only for a machine whose daemon is offline, and the hub stamps it when
  // a daemon disconnects; a daemon makes requests every minute or so, so writing each one is pointless.
  await env.DB.prepare("UPDATE device_tokens SET last_seen = ?1 WHERE token_hash = ?2 AND (last_seen IS NULL OR last_seen < ?1 - ?3)")
    .bind(Date.now(), row.token_hash, LAST_SEEN_INTERVAL_MS).run();
  return { kind: "machine", machineKey: row.machine_key };
}

/** How stale a token's last_seen may get while it is in use. */
const LAST_SEEN_INTERVAL_MS = 5 * 60_000;

/** Gives the machine `key` the ID `id`, or says why it keeps the one it has. */
export async function renameMachine(env: Env, input: { readonly key: string; readonly id: string }): Promise<{ readonly refused?: string }> {
  if (!isMachineId(input.id)) return { refused: `"${input.id}" is not a machine ID: use ${MACHINE_ID_RULE}` };
  try {
    const result = await env.DB.prepare("UPDATE machines SET id = ? WHERE key = ?").bind(input.id, input.key).run();
    return result.meta.changes === 0 ? { refused: "no such machine" } : {};
  } catch (cause) {
    if (String(cause).includes("UNIQUE constraint failed: machines.id")) return { refused: `another machine is already called "${input.id}"` };
    throw cause;
  }
}
