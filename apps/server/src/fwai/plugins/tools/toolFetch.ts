// fwai: `fwai.fetch` for a plugin's tools. Only https origins the owner approved in the plugin's
// `toolDomains`, each hop checked for a public address before it is requested and again as it
// connects (DNS rebinding). Redirects are followed by hand so every hop is checked, bodies are
// counted as they arrive, and nothing of fwai's own credentials is ever added.
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";

import * as McpWebhookTransport from "../../../mcp/McpWebhookTransport.ts";
import { pluginError } from "../pluginStore.ts";

const TOOL_FETCH_MAX_REQUEST_BYTES = 256 * 1024;
const TOOL_FETCH_MAX_RESPONSE_BYTES = 1024 * 1024;
const MAX_REDIRECTS = 3;
const DEFAULT_TIMEOUT = Duration.seconds(10);

const REFUSED_HEADERS: ReadonlySet<string> = new Set([
  "host",
  "content-length",
  "connection",
  "keep-alive",
  "transfer-encoding",
  "te",
  "trailer",
  "upgrade",
  "expect",
  "cookie",
  "cookie2",
  "accept-encoding",
]);
const REMOVED_RESPONSE_HEADERS: ReadonlySet<string> = new Set(["set-cookie", "set-cookie2"]);
const METHODS: ReadonlySet<string> = new Set([
  "GET",
  "HEAD",
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
  "OPTIONS",
]);
const READ_METHODS: ReadonlySet<string> = new Set(["GET", "HEAD"]);
const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
const HEADER_VALUE = /^[^\r\n\0]*$/;

export interface ToolFetchRequest {
  readonly url: string;
  readonly method?: string | undefined;
  readonly headers?: ReadonlyArray<readonly [string, string]> | undefined;
  readonly body?: string | undefined;
}

export interface ToolFetchResponse {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly text: string;
}

export interface ToolFetchOptions {
  /** The running revision's approved origins. */
  readonly domains: ReadonlyArray<string>;
  /** A `readOnly` tool fetches only with GET and HEAD. */
  readonly readOnly: boolean;
  readonly transport?: ReturnType<typeof McpWebhookTransport.make>;
  readonly timeout?: Duration.Input;
}

const refused = (message: string) => pluginError("permission_denied", message);
const failed = (message: string) => pluginError("fetch_failed", message);

const requestHeaders = (headers: ToolFetchRequest["headers"]) => {
  // A Map, so a name such as `__proto__` stays a name.
  const out = new Map<string, string>();
  for (const [rawName, value] of headers ?? []) {
    const name = rawName.toLowerCase();
    if (!HEADER_NAME.test(rawName) || !HEADER_VALUE.test(value)) {
      return Effect.fail(refused(`The header "${rawName}" is not a valid header.`));
    }
    if (REFUSED_HEADERS.has(name) || name.startsWith("proxy-")) {
      return Effect.fail(refused(`Tools cannot set the "${rawName}" header.`));
    }
    out.set(name, value);
  }
  out.set("accept-encoding", "identity");
  return Effect.succeed(out);
};

