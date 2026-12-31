import {
  isMachineId,
  isMachineKey,
  isRetiredMachineKey,
  MACHINE_ID_RULE,
  MACHINE_NEEDS_ID_ERROR,
  signInClaimMessage,
  UPGRADE_REQUIRED_ERROR,
  type SignInClaim,
  type SignInRequestCreated,
} from "@jive-sh/skill-sync";
import { Option, Schema } from "effect";
import { Query, Table } from "effect-qb";
import { batch, deviceTokens, firstRow, machines, signInRequests } from "./database";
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

const SignInBodySchema = Schema.Struct({
  key: Schema.OptionFromOptionalKey(Schema.Unknown),
  id: Schema.OptionFromOptionalKey(Schema.Unknown),
  machine: Schema.OptionFromOptionalKey(Schema.Unknown),
});

const ClaimBodySchema = Schema.Struct({
  claimSecret: Schema.OptionFromOptionalKey(Schema.Unknown),
  signature: Schema.OptionFromOptionalKey(Schema.Unknown),
});

export async function createSignInRequest(request: Request, env: Env): Promise<Response> {
  const rawBody: unknown = await request.json().catch(() => ({}));
  const body = Option.getOrElse(Schema.decodeUnknownOption(SignInBodySchema)(rawBody), () => ({
    key: Option.none(),
    id: Option.none(),
    machine: Option.none(),
  }));
  if (Option.isNone(body.key) && Option.isSome(body.machine)) return json({ error: UPGRADE_REQUIRED_ERROR }, 426);
  if (Option.isSome(body.key) && typeof body.key.value === "string" && isRetiredMachineKey(body.key.value)) {
    return json({ error: UPGRADE_REQUIRED_ERROR }, 426);
  }
  if (Option.isNone(body.key) || typeof body.key.value !== "string" || !isMachineKey(body.key.value)) {
    return json({ error: "key must be this computer's Jive machine key, from jive-daemon" }, 400);
  }
  const key = body.key.value;
  const maybeKnown = await firstRow(
    env.DB,
    Query.select({ id: machines.id, needs_id: machines.needs_id }).pipe(Query.from(machines), Query.where(Query.eq(machines.key, key))),
  );
  // A machine the service knows keeps its ID, and asking for one is refused: an ID changes only by a dashboard rename.
  // Any other machine, and one with no ID, must ask for a valid ID no machine has.
  let id: string;
  if (Option.isSome(maybeKnown) && maybeKnown.value.needs_id === 0) {
    if (Option.isSome(body.id)) {
      return json({ error: `this computer already has the ID "${maybeKnown.value.id}": sign in without --id, and rename it on the dashboard` }, 409);
    }
    id = maybeKnown.value.id;
  } else {
    if (Option.isNone(body.id)) return json({ error: MACHINE_NEEDS_ID_ERROR }, 400);
    if (typeof body.id.value !== "string" || !isMachineId(body.id.value)) {
      return json({ error: `"${String(body.id.value)}" is not a machine ID: use ${MACHINE_ID_RULE}` }, 400);
    }
    id = body.id.value;
    const maybeHolder = await firstRow(
      env.DB,
      Query.select({ key: machines.key }).pipe(
        Query.from(machines),
        Query.where(Query.and(Query.eq(machines.id, id), Query.neq(machines.key, key))),
        Query.limit(1),
      ),
    );
    if (Option.isSome(maybeHolder)) {
      return json({ error: `the machine ID "${id}" is taken: sign in with \`skill-sync login --id <another ID>\`` }, 409);
    }
  }
  const requestId = randomToken();
  const claimSecret = randomToken();
  const now = Date.now();
  const expiresAt = now + REQUEST_TTL_MS;
  await batch(env.DB, [
    Query.delete(signInRequests).pipe(Query.where(Query.lt(signInRequests.expires_at, now))),
    Query.insert(signInRequests, {
      request_id: requestId,
      claim_hash: await sha256Hex(claimSecret),
      machine_key: key,
      machine_id: id,
      expires_at: expiresAt,
    }),
  ]);
  const created: SignInRequestCreated = { url: `${new URL(request.url).origin}/approve?request=${requestId}`, claimSecret, expiresAt };
  return json(created);
}

/** The machine ID an open request would sign in, for the page that approves it; none once it expired or was claimed. */
export async function openSignInRequest(env: Env, requestId: string): Promise<Option.Option<{ readonly machineId: string }>> {
  const maybeRow = await firstRow(
    env.DB,
    Query.select({ machine_id: signInRequests.machine_id }).pipe(
      Query.from(signInRequests),
      Query.where(Query.and(Query.eq(signInRequests.request_id, requestId), Query.gt(signInRequests.expires_at, Date.now()))),
    ),
  );
  return Option.map(maybeRow, (row) => ({ machineId: row.machine_id }));
}

