import { Option } from "effect";
import { Query } from "effect-qb";
import { firstRow, rows, sessions } from "./database";
import { devTokenOf, type Env } from "./env";
import { sha256Hex } from "./util";

/**
 * Dashboard sessions: a random token in an HttpOnly cookie, stored server-side only as its hash.
 *
 * Minted by the same passkey ceremony that authorises a machine, so signing a machine in also opens the
 * dashboard without a second prompt. `SameSite=Strict` keeps the cookie off every cross-site request,
 * including a hostile page's WebSocket to `/dashboard/live`.
 */

const COOKIE = "skill_sync_session";
const SESSION_MS = 30 * 24 * 60 * 60 * 1000;

export async function createSession(env: Env): Promise<string> {
  const token = randomToken();
  const now = Date.now();
  await rows(env.DB, Query.insert(sessions, { token_hash: await sha256Hex(token), created_at: now, expires_at: now + SESSION_MS }));
  await rows(env.DB, Query.delete(sessions).pipe(Query.where(Query.lt(sessions.expires_at, now))));
  return cookie(token, SESSION_MS / 1000);
}

export async function hasSession(request: Request, env: Env): Promise<boolean> {
  const maybeToken = readCookie(request);
  if (Option.isNone(maybeToken)) return false;
  // Local development only: `.dev.vars` sets DEV_TOKEN, a deployment never does.
  if (Option.contains(devTokenOf(env), maybeToken.value)) return true;
  const maybeRow = await firstRow(
    env.DB,
    Query.select({ expires_at: sessions.expires_at }).pipe(Query.from(sessions), Query.where(Query.eq(sessions.token_hash, await sha256Hex(maybeToken.value)))),
  );
  return Option.exists(maybeRow, (row) => row.expires_at > Date.now());
}

/** Returns the cookie header that clears the session in the browser. */
export async function endSession(request: Request, env: Env): Promise<string> {
  const maybeToken = readCookie(request);
  if (Option.isSome(maybeToken)) {
    await rows(env.DB, Query.delete(sessions).pipe(Query.where(Query.eq(sessions.token_hash, await sha256Hex(maybeToken.value)))));
  }
  return cookie("", 0);
}

/** For `/dev/session`, which exists only while DEV_TOKEN is set. */
export const devSessionCookie = (token: string): string => cookie(token, SESSION_MS / 1000);

export function randomToken(): string {
  return [...crypto.getRandomValues(new Uint8Array(32))].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

function cookie(value: string, maxAgeSeconds: number): string {
  return `${COOKIE}=${value}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${maxAgeSeconds}`;
}

export const readDeviceToken = (request: Request): Option.Option<string> =>
  Option.map(Option.fromNullOr(request.headers.get("authorization")), (header) => header.replace(/^Bearer /, ""));

export function readCookie(request: Request): Option.Option<string> {
  const header = Option.getOrElse(Option.fromNullOr(request.headers.get("cookie")), () => "");
  for (const part of header.split(";")) {
    const pieces = part.trim().split("=");
    const maybeName = Option.fromUndefinedOr(pieces[0]);
    if (Option.contains(maybeName, COOKIE)) {
      const value = pieces.slice(1).join("=");
      return value.length > 0 ? Option.some(value) : Option.none();
    }
  }
  return Option.none();
}
