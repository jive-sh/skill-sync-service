import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  type AuthenticationResponseJSON,
  type RegistrationResponseJSON,
} from "@simplewebauthn/server";
import { Option, Schema } from "effect";
import { Query } from "effect-qb";
import { challenges, credentials, firstRow, rows } from "./database";
import type { Env } from "./env";
import { createSession } from "./session";
import { approveSignInRequest } from "./sign-in-requests";
import { json } from "./util";

/**
 * Passkey sign-in, with registration that closes behind itself.
 *
 * `/register` works only while the credentials table is empty. The first visit claims the service and
 * every later one is refused, so there is no bootstrap secret to store and nothing to remember to turn
 * off. Losing every passkey means clearing that table by hand, which is the correct amount of friction
 * for re-opening registration.
 *
 * The browser never receives a long-lived credential. It proves possession of the passkey, which approves a
 * machine's sign-in request; the daemon that opened the request claims the device token (`sign-in-requests.ts`); the passkey itself never leaves the
 * authenticator.
 */

const RP_NAME = "Jive";
/**
 * Every Jive capability authenticates with the user's global `jive.sh` passkey, so the relying party is
 * the registrable domain, not this service's hostname. A passkey bound to `skill-sync.jive.sh` would be
 * one more credential per service; bound to `jive.sh` it works on every `*.jive.sh` origin.
 */
const RP_ID = "jive.sh";
/** Five minutes is far longer than a ceremony takes and short enough that a captured one is useless. */
const CHALLENGE_TTL_MS = 5 * 60 * 1000;

const origin = (request: Request): string => new URL(request.url).origin;

const AttachmentSchema = Schema.Literals(["cross-platform", "platform"]);
const ClientExtensionResultsSchema = Schema.Struct({
  appid: Schema.OptionFromOptionalKey(Schema.Boolean),
  credProps: Schema.OptionFromOptionalKey(Schema.Struct({ rk: Schema.OptionFromOptionalKey(Schema.Boolean) })),
  hmacCreateSecret: Schema.OptionFromOptionalKey(Schema.Boolean),
});

const RegistrationPayloadSchema = Schema.Struct({
  challenge: Schema.String,
  response: Schema.Struct({
    id: Schema.String,
    rawId: Schema.String,
    type: Schema.Literal("public-key"),
    authenticatorAttachment: Schema.OptionFromOptionalKey(AttachmentSchema),
    clientExtensionResults: ClientExtensionResultsSchema,
    response: Schema.Struct({
      clientDataJSON: Schema.String,
      attestationObject: Schema.String,
      authenticatorData: Schema.OptionFromOptionalKey(Schema.String),
      transports: Schema.OptionFromOptionalKey(Schema.Array(Schema.String)),
      publicKeyAlgorithm: Schema.OptionFromOptionalKey(Schema.Finite),
      publicKey: Schema.OptionFromOptionalKey(Schema.String),
    }),
  }),
});

const AuthenticationPayloadSchema = Schema.Struct({
  challenge: Schema.String,
  request: Schema.OptionFromOptionalKey(Schema.String),
  response: Schema.Struct({
    id: Schema.String,
    rawId: Schema.String,
    type: Schema.Literal("public-key"),
    authenticatorAttachment: Schema.OptionFromOptionalKey(AttachmentSchema),
    clientExtensionResults: ClientExtensionResultsSchema,
    response: Schema.Struct({
      clientDataJSON: Schema.String,
      authenticatorData: Schema.String,
      signature: Schema.String,
      userHandle: Schema.OptionFromOptionalKey(Schema.OptionFromNullOr(Schema.String)),
    }),
  }),
});

function toClientExtensionResults(input: typeof ClientExtensionResultsSchema.Type): RegistrationResponseJSON["clientExtensionResults"] {
  return {
    ...Option.match(input.appid, { onNone: () => ({}), onSome: (appid) => ({ appid }) }),
    ...Option.match(input.credProps, {
      onNone: () => ({}),
      onSome: (credProps) => ({
        credProps: Option.match(credProps.rk, { onNone: () => ({}), onSome: (rk) => ({ rk }) }),
      }),
    }),
    ...Option.match(input.hmacCreateSecret, { onNone: () => ({}), onSome: (hmacCreateSecret) => ({ hmacCreateSecret }) }),
  };
}