/** Marks an open request approved, after a passkey check. Returns the machine ID it signs in, or none when it is not open. */
export async function approveSignInRequest(env: Env, requestId: string): Promise<Option.Option<string>> {
  const now = Date.now();
  const maybeRow = await firstRow(
    env.DB,
    Query.update(signInRequests, { approved_at: now }).pipe(
      Query.where(Query.and(Query.eq(signInRequests.request_id, requestId), Query.gt(signInRequests.expires_at, now))),
      Query.returning({ machine_id: signInRequests.machine_id }),
    ),
  );
  return Option.map(maybeRow, (row) => row.machine_id);
}

/**
 * The daemon's claim. The signature is checked before anything changes, so a claim secret alone, without the machine
 * key's private half, gets nothing. An approved request is deleted in the same statement that reads it, so two claims
 * racing cannot both get a token.
 */
export async function claimSignInRequest(request: Request, env: Env): Promise<Response> {
  const rawBody: unknown = await request.json().catch(() => ({}));
  const body = Option.getOrElse(Schema.decodeUnknownOption(ClaimBodySchema)(rawBody), () => ({
    claimSecret: Option.none(),
    signature: Option.none(),
  }));
  if (Option.isNone(body.claimSecret) || typeof body.claimSecret.value !== "string") return json({ error: "claimSecret is required" }, 400);
  if (Option.isNone(body.signature) || typeof body.signature.value !== "string") return json({ error: UPGRADE_REQUIRED_ERROR }, 426);
  const claimSecret = body.claimSecret.value;
  const signature = body.signature.value;
  const claimHash = await sha256Hex(claimSecret);
  const now = Date.now();
  const maybeOpen = await firstRow(
    env.DB,
    Query.select({ machine_key: signInRequests.machine_key }).pipe(
      Query.from(signInRequests),
      Query.where(Query.and(Query.eq(signInRequests.claim_hash, claimHash), Query.gt(signInRequests.expires_at, now))),
    ),
  );
  if (Option.isNone(maybeOpen)) return json({ state: "expired" } satisfies SignInClaim);
  if (!(await verifyMachineSignature({ key: maybeOpen.value.machine_key, message: signInClaimMessage(claimSecret), signature }))) {
    return json({ state: "refused", reason: "the claim was not signed with the key the sign-in named" } satisfies SignInClaim);
  }
  const maybeApproved = await firstRow(
    env.DB,
    Query.delete(signInRequests).pipe(
      Query.where(
        Query.and(Query.eq(signInRequests.claim_hash, claimHash), Query.isNotNull(signInRequests.approved_at), Query.gt(signInRequests.expires_at, now)),
      ),
      Query.returning({ machine_key: signInRequests.machine_key, machine_id: signInRequests.machine_id }),
    ),
  );
  if (Option.isNone(maybeApproved)) return json({ state: "pending" } satisfies SignInClaim);
  const approved = maybeApproved.value;
  const token = randomToken();
  const existing = Table.alias(machines, "existing");
  try {
    await batch(env.DB, [
      // A new machine, or a known one with no ID, takes the ID it asked for; the UNIQUE on `machines.id` refuses it if
      // another machine took it meanwhile. A known machine with an ID keeps it. Two statements rather than an upsert:
      // a known machine's row repeats its own ID, which the UNIQUE on `id` could refuse before the upsert's key conflict.
      Query.insert(machines).pipe(
        Query.from(
          Query.select({
            key: Query.literal(approved.machine_key),
            id: Query.literal(approved.machine_id),
            created_at: Query.literal(now),
          }).pipe(
            Query.where(
              Query.not(
                Query.exists(Query.select({ key: existing.key }).pipe(Query.from(existing), Query.where(Query.eq(existing.key, approved.machine_key)))),
              ),
            ),
          ),
        ),
      ),
      Query.update(machines, { id: approved.machine_id, needs_id: 0 }).pipe(
        Query.where(Query.and(Query.eq(machines.key, approved.machine_key), Query.eq(machines.needs_id, 1))),
      ),
      Query.insert(deviceTokens, { token_hash: await sha256Hex(token), machine_key: approved.machine_key, created_at: now }),
    ]);
  } catch (cause) {
    if (!String(cause).includes("UNIQUE constraint failed: machines.id")) throw cause;
    return json({
      state: "refused",
      reason: `the machine ID "${approved.machine_id}" was taken while this sign-in waited: sign in with \`skill-sync login --id <another ID>\``,
    } satisfies SignInClaim);
  }
  const maybeMachine = await firstRow(
    env.DB,
    Query.select({ id: machines.id }).pipe(Query.from(machines), Query.where(Query.eq(machines.key, approved.machine_key))),
  );
  const claim: SignInClaim = {
    state: "approved",
    token,
    id: Option.getOrElse(
      Option.map(maybeMachine, (machine) => machine.id),
      () => approved.machine_id,
    ),
  };
  return json(claim);
}
