// oxlint-disable effecttsgo/node-builtin-import -- a local HTTP server stands in for the plugin's API.
// fwai: `fwai.fetch` for plugin tools against local servers: only approved origins, every hop
// checked, private and rebinding addresses refused, encoded, oversized and slow answers failed,
// refused headers, Set-Cookie removed and Authorization dropped across origins.
import * as NodeHttp from "node:http";
import * as NodeZlib from "node:zlib";

import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Queue from "effect/Queue";

import * as McpWebhookTransport from "../../../mcp/McpWebhookTransport.ts";
import { toolFetch, type ToolFetchOptions, type ToolFetchRequest } from "./toolFetch.ts";

interface Seen {
  readonly method: string;
  readonly url: string;
  readonly headers: NodeHttp.IncomingHttpHeaders;
  readonly body: string;
}

type Handler = (request: Seen, response: NodeHttp.ServerResponse) => void;

/** A local server; `seen` records each request, `closes` whether each response was torn down early. */
const server = (handler: Handler) =>
  Effect.flatMap(Queue.unbounded<boolean>(), (closes) =>
    Effect.acquireRelease(
      Effect.callback<{
        readonly origin: string;
        readonly seen: Array<Seen>;
        readonly closes: Queue.Queue<boolean>;
        readonly close: () => void;
      }>((resume) => {
        const seen: Array<Seen> = [];
        const created = NodeHttp.createServer((request, response) => {
          const chunks: Array<Buffer> = [];
          request.on("data", (chunk: Buffer) => chunks.push(chunk));
          request.on("end", () => {
            const entry = {
              method: request.method ?? "",
              url: request.url ?? "",
              headers: request.headers,
              body: Buffer.concat(chunks).toString("utf8"),
            };
            seen.push(entry);
            response.on("close", () => Queue.offerUnsafe(closes, !response.writableFinished));
            handler(entry, response);
          });
        });
        created.listen(0, "127.0.0.1", () => {
          const address = created.address();
          const port = typeof address === "object" && address !== null ? address.port : 0;
          resume(
            Effect.succeed({
              origin: `http://127.0.0.1:${port}`,
              seen,
              closes,
              close: () => {
                created.closeAllConnections();
                created.close();
              },
            }),
          );
        });
      }),
      (running) => Effect.sync(running.close),
    ),
  );

const local = McpWebhookTransport.make(["127.0.0.1"]);

const fetchWith = (
  request: ToolFetchRequest,
  options: Partial<ToolFetchOptions> & { domains: ReadonlyArray<string> },
) => toolFetch(request, { readOnly: false, transport: local, ...options });

const failureOf = <A, E extends { readonly code?: string; readonly message?: string }, R>(
  effect: Effect.Effect<A, E, R>,
) =>
  Effect.exit(effect).pipe(
    Effect.map((exit) =>
      Exit.isFailure(exit) && exit.cause.reasons[0]?._tag === "Fail"
        ? `${exit.cause.reasons[0].error.code}: ${exit.cause.reasons[0].error.message}`
        : "succeeded",
    ),
  );

