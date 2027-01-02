import { Option, Predicate, Schema } from "effect";
import { decodeAttachment, type DaemonAttachment } from "../attachment";
import { liveTransport, requestJson, type Transport } from "../http";
import { figmaAppOf, type Env } from "../env";
import { figmaPage } from "../pages";
import { json } from "../util";

/**
 * Signing a daemon's comment watch in to Figma with one link, as `@jive-sh/skill-sync`'s `wire.ts` describes it. Figma needs
 * its OAuth app's client secret to give tokens and to renew them (https://developers.figma.com/docs/rest-api/oauth-apps/),
 * so the secret stays here; the PKCE verifier stays with the daemon, and the tokens go to the daemon in the answer to its own
 * signed-in request. Nothing here stores a code or a token, and nothing logs one.
 *
 * The paths, the state's shape and the messages below restate `wire.ts`'s, since the `@jive-sh/skill-sync` this service is
 * pinned to (0.36.0) predates them.
 */
const SIGN_IN_PATH = "/figma/sign-in";
const CALLBACK_PATH = "/figma/callback";
const TOKEN_PATH = "/figma/token";
/** `<machine key>.<nonce>`, the nonce 32 random bytes in base64url, as `figmaSignInState` makes it. */
const STATE = /^(B[A-Za-z0-9_-]{86})\.[A-Za-z0-9_-]{43}$/;
/** An S256 challenge: a SHA-256 in base64url (https://www.rfc-editor.org/rfc/rfc7636#section-4.2). */
const CHALLENGE = /^[A-Za-z0-9_-]{43}$/;
/** What the comment watch reads and posts (https://developers.figma.com/docs/rest-api/scopes/); the app is registered with these. */
const SCOPES = ["current_user:read", "file_comments:read", "file_comments:write", "file_metadata:read"];
const AUTHORIZE_URL = "https://www.figma.com/oauth";
const TOKEN_URL = "https://api.figma.com/v1/oauth/token";
const REFRESH_URL = "https://api.figma.com/v1/oauth/refresh";
/** Figma's code is good for 30 seconds, so a daemon that has not answered by now never will. */
const ANSWER_MS = 25_000;
/** Codes waiting on a daemon at once; a page asked beyond this is told to try again. */
const WAITING_MAX = 16;

const TokenRequestSchema = Schema.Union([
  Schema.Struct({ grantType: Schema.Literal("authorization_code"), code: Schema.NonEmptyString, codeVerifier: Schema.NonEmptyString }),
  Schema.Struct({ grantType: Schema.Literal("refresh_token"), refreshToken: Schema.NonEmptyString }),
]);
const SignInResultSchema = Schema.Struct({
  type: Schema.Literal("figmaSignInResult"),
  state: Schema.String,
  result: Schema.Union([
    Schema.Struct({ ok: Schema.Literal(true), account: Schema.String }),
    Schema.Struct({ ok: Schema.Literal(false), reason: Schema.String }),
  ]),
});
type SignInResult = (typeof SignInResultSchema.Type)["result"];

type Socket = Pick<WebSocket, "readyState" | "deserializeAttachment" | "send">;

interface Waiting {
  readonly connection: string;
  readonly finish: (page: Response) => void;
}

const SIGN_IN_AGAIN = "Run skill-sync figma-login again on that computer and open the new link it prints.";
const notConnected = (why: string) => figmaPage({ status: 409, heading: "Figma isn't connected", lines: [why, "Nothing was kept.", SIGN_IN_AGAIN] });

/** The only parameter of its name, or none where it is missing or given more than once. */
const single = (url: URL, name: string): Option.Option<string> => {
  const values = url.searchParams.getAll(name);
  return values.length === 1 ? Option.fromUndefinedOr(values[0]) : Option.none();
};

/** One per hub: the codes Figma sent back, each waiting for the daemon it went to. */
export class FigmaSignIn {
  private readonly waiting = new Map<string, Waiting>();

  constructor(
    private readonly ctx: { getWebSockets(tag: string): ReadonlyArray<Socket> },
    private readonly env: Env,
    private readonly transport: Transport = liveTransport,
    private readonly timeout = ANSWER_MS,
  ) {}