function toRegistrationResponse(input: (typeof RegistrationPayloadSchema.Type)["response"]): RegistrationResponseJSON {
  return {
    id: input.id,
    rawId: input.rawId,
    type: input.type,
    ...Option.match(input.authenticatorAttachment, { onNone: () => ({}), onSome: (authenticatorAttachment) => ({ authenticatorAttachment }) }),
    clientExtensionResults: toClientExtensionResults(input.clientExtensionResults),
    response: {
      clientDataJSON: input.response.clientDataJSON,
      attestationObject: input.response.attestationObject,
      ...Option.match(input.response.authenticatorData, { onNone: () => ({}), onSome: (authenticatorData) => ({ authenticatorData }) }),
      ...Option.match(input.response.transports, { onNone: () => ({}), onSome: (transports) => ({ transports: [...transports] }) }),
      ...Option.match(input.response.publicKeyAlgorithm, { onNone: () => ({}), onSome: (publicKeyAlgorithm) => ({ publicKeyAlgorithm }) }),
      ...Option.match(input.response.publicKey, { onNone: () => ({}), onSome: (publicKey) => ({ publicKey }) }),
    },
  };
}

function toAuthenticationResponse(input: (typeof AuthenticationPayloadSchema.Type)["response"]): AuthenticationResponseJSON {
  const maybeUserHandle = Option.flatten(input.response.userHandle);
  return {
    id: input.id,
    rawId: input.rawId,
    type: input.type,
    ...Option.match(input.authenticatorAttachment, { onNone: () => ({}), onSome: (authenticatorAttachment) => ({ authenticatorAttachment }) }),
    clientExtensionResults: toClientExtensionResults(input.clientExtensionResults),
    response: {
      clientDataJSON: input.response.clientDataJSON,
      authenticatorData: input.response.authenticatorData,
      signature: input.response.signature,
      ...Option.match(maybeUserHandle, { onNone: () => ({}), onSome: (userHandle) => ({ userHandle }) }),
    },
  };
}

const ChallengeOnlySchema = Schema.Struct({ challenge: Schema.String });

/** Whether a passkey is registered: registration is open only until the first one is. */
export async function isClaimed(env: Env): Promise<boolean> {
  const maybeRow = await firstRow(env.DB, Query.select({ credential_id: credentials.credential_id }).pipe(Query.from(credentials), Query.limit(1)));
  return Option.isSome(maybeRow);
}

/** Stored so it can be checked once and then destroyed; a challenge that survives its use is replayable. */
async function rememberChallenge(env: Env, challenge: string, purpose: string): Promise<void> {
  await rows(env.DB, Query.insert(challenges, { challenge, purpose, expires_at: Date.now() + CHALLENGE_TTL_MS }));
}

async function consumeChallenge(env: Env, challenge: string, purpose: string): Promise<boolean> {
  const maybeRow = await firstRow(
    env.DB,
    Query.select({ expires_at: challenges.expires_at }).pipe(
      Query.from(challenges),
      Query.where(Query.and(Query.eq(challenges.challenge, challenge), Query.eq(challenges.purpose, purpose))),
    ),
  );
  await rows(env.DB, Query.delete(challenges).pipe(Query.where(Query.eq(challenges.challenge, challenge))));
  await rows(env.DB, Query.delete(challenges).pipe(Query.where(Query.lt(challenges.expires_at, Date.now()))));
  return Option.exists(maybeRow, (row) => row.expires_at > Date.now());
}

export async function registerOptions(_request: Request, env: Env): Promise<Response> {
  if (await isClaimed(env)) return json({ error: "registration is closed" }, 403);

  const options = await generateRegistrationOptions({
    rpName: RP_NAME,
    rpID: RP_ID,
    userName: "owner",
    userID: new Uint8Array(new TextEncoder().encode("owner")),
    attestationType: "none",
    // Required on both sides, not "preferred". The server verifies with requireUserVerification on by
    // default, so asking the browser for "preferred" let Chrome skip Touch ID and the check then failed
    // with "user could not be verified". The two must agree, and the stricter setting is the right one
    // for a credential that unlocks every machine's skills.
    authenticatorSelection: { residentKey: "preferred", userVerification: "required" },
  });
  await rememberChallenge(env, options.challenge, "register");
  return json(options);
}

