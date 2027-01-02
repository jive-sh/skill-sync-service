import { type Context, Effect, Option } from "effect";
import { FetchHttpClient, HttpBody, HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";

export const liveTransport = Symbol("default HTTP transport");
export type Transport = typeof liveTransport | Context.Service.Shape<typeof FetchHttpClient.Fetch>;

interface ProtectedRequest {
  readonly redirect: "error";
  readonly headers: Readonly<Record<string, string>>;
}

interface Post extends ProtectedRequest {
  readonly method: "POST";
  readonly body: string | URLSearchParams;
  readonly readErrorBody: boolean;
}

type Options = { readonly signal: AbortSignal } & ({ readonly redirect: "follow" } | (ProtectedRequest & { readonly method: "GET" }) | Post);

interface Reply {
  readonly ok: boolean;
  readonly status: number;
  readonly headers: Headers;
  readonly maybeBody: Option.Option<unknown>;
}

/** The caller owns the deadline and status policy. Only unauthenticated GETs may follow redirects. */
export async function requestJson(url: string, options: Options, transport: Transport = liveTransport): Promise<Reply> {
  if (options.signal.aborted) throw new Error("HTTP request aborted");
  // Raw keeps the provider's original form or JSON bytes. Apply headers last, since setting a raw body removes content-type.
  let outgoing = HttpClientRequest.get(url);
  if (options.redirect === "error") {
    if (options.method === "POST") outgoing = HttpClientRequest.post(url, { body: HttpBody.raw(options.body) });
    outgoing = HttpClientRequest.setHeaders(outgoing, options.headers);
  }
  let maybeReceived = Option.none<Reply>();
  const exchange = Effect.gen(function* () {
    const client = HttpClient.withScope(yield* HttpClient.HttpClient);
    const response = Option.getOrThrow(HttpClientResponse.toWeb(yield* client.execute(outgoing)));
    const reply: Reply = { ok: response.ok, status: response.status, headers: response.headers, maybeBody: Option.none() };
    maybeReceived = Option.some(reply);
    if (!response.ok && !("readErrorBody" in options && options.readErrorBody)) return reply;
    // Web JSON rejects an empty body. Keep it distinct from a valid JSON null.
    const maybeBody = yield* Effect.option(Effect.tryPromise((): Promise<unknown> => response.json()));
    return { ...reply, maybeBody };
  }).pipe(
    Effect.scoped,
    Effect.provide(FetchHttpClient.layer),
    Effect.provideService(FetchHttpClient.RequestInit, { redirect: options.redirect }),
    Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
    Effect.provideService(HttpClient.TracerPropagationEnabled, false),
  );
  const program = transport === liveTransport ? exchange : Effect.provideService(exchange, FetchHttpClient.Fetch, transport);
  try {
    return await Effect.runPromise(program, { signal: options.signal });
  } catch {
    // Figma forwards a received status even when the deadline interrupted the body. Never expose request secrets in errors.
    if (options.signal.aborted && Option.isSome(maybeReceived)) return maybeReceived.value;
    throw new Error("HTTP request failed");
  }
}