  /** `GET /figma/sign-in` and `GET /figma/callback` from anyone; `POST /figma/token` only as the worker forwards it, from a signed-in daemon. */
  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (request.method === "GET" && url.pathname === SIGN_IN_PATH) return this.signIn(url);
    if (request.method === "GET" && url.pathname === CALLBACK_PATH) return await this.callback(url);
    if (request.method === "POST" && url.pathname === TOKEN_PATH) return await this.token(request, url);
    return json({ error: "not found" }, 404);
  }

  /** Handles a daemon's `figmaSignInResult`; true for that message, whatever it held. */
  receive(device: DaemonAttachment, message: unknown): boolean {
    if (!Predicate.isObject(message) || !("type" in message) || message["type"] !== "figmaSignInResult") return false;
    const maybeResult = Schema.decodeUnknownOption(SignInResultSchema)(message);
    if (Option.isNone(maybeResult)) return true;
    const maybeWaiting = Option.fromUndefinedOr(this.waiting.get(maybeResult.value.state));
    // Only the connection the code went to answers for it.
    if (Option.isSome(maybeWaiting) && maybeWaiting.value.connection === device.connection) maybeWaiting.value.finish(resultPage(maybeResult.value.result));
    return true;
  }

  disconnected(device: DaemonAttachment): void {
    for (const item of this.waiting.values()) {
      if (item.connection === device.connection) {
        item.finish(notConnected("Your computer disconnected from skill-sync before it could finish signing in to Figma."));
      }
    }
  }

  /** Sends the browser to Figma with this service's app, the daemon's state and its challenge; the scopes are this service's. */
  private signIn(url: URL): Response {
    const maybeApp = figmaAppOf(this.env);
    if (Option.isNone(maybeApp)) {
      return figmaPage({
        status: 503,
        heading: "Figma sign-in isn't set up",
        lines: [
          "This skill-sync service has no Figma app yet, so it can't send you to Figma.",
          "Nothing was changed. Once the app is set up, run skill-sync figma-login again.",
        ],
      });
    }
    const maybeState = Option.filter(single(url, "state"), (state) => STATE.test(state));
    const maybeChallenge = Option.filter(single(url, "code_challenge"), (challenge) => CHALLENGE.test(challenge));
    if (Option.isNone(maybeState) || Option.isNone(maybeChallenge)) {
      return figmaPage({
        status: 400,
        heading: "This isn't a Figma sign-in link",
        lines: [
          "The link is missing part of what skill-sync figma-login prints, often because it was copied only in part.",
          "Run skill-sync figma-login and open the whole link it prints.",
        ],
      });
    }
    const figma = new URL(AUTHORIZE_URL);
    figma.search = new URLSearchParams({
      client_id: maybeApp.value.clientId,
      redirect_uri: url.origin + CALLBACK_PATH,
      scope: SCOPES.join(" "),
      state: maybeState.value,
      response_type: "code",
      code_challenge: maybeChallenge.value,
      code_challenge_method: "S256",
    }).toString();
    return new Response("", { status: 302, headers: { location: figma.href, "cache-control": "no-store", "referrer-policy": "no-referrer" } });
  }

  /**
   * Figma's answer once the person allowed access. The code goes to the one daemon connected with the key its state names,
   * and the page waits for what that daemon made of it. A state no daemon is waiting on is that daemon's to refuse: only it
   * holds the verifier that makes the code of any use.
   */
  private async callback(url: URL): Promise<Response> {
    const maybeCode = Option.filter(single(url, "code"), (code) => code.length > 0 && code.length <= 1024);
    const maybeState = single(url, "state");
    const maybeKey = Option.flatMap(maybeState, (state) => Option.flatMap(Option.fromNullOr(STATE.exec(state)), (match) => Option.fromUndefinedOr(match[1])));
    if (Option.isNone(maybeCode) || Option.isNone(maybeState) || Option.isNone(maybeKey)) {
      return figmaPage({
        status: 400,
        heading: "Figma's answer couldn't be read",
        lines: ["This page was opened without the sign-in Figma gives, so nothing was kept.", "Run skill-sync figma-login and open the link it prints."],
      });
    }
    const state = maybeState.value;
    const daemons = this.ctx.getWebSockets(`machine:${maybeKey.value}`).flatMap((socket) =>
      socket.readyState === WebSocket.OPEN
        ? Option.match(decodeAttachment(socket.deserializeAttachment()), {
            onNone: () => [],
            onSome: (attachment) => (attachment.kind === "daemon" && attachment.machineKey === maybeKey.value ? [{ socket, device: attachment }] : []),
          })
        : [],
    );
    const maybeOnly = daemons.length === 1 ? Option.fromUndefinedOr(daemons[0]) : Option.none();
    if (daemons.length === 0 || Option.isNone(maybeOnly)) {
      return notConnected(
        daemons.length === 0
          ? "The computer that printed this link isn't connected to skill-sync, so Figma's approval reached nothing. Check that its skill-sync daemon is running."
          : "More than one skill-sync daemon is connected for the computer that printed this link, so Figma's approval was sent to neither.",
      );
    }
    if (this.waiting.has(state)) return notConnected("This link is already being used to sign in.");
    if (this.waiting.size >= WAITING_MAX) {
      return figmaPage({ status: 503, heading: "Figma isn't connected", lines: ["skill-sync is busy signing in other computers.", SIGN_IN_AGAIN] });
    }
    const { socket, device } = maybeOnly.value;
    return await new Promise<Response>((resolve) => {
      const finish = (page: Response) => {
        clearTimeout(timer);
        this.waiting.delete(state);
        resolve(page);
      };
      const timer = setTimeout(
        () =>
          finish(
            figmaPage({
              status: 504,
              heading: "Figma may not be connected",
              lines: [
                "Your computer got Figma's approval but did not say within 25 seconds whether it kept it.",
                "Run skill-sync watching on it: if it still says Figma needs signing in, run skill-sync figma-login again.",
              ],
            }),
          ),
        this.timeout,
      );
      this.waiting.set(state, { connection: device.connection, finish });
      try {
        socket.send(JSON.stringify({ type: "figmaAuthorized", state, code: maybeCode.value }));
      } catch {
        finish(notConnected("Your computer disconnected from skill-sync before Figma's approval reached it."));
      }
    });
  }

  /**
   * A signed-in daemon's token request, with this service's client ID and secret added as Figma asks: HTTP Basic, form
   * encoded. Figma's status and body come back inside a 200 (`FigmaTokenAnswer`), so its 429 or 5xx never reads as this
   * service's. The body is passed on unread and never logged.
   */
  private async token(request: Request, url: URL): Promise<Response> {
    const maybeApp = figmaAppOf(this.env);
    if (Option.isNone(maybeApp)) return json({ error: "Figma sign-in is not set up on this service" }, 404);
    const maybeBody = Schema.decodeUnknownOption(TokenRequestSchema)(await request.json().catch(() => ({})));
    if (Option.isNone(maybeBody)) return json({ error: "expected an authorization_code or refresh_token request" }, 400);
    const body = maybeBody.value;
    const form =
      body.grantType === "authorization_code"
        ? new URLSearchParams({
            redirect_uri: url.origin + CALLBACK_PATH,
            code: body.code,
            grant_type: "authorization_code",
            code_verifier: body.codeVerifier,
          })
        : new URLSearchParams({ refresh_token: body.refreshToken });
    const basic = btoa(`${maybeApp.value.clientId}:${maybeApp.value.clientSecret}`);
    const answer = await requestJson(
      body.grantType === "authorization_code" ? TOKEN_URL : REFRESH_URL,
      {
        method: "POST",
        redirect: "error",
        signal: AbortSignal.timeout(8000),
        headers: { authorization: `Basic ${basic}`, "content-type": "application/x-www-form-urlencoded" },
        body: form,
        readErrorBody: true,
      },
      this.transport,
    ).then(
      (response) => ({ answered: true as const, status: response.status, body: Option.getOrElse(response.maybeBody, () => ({})) }),
      () => ({ answered: false as const, reason: "Figma could not be reached within 8 seconds" }),
    );
    return new Response(JSON.stringify(answer), { headers: { "content-type": "application/json", "cache-control": "no-store" } });
  }
}

/** The page for what the daemon made of the code. Its reason is the daemon's own words for the person, escaped by the page. */
const resultPage = (result: SignInResult): Response =>
  result.ok
    ? figmaPage({
        status: 200,
        heading: "Figma is connected",
        lines: [`skill-sync on your computer now reads and answers comments in Figma as ${result.account.slice(0, 200)}.`, "You can close this tab."],
      })
    : figmaPage({ status: 400, heading: "Figma isn't connected", lines: [result.reason.slice(0, 500)] });