export const toolFetch = Effect.fn("PluginToolFetch.fetch")(function* (
  request: ToolFetchRequest,
  options: ToolFetchOptions,
) {
  const transport = options.transport ?? McpWebhookTransport.make([]);
  const domains = new Set(options.domains);
  let method = (request.method ?? "GET").toUpperCase();
  if (!METHODS.has(method)) return yield* refused(`Tools cannot fetch with ${method}.`);
  if (options.readOnly && !READ_METHODS.has(method)) {
    return yield* refused("A read-only tool fetches only with GET and HEAD.");
  }
  let body = request.body;
  if (body !== undefined && READ_METHODS.has(method)) {
    return yield* refused(`A ${method} request has no body.`);
  }
  if (body !== undefined && Buffer.byteLength(body, "utf8") > TOOL_FETCH_MAX_REQUEST_BYTES) {
    return yield* pluginError("too_large", "A request body is at most 256 KiB.");
  }
  const headers = yield* requestHeaders(request.headers);
  let current = URL.canParse(request.url) ? new URL(request.url) : null;

  const checkHop = Effect.fn("PluginToolFetch.checkHop")(function* (url: URL | null) {
    if (url === null) return yield* refused("That is not a URL.");
    if (url.username !== "" || url.password !== "") {
      return yield* refused("A URL with credentials is refused.");
    }
    if (
      url.protocol !== "https:" &&
      !(url.protocol === "http:" && transport.allowsPlaintext(url))
    ) {
      return yield* refused("Tools fetch only https:// URLs.");
    }
    if (!domains.has(url.origin)) {
      return yield* refused(
        `${url.origin} is not one of the domains this plugin was approved for.`,
      );
    }
    yield* transport.check(url).pipe(Effect.mapError((cause) => refused(cause.message)));
    return url;
  });

  const run = Effect.gen(function* () {
    const client = HttpClient.withScope(yield* HttpClient.HttpClient);
    for (let hop = 0; ; hop += 1) {
      const url = yield* checkHop(current);
      const outgoing = HttpClientRequest.make(method as "GET")(url.href).pipe(
        HttpClientRequest.setHeaders(Object.fromEntries(headers)),
        body === undefined
          ? (self) => self
          : HttpClientRequest.bodyText(body, headers.get("content-type") ?? "text/plain"),
      );
      // Each hop's own scope: leaving it destroys a response body nobody reads.
      const step = yield* Effect.scoped(
        Effect.gen(function* () {
          const response = yield* client
            .execute(outgoing)
            .pipe(Effect.mapError(() => failed(`The request to ${url.origin} failed.`)));
          const location = response.headers["location"];
          if (
            [301, 302, 303, 307, 308].includes(response.status) &&
            location !== undefined &&
            location !== ""
          ) {
            return { _tag: "redirect" as const, status: response.status, location };
          }
          const encoding = (response.headers["content-encoding"] ?? "identity")
            .trim()
            .toLowerCase();
          if (encoding !== "identity" && encoding !== "") {
            return yield* failed(
              `The answer is encoded with ${encoding}; tools read only plain answers.`,
            );
          }
          const chunks: Array<Uint8Array> = [];
          let size = 0;
          yield* response.stream.pipe(
            Stream.mapError(() => failed("The answer could not be read.")),
            Stream.runForEach((chunk) => {
              size += chunk.byteLength;
              if (size > TOOL_FETCH_MAX_RESPONSE_BYTES) {
                return Effect.fail(pluginError("too_large", "An answer is at most 1 MiB."));
              }
              chunks.push(chunk);
              return Effect.void;
            }),
          );
          const responseHeaders: Record<string, string> = {};
          for (const [name, value] of Object.entries(response.headers)) {
            if (!REMOVED_RESPONSE_HEADERS.has(name.toLowerCase())) responseHeaders[name] = value;
          }
          return {
            _tag: "done" as const,
            response: {
              status: response.status,
              headers: responseHeaders,
              text: new TextDecoder().decode(Buffer.concat(chunks)),
            } satisfies ToolFetchResponse,
          };
        }),
      );
      if (step._tag === "done") return step.response;
      if (hop >= MAX_REDIRECTS) return yield* failed("The request redirected more than 3 times.");
      const next = URL.canParse(step.location, url.href) ? new URL(step.location, url.href) : null;
      if (
        step.status === 303 ||
        ((step.status === 301 || step.status === 302) && method === "POST")
      ) {
        if (method !== "HEAD") method = "GET";
        body = undefined;
        for (const name of headers.keys()) {
          if (name.startsWith("content-")) headers.delete(name);
        }
      }
      if (next === null || next.origin !== url.origin) headers.delete("authorization");
      current = next;
    }
  });

  return yield* run.pipe(
    Effect.provide(transport.layerClient),
    Effect.timeoutOrElse({
      duration: options.timeout ?? DEFAULT_TIMEOUT,
      orElse: () => Effect.fail(failed("The request took longer than 10 seconds.")),
    }),
  );
});
