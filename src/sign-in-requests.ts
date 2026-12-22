import {
  isMachineId, isMachineKey, isRetiredMachineKey, MACHINE_ID_RULE, MACHINE_NEEDS_ID_ERROR, signInClaimMessage, UPGRADE_REQUIRED_ERROR,
  type SignInClaim, type SignInClaimRequest, type SignInRequest, type SignInRequestCreated,
} from "@jive-sh/skill-sync";
import type { Env } from "./env";
import { verifyMachineSignature } from "./machines";
import { randomToken } from "./session";
import { json, sha256Hex } from "./util";

/**
 * Signing a machine in, from a browser on any computer.
 *
 * The daemon opens a request naming its machine key and the ID it asks for, and gets two values: a page address
 * carrying the request's id, and a claim secret it keeps in memory. A person opens the page, on this computer or their
 * phone, and approves with their passkey (`approveSignInRequest`, from `loginVerify`). The daemon claims the request
 * every few seconds with its secret, signed with its machine key; once approved, the claim adds the machine if its key
 * is new, mints its token and deletes the request, so a token is handed out once, and only to the process holding both
 * the secret and the key. The page never sees a token, and neither does anything that only knows the page's address.
 *
 * It is the flow `jive login` uses with `@jive-sh/server`. It replaces handing the token to a listener on the
 * machine's 127.0.0.1, which a browser on another computer cannot reach.
 */

/** Long enough to fetch a phone and approve; short enough that a request left open is soon useless. */
const REQUEST_TTL_MS = 10 * 60 * 1000;

export async function createSignInRequest(request: Request, env: Env): Promise<Response> {
  const body = await request.json().catch(() => ({})) as Partial<Record<keyof SignInRequest | "machine", unknown>>;
  if (body.key === undefined && body.machine !== undefined) return json({ error: UPGRADE_REQUIRED_ERROR }, 426);
  if (typeof body.key === "string" && isRetiredMachineKey(body.key)) return json({ error: UPGRADE_REQUIRED_ERROR }, 426);
  if (typeof body.key !== "string" || !isMachineKey(body.key)) return json({ error: "key must be this computer's Jive machine key, from jive-daemon" }, 400);
  const known = await env.DB.prepare("SELECT id, needs_id FROM machines WHERE key = ?").bind(body.key).first<{ id: string; needs_id: number }>();
  // A machine the service knows keeps its ID, and asking for one is refused: an ID changes only by a dashboard rename.
  // Any other machine, and one with no ID, must ask for a valid ID no machine has.
  let id: string;
  if (known !== null && known.needs_id === 0) {
    if (body.id !== undefined) {
      return json({ error: `this computer already has the ID "${known.id}": sign in without --id, and rename it on the dashboard` }, 409);
    }
    id = known.id;
  } else {
    if (body.id === undefined) return json({ error: MACHINE_NEEDS_ID_ERROR }, 400);
    if (typeof body.id !== "string" || !isMachineId(body.id)) return json({ error: `"${String(body.id)}" is not a machine ID: use ${MACHINE_ID_RULE}` }, 400);
    id = body.id;
    if (await env.DB.prepare("SELECT 1 FROM machines WHERE id = ? AND key <> ?").bind(id, body.key).first() !== null) {
      return json({ error: `the machine ID "${id}" is taken: sign in with \`skill-sync login --id <another ID>\`` }, 409);
    }
  }
  const requestId = randomToken();
  const claimSecret = randomToken();
  const now = Date.now();
  const expiresAt = now + REQUEST_TTL_MS;
  await env.DB.batch([
    env.DB.prepare("DELETE FROM sign_in_requests WHERE expires_at < ?").bind(now),
    env.DB.prepare("INSERT INTO sign_in_requests (request_id, claim_hash, machine_key, machine_id, expires_at) VALUES (?, ?, ?, ?, ?)")
      .bind(requestId, await sha256Hex(claimSecret), body.key, id, expiresAt),
  ]);
  const created: SignInRequestCreated = { url: `${new URL(request.url).origin}/approve?request=${requestId}`, claimSecret, expiresAt };
  return json(created);
}