export async function registerVerify(request: Request, env: Env): Promise<Response> {
  if (await isClaimed(env)) return json({ error: "registration is closed" }, 403);

  const rawBody: unknown = await request.json();
  const maybeChallenge = Schema.decodeUnknownOption(ChallengeOnlySchema)(rawBody);
  if (Option.isNone(maybeChallenge) || !(await consumeChallenge(env, maybeChallenge.value.challenge, "register"))) {
    return json({ error: "unknown or expired challenge" }, 400);
  }
  const maybePayload = Schema.decodeUnknownOption(RegistrationPayloadSchema)(rawBody);
  if (Option.isNone(maybePayload)) return json({ error: "not verified" }, 400);

  const verified = await verifyRegistrationResponse({
    response: toRegistrationResponse(maybePayload.value.response),
    expectedChallenge: maybePayload.value.challenge,
    expectedOrigin: origin(request),
    expectedRPID: RP_ID,
  });
  const maybeInfo = Option.fromUndefinedOr(verified.registrationInfo);
  if (!verified.verified || Option.isNone(maybeInfo)) return json({ error: "not verified" }, 400);

  const { credential } = maybeInfo.value;
  await rows(
    env.DB,
    Query.insert(credentials, {
      credential_id: credential.id,
      public_key: bytesToBase64(credential.publicKey),
      counter: credential.counter,
      created_at: Date.now(),
    }),
  );
  return json({ ok: true });
}

export async function loginOptions(_request: Request, env: Env): Promise<Response> {
  const results = await rows(env.DB, Query.select({ credential_id: credentials.credential_id }).pipe(Query.from(credentials)));
  const options = await generateAuthenticationOptions({
    rpID: RP_ID,
    allowCredentials: results.map((row) => ({ id: row.credential_id })),
    userVerification: "required",
  });
  await rememberChallenge(env, options.challenge, "login");
  return json(options);
}

/**
 * Verifies the assertion, opens a dashboard session in this browser, and, when it answers a machine's sign-in
 * request, approves that request. The machine's token goes only to the daemon that holds the request's claim
 * secret (`claimSignInRequest`), never to this page.
 */
export async function loginVerify(request: Request, env: Env): Promise<Response> {
  const rawBody: unknown = await request.json();
  const maybeChallenge = Schema.decodeUnknownOption(ChallengeOnlySchema)(rawBody);
  if (Option.isNone(maybeChallenge) || !(await consumeChallenge(env, maybeChallenge.value.challenge, "login"))) {
    return json({ error: "unknown or expired challenge" }, 400);
  }
  const maybePayload = Schema.decodeUnknownOption(AuthenticationPayloadSchema)(rawBody);
  if (Option.isNone(maybePayload)) return json({ error: "unknown credential" }, 400);

  const maybeStored = await firstRow(
    env.DB,
    Query.select({
      credential_id: credentials.credential_id,
      public_key: credentials.public_key,
      counter: credentials.counter,
    }).pipe(Query.from(credentials), Query.where(Query.eq(credentials.credential_id, maybePayload.value.response.id))),
  );
  if (Option.isNone(maybeStored)) return json({ error: "unknown credential" }, 400);

  const verified = await verifyAuthenticationResponse({
    response: toAuthenticationResponse(maybePayload.value.response),
    expectedChallenge: maybePayload.value.challenge,
    expectedOrigin: origin(request),
    expectedRPID: RP_ID,
    credential: {
      id: maybeStored.value.credential_id,
      publicKey: base64ToBytes(maybeStored.value.public_key),
      counter: maybeStored.value.counter,
    },
  });
  if (!verified.verified) return json({ error: "not verified" }, 400);

  // A counter that fails to advance is the signature of a cloned authenticator, so the new value is
  // recorded even though nothing here rejects on it yet.
  await rows(
    env.DB,
    Query.update(credentials, { counter: verified.authenticationInfo.newCounter }).pipe(
      Query.where(Query.eq(credentials.credential_id, maybeStored.value.credential_id)),
    ),
  );

  const session = await createSession(env);
  const headers = { "content-type": "application/json", "set-cookie": session };
  if (Option.isNone(maybePayload.value.request)) return new Response(JSON.stringify({ ok: true }), { headers });
  const maybeMachine = await approveSignInRequest(env, maybePayload.value.request.value);
  if (Option.isNone(maybeMachine)) {
    return new Response(JSON.stringify({ error: "this sign-in request has expired; run skill-sync login again" }), { status: 410, headers });
  }
  return new Response(JSON.stringify({ ok: true, machine: maybeMachine.value }), { headers });
}

function bytesToBase64(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes));
}

function base64ToBytes(value: string): Uint8Array<ArrayBuffer> {
  const decoded = atob(value);
  const bytes = new Uint8Array(new ArrayBuffer(decoded.length));
  for (let index = 0; index < decoded.length; index += 1) bytes[index] = decoded.charCodeAt(index);
  return bytes;
}