describe("toolFetch", () => {
  it.live("fetches an approved origin, removes Set-Cookie and adds nothing of fwai's", () =>
    Effect.gen(function* () {
      const api = yield* server((_request, response) => {
        response.setHeader("Set-Cookie", "session=1");
        response.setHeader("X-Kept", "yes");
        response.end("hello");
      });
      const answer = yield* fetchWith(
        { url: `${api.origin}/items`, headers: [["X-Tool", "1"]] },
        { domains: [api.origin] },
      );
      assert.strictEqual(answer.status, 200);
      assert.strictEqual(answer.text, "hello");
      assert.strictEqual(answer.headers["x-kept"], "yes");
      assert.isUndefined(answer.headers["set-cookie"]);
      const headers = api.seen[0]!.headers;
      assert.strictEqual(headers["accept-encoding"], "identity");
      assert.strictEqual(headers["x-tool"], "1");
      assert.isUndefined(headers.cookie);
      assert.isUndefined(headers.authorization);
    }).pipe(Effect.scoped),
  );

  it.live("refuses other origins, http, private, rebinding and IPv6 addresses", () =>
    Effect.gen(function* () {
      const api = yield* server((_request, response) => response.end("reached"));
      const publicOnly = McpWebhookTransport.make([]);
      const cases: ReadonlyArray<readonly [string, Effect.Effect<string>]> = [
        [
          "another origin",
          failureOf(fetchWith({ url: `${api.origin}/` }, { domains: ["https://api.example.com"] })),
        ],
        [
          "http",
          failureOf(
            fetchWith(
              { url: "http://example.com/" },
              { domains: ["http://example.com"], transport: publicOnly },
            ),
          ),
        ],
        [
          "a private address",
          failureOf(
            fetchWith(
              { url: "https://127.0.0.1/" },
              { domains: ["https://127.0.0.1"], transport: publicOnly },
            ),
          ),
        ],
        [
          "IPv6 loopback",
          failureOf(
            fetchWith(
              { url: "https://[::1]/" },
              { domains: ["https://[::1]"], transport: publicOnly },
            ),
          ),
        ],
        [
          "IPv4-mapped IPv6",
          failureOf(
            fetchWith(
              { url: "https://[::ffff:7f00:1]/" },
              { domains: ["https://[::ffff:7f00:1]"], transport: publicOnly },
            ),
          ),
        ],
        [
          // The name passed the first check, then resolves to a private address as it connects.
          "rebinding",
          failureOf(
            fetchWith(
              { url: `${api.origin.replace("127.0.0.1", "localhost")}/` },
              {
                domains: [api.origin.replace("127.0.0.1", "localhost")],
                transport: {
                  ...publicOnly,
                  check: () => Effect.undefined,
                  allowsPlaintext: () => true,
                },
              },
            ),
          ),
        ],
      ];
      for (const [name, outcome] of cases) {
        assert.notStrictEqual(yield* outcome, "succeeded", name);
      }
      assert.strictEqual(api.seen.length, 0);
    }).pipe(Effect.scoped),
  );

  it.live("follows redirects by hand: checks each hop, rewrites methods, drops Authorization", () =>
    Effect.gen(function* () {
      const other = yield* server((_request, response) => response.end("other"));
      const api = yield* server((request, response) => {
        const to = (status: number, location: string) => {
          response.statusCode = status;
          response.setHeader("Location", location);
          response.end("redirect body");
        };
        if (request.url === "/see-other") return to(303, "/done");
        if (request.url === "/temporary") return to(307, "/done");
        if (request.url === "/away") return to(302, `${other.origin}/landed`);
        if (request.url === "/outside") return to(302, "https://evil.example.com/");
        if (request.url?.startsWith("/loop")) return to(302, `/loop${request.url.length}`);
        response.end(`${request.method} ${request.body}`);
      });
      const domains = [api.origin, other.origin];
      const post = (path: string) =>
        fetchWith(
          {
            url: `${api.origin}${path}`,
            method: "POST",
            body: "payload",
            headers: [
              ["Authorization", "Bearer plugin-token"],
              ["Content-Type", "text/plain"],
            ],
          },
          { domains },
        );
      assert.strictEqual((yield* post("/see-other")).text, "GET ");
      assert.strictEqual((yield* post("/temporary")).text, "POST payload");
      assert.strictEqual(api.seen.at(-1)!.headers.authorization, "Bearer plugin-token");
      assert.strictEqual((yield* post("/away")).text, "other");
      assert.isUndefined(other.seen.at(-1)!.headers.authorization);
      assert.isUndefined(other.seen.at(-1)!.headers["content-type"]);
      assert.match(yield* failureOf(post("/outside")), /permission_denied: https:\/\/evil/);
      assert.match(yield* failureOf(post("/loop")), /more than 3 times/);
    }).pipe(Effect.scoped),
  );

  it.live("fails encoded, oversized and slow answers, and destroys what it does not read", () =>
    Effect.gen(function* () {
      const api = yield* server((request, response) => {
        if (request.url === "/gzip") {
          response.setHeader("Content-Encoding", "gzip");
          return response.end(NodeZlib.gzipSync("zipped"));
        }
        if (request.url === "/huge") {
          const chunk = Buffer.alloc(64 * 1024, 120);
          const write = (left: number): void => {
            if (left === 0 || response.destroyed) return void response.end();
            response.write(chunk, () => write(left - 1));
          };
          return write(64);
        }
        if (request.url === "/slow") {
          response.write("first");
          return;
        }
        response.end("ok");
      });
      const domains = [api.origin];
      assert.match(
        yield* failureOf(fetchWith({ url: `${api.origin}/gzip` }, { domains })),
        /fetch_failed: The answer is encoded with gzip/,
      );
      assert.match(
        yield* failureOf(fetchWith({ url: `${api.origin}/huge` }, { domains })),
        /too_large/,
      );
      assert.match(
        yield* failureOf(
          fetchWith({ url: `${api.origin}/slow` }, { domains, timeout: "300 millis" }),
        ),
        /took longer/,
      );
      const torn = [yield* Queue.take(api.closes), yield* Queue.take(api.closes)];
      assert.deepStrictEqual([...torn, yield* Queue.take(api.closes)].sort(), [false, true, true]);
    }).pipe(Effect.scoped),
  );

  it.live(
    "refuses headers a tool may not set, large bodies, and writes from a read-only tool",
    () =>
      Effect.gen(function* () {
        const api = yield* server((_request, response) => response.end("ok"));
        const domains = [api.origin];
        for (const name of [
          "Host",
          "content-length",
          "Connection",
          "Transfer-Encoding",
          "TE",
          "Upgrade",
          "Expect",
          "COOKIE",
          "Cookie2",
          "Accept-Encoding",
          "Proxy-Authorization",
          "Keep-Alive",
          "Trailer",
        ]) {
          assert.match(
            yield* failureOf(fetchWith({ url: api.origin, headers: [[name, "x"]] }, { domains })),
            /permission_denied/,
            name,
          );
        }
        assert.match(
          yield* failureOf(
            fetchWith(
              { url: api.origin, method: "POST", body: "x".repeat(256 * 1024 + 1) },
              { domains },
            ),
          ),
          /too_large/,
        );
        assert.match(
          yield* failureOf(
            fetchWith({ url: api.origin, method: "POST", body: "x" }, { domains, readOnly: true }),
          ),
          /read-only tool fetches only with GET and HEAD/,
        );
        assert.strictEqual(api.seen.length, 0);
        assert.strictEqual(
          (yield* fetchWith({ url: api.origin, method: "HEAD" }, { domains, readOnly: true }))
            .status,
          200,
        );
      }).pipe(Effect.scoped),
  );
});