/** The machine ID an open request would sign in, for the page that approves it; undefined once it expired or was claimed. */
export async function openSignInRequest(env: Env, requestId: string): Promise<{ readonly machineId: string } | undefined> {
  const row = await env.DB.prepare("SELECT machine_id FROM sign_in_requests WHERE request_id = ? AND expires_at > ?")
    .bind(requestId, Date.now()).first<{ machine_id: string }>();
  return row === null ? undefined : { machineId: row.machine_id };
}

/** Marks an open request approved, after a passkey check. Returns the machine ID it signs in, or undefined when it is not open. */
export async function approveSignInRequest(env: Env, requestId: string): Promise<string | undefined> {
  const row = await env.DB.prepare(`UPDATE sign_in_requests SET approved_at = ?1 WHERE request_id = ?2 AND expires_at > ?1
                                    RETURNING machine_id`).bind(Date.now(), requestId).first<{ machine_id: string }>();
  return row === null ? undefined : row.machine_id;
}

/**
 * The daemon's claim. The signature is checked before anything changes, so a claim secret alone, without the machine
 * key's private half, gets nothing. An approved request is deleted in the same statement that reads it, so two claims
 * racing cannot both get a token.
 */
export async function claimSignInRequest(request: Request, env: Env): Promise<Response> {
  const body = await request.json().catch(() => ({})) as Partial<Record<keyof SignInClaimRequest, unknown>>;
  if (typeof body.claimSecret !== "string") return json({ error: "claimSecret is required" }, 400);
  if (typeof body.signature !== "string") return json({ error: UPGRADE_REQUIRED_ERROR }, 426);
  const claimHash = await sha256Hex(body.claimSecret);
  const now = Date.now();
  const open = await env.DB.prepare("SELECT machine_key FROM sign_in_requests WHERE claim_hash = ? AND expires_at > ?")
    .bind(claimHash, now).first<{ machine_key: string }>();
  if (open === null) return json({ state: "expired" } satisfies SignInClaim);
  if (!(await verifyMachineSignature({ key: open.machine_key, message: signInClaimMessage(body.claimSecret), signature: body.signature }))) {
    return json({ state: "refused", reason: "the claim was not signed with the key the sign-in named" } satisfies SignInClaim);
  }
  const approved = await env.DB.prepare(`DELETE FROM sign_in_requests WHERE claim_hash = ? AND approved_at IS NOT NULL AND expires_at > ?
                                         RETURNING machine_key, machine_id`).bind(claimHash, now).first<{ machine_key: string; machine_id: string }>();
  if (approved === null) return json({ state: "pending" } satisfies SignInClaim);
  const token = randomToken();
  try {
    await env.DB.batch([
      // A new machine, or a known one with no ID, takes the ID it asked for; the UNIQUE on `machines.id` refuses it if
      // another machine took it meanwhile. A known machine with an ID keeps it. Two statements rather than an upsert:
      // a known machine's row repeats its own ID, which the UNIQUE on `id` could refuse before the upsert's key conflict.
      env.DB.prepare("INSERT INTO machines (key, id, created_at) SELECT ?1, ?2, ?3 WHERE NOT EXISTS (SELECT 1 FROM machines WHERE key = ?1)")
        .bind(approved.machine_key, approved.machine_id, now),
      env.DB.prepare("UPDATE machines SET id = ?, needs_id = 0 WHERE key = ? AND needs_id = 1").bind(approved.machine_id, approved.machine_key),
      env.DB.prepare("INSERT INTO device_tokens (token_hash, machine_key, created_at) VALUES (?, ?, ?)")
        .bind(await sha256Hex(token), approved.machine_key, now),
    ]);
  } catch (cause) {
    if (!String(cause).includes("UNIQUE constraint failed: machines.id")) throw cause;
    return json({ state: "refused", reason: `the machine ID "${approved.machine_id}" was taken while this sign-in waited: sign in with \`skill-sync login --id <another ID>\`` } satisfies SignInClaim);
  }
  const machine = await env.DB.prepare("SELECT id FROM machines WHERE key = ?").bind(approved.machine_key).first<{ id: string }>();
  const claim: SignInClaim = { state: "approved", token, id: machine?.id ?? approved.machine_id };
  return json(claim);
}
