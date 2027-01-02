// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-fetch -- a local gateway and raw HTTP clients, as Codex connects.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import type * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { assert, describe, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import { mockModelServer } from "../textGeneration/fwai/testing/mockModelServer.ts";
import { attestCodexThreadConfig } from "./codexAttestation.ts";
import * as CodexAttestationRelay from "./CodexAttestationRelay.ts";
import * as FwaiAttestation from "./FwaiAttestation.ts";

const relayLayer = (token: () => string | null = () => "signed") =>
  CodexAttestationRelay.layer.pipe(
    Layer.provideMerge(
      Layer.succeed(FwaiAttestation.FwaiAttestation, {
        registration: () => Effect.succeed(null),
        report: () => Effect.void,
        sign: () =>
          Effect.sync(() =>
            Option.map(Option.fromNullishOr(token()), (value) => ({
              token: value,
              expiresAtMs: 4_102_444_800_000,
            })),
          ),
      }),
    ),
  );

const COMMAND_PATH = process.env.PATH;

/** Codex's side of the connection, outside Effect. */
const send = (url: string, init: RequestInit) => fetch(url, init);

/** Reads the first chunk, then cancels as Codex does when the user stops a turn. */
const readThenCancel = async (url: string, headers: Readonly<Record<string, string>>) => {
  const cancel = new AbortController();
  const response = await send(url, {
    method: "POST",
    headers,
    body: "{}",
    signal: cancel.signal,
  });
  const first = await response.body!.getReader().read();
  cancel.abort();
  return new TextDecoder().decode(first.value);
};

const gateway = (listener: NodeHttp.RequestListener) =>
  Effect.acquireRelease(
    Effect.callback<{
      readonly url: string;
      readonly close: () => void;
    }>((resume) => {
      const server = NodeHttp.createServer((request, response) =>
        // The relay asks this first, to see whether it reaches the gateway.
        request.url === "/healthz" ? response.end() : listener(request, response),
      );
      server.listen(0, "127.0.0.1", () =>
        resume(
          Effect.succeed({
            url: `http://127.0.0.1:${(server.address() as NodeNet.AddressInfo).port}`,
            close: () => {
              server.close();
              server.closeAllConnections();
            },
          }),
        ),
      );
    }),
    ({ close }) => Effect.sync(close),
  );

const routeTo = (url: string, environment: NodeJS.ProcessEnv = {}) =>
  Effect.gen(function* () {
    const relay = yield* CodexAttestationRelay.CodexAttestationRelay;
    return Option.getOrThrow(yield* relay.route(`${url}/v1`, environment));
  });

describe("CodexAttestationRelay", () => {
  it.live("signs each request and passes everything else through unchanged", () =>
    Effect.gen(function* () {
      const seen: Array<{ url: string; headers: NodeHttp.IncomingHttpHeaders; body: string }> = [];
      const upstream = yield* gateway((request, response) => {
        const chunks: Array<Buffer> = [];
        request.on("data", (chunk: Buffer) => chunks.push(chunk));
        request.on("end", () => {
          const body = Buffer.concat(chunks).toString("base64");
          seen.push({ url: request.url ?? "", headers: request.headers, body });
          response.writeHead(429, {
            "retry-after": "7",
            "content-encoding": "x-test",
            connection: "keep-alive, x-hop",
            "x-hop": "1",
          });
          response.end("slow down");
        });
      });
      const route = yield* routeTo(upstream.url);
      const body = new Uint8Array([0, 255, 1, 254]);
      const response = yield* Effect.promise(() =>
        send(`${route.baseUrl}/responses?a=1`, {
          method: "POST",
          headers: {
            ...route.headers,
            authorization: "Bearer user",
            "content-encoding": "zstd",
            "x-fwai-attestation": "forged",
          },
          body,
        }),
      );
      assert.equal(response.status, 429);
      assert.equal(response.headers.get("retry-after"), "7");
      assert.isNull(response.headers.get("x-hop"));
      const [request] = seen;
      assert.equal(request?.url, "/v1/responses?a=1");
      assert.equal(request?.headers["x-fwai-attestation"], "signed");
      assert.equal(request?.headers.authorization, "Bearer user");
      assert.equal(request?.headers["content-encoding"], "zstd");
      assert.isUndefined(request?.headers["x-fwai-relay-secret"]);
      assert.equal(request?.body, Buffer.from(body).toString("base64"));
    }).pipe(Effect.scoped, Effect.provide(relayLayer())),
  );

  it.live("refuses callers without the secret, web pages and paths off the gateway's API", () =>
    Effect.gen(function* () {
      let reached = 0;
      const upstream = yield* gateway((_request, response) => {
        reached++;
        response.end();
      });
      const route = yield* routeTo(upstream.url);
      const status = (url: string, headers: Record<string, string>) =>
        Effect.callback<number | undefined>((resume) => {
          const { port } = new URL(route.baseUrl);
          // `fetch` would normalise the path.
          NodeHttp.get({ host: "127.0.0.1", port, path: url, headers }, (response) => {
            response.resume();
            resume(Effect.succeed(response.statusCode));
          });
        });
      assert.equal(yield* status("/0/v1/responses", {}), 403);
      assert.equal(yield* status("/0/v1/responses", { "X-FWAI-Relay-Secret": "wrong" }), 403);
      assert.equal(
        yield* status("/0/v1/responses", { ...route.headers, origin: "https://example.com" }),
        403,
      );
      for (const path of ["/0/v1/../admin/users", "/0/admin/users", "/9/v1/responses", "/v1/x"]) {
        assert.equal(yield* status(path, { ...route.headers }), 404, path);
      }
      assert.equal(reached, 0);
    }).pipe(Effect.scoped, Effect.provide(relayLayer())),
  );

  it.live("streams without buffering and ends the gateway's request when Codex cancels", () =>
    Effect.gen(function* () {
      let cancelled: (() => void) | undefined;
      const upstreamClosed = new Promise<void>((resolve) => (cancelled = resolve));
      const upstream = yield* gateway((_request, response) => {
        response.writeHead(200, { "content-type": "text/event-stream" });
        response.write("data: first\n\n");
        response.on("close", () => cancelled?.());
      });
      const route = yield* routeTo(upstream.url);
      const first = yield* Effect.promise(() =>
        readThenCancel(`${route.baseUrl}/responses`, route.headers),
      );
      assert.equal(first, "data: first\n\n");
      yield* Effect.promise(() => upstreamClosed);
    }).pipe(Effect.scoped, Effect.provide(relayLayer())),
  );

  it.live("forwards unsigned until a key is registered, and answers 502 without a gateway", () =>
    Effect.suspend(() => {
      let token: string | null = null;
      return Effect.gen(function* () {
        const headers: Array<string | undefined> = [];
        const upstream = yield* gateway((request, response) => {
          headers.push(request.headers["x-fwai-attestation"] as string | undefined);
          response.end();
        });
        const route = yield* routeTo(upstream.url);
        const post = () =>
          send(`${route.baseUrl}/responses`, { method: "POST", headers: route.headers, body: "" });
        yield* Effect.promise(post);
        token = "registered";
        yield* Effect.promise(post);
        assert.deepEqual(headers, [undefined, "registered"]);
        upstream.close();
        assert.equal((yield* Effect.promise(post)).status, 502);
        // New threads keep a fixed header until the gateway answers from here again.
        const relay = yield* CodexAttestationRelay.CodexAttestationRelay;
        assert.isTrue(Option.isNone(yield* relay.route(`${upstream.url}/v1`, {})));
      }).pipe(Effect.scoped, Effect.provide(relayLayer(() => token)));
    }),
  );

  it.live("keeps relaying new threads after the gateway drops one request", () =>
    Effect.gen(function* () {
      let dropped = false;
      const upstream = yield* gateway((request, response) => {
        if (dropped) return void response.end();
        dropped = true;
        // As a proxy closing an idle keep-alive socket does.
        request.socket.destroy();
      });
      const route = yield* routeTo(upstream.url);
      const response = yield* Effect.promise(() =>
        send(`${route.baseUrl}/responses`, { method: "POST", headers: route.headers, body: "{}" }),
      );
      assert.equal(response.status, 502);
      assert.equal((yield* routeTo(upstream.url)).baseUrl, route.baseUrl);
    }).pipe(Effect.scoped, Effect.provide(relayLayer())),
  );

  it.live("relays gateway providers and gives one it cannot relay a fixed header", () =>
    Effect.gen(function* () {
      const upstream = yield* gateway(() => undefined);
      const result = yield* attestCodexThreadConfig(
        Effect.succeed({
          model_providers: {
            llm_gateway: { base_url: `${upstream.url}/v1` },
            unrelayed: { base_url: upstream.url },
            other: { base_url: "https://api.openai.com/v1" },
          },
        }),
        {},
      ).pipe(
        Effect.provide(
          ConfigProvider.layer(
            ConfigProvider.fromUnknown({ T3CODE_FWAI_GATEWAY_URL: upstream.url }),
          ),
        ),
      );
      assert.deepEqual(Object.keys(result.config).toSorted(), [
        "model_providers.llm_gateway.base_url",
        "model_providers.llm_gateway.http_headers.X-FWAI-Relay-Secret",
        "model_providers.unrelayed.http_headers.X-FWAI-Attestation",
      ]);
      assert.match(
        result.config["model_providers.llm_gateway.base_url"]!,
        /^http:\/\/127\.0\.0\.1:\d+\/0\/v1$/,
      );
    }).pipe(Effect.scoped, Effect.provide(relayLayer())),
  );

  it.live("uses the proxy Codex would, and leaves a gateway it cannot reach to Codex", () =>
    Effect.gen(function* () {
      const relay = yield* CodexAttestationRelay.CodexAttestationRelay;
      const proxied: Array<string | undefined> = [];
      const upstream = yield* gateway((_request, response) => response.end("direct"));
      // A plain HTTP request reaches a proxy with its absolute URL.
      const proxy = yield* gateway((request, response) => {
        proxied.push(request.url);
        response.end(request.headers["x-fwai-attestation"]);
      });
      const closed = yield* gateway(() => undefined);
      closed.close();
      assert.isTrue(Option.isNone(yield* relay.route(`${closed.url}/v1`, {})));
      assert.isTrue(
        Option.isNone(yield* relay.route(`${upstream.url}/v1`, { HTTP_PROXY: closed.url })),
      );
      assert.isTrue(
        Option.isNone(yield* relay.route(`${upstream.url}/v1`, { ALL_PROXY: "socks5://p:1" })),
      );
      for (const HTTP_PROXY of ["http://", "http://127.0.0.1:99999"]) {
        assert.isTrue(Option.isNone(yield* relay.route(`${upstream.url}/v1`, { HTTP_PROXY })));
      }
      assert.isTrue(Option.isNone(yield* relay.route("", {})));
      const route = yield* routeTo(upstream.url, { HTTP_PROXY: proxy.url });
      const response = yield* Effect.promise(() =>
        send(`${route.baseUrl}/responses`, { method: "POST", headers: route.headers, body: "{}" }),
      );
      assert.equal(yield* Effect.promise(() => response.text()), "signed");
      assert.deepEqual(proxied, [`${upstream.url}/healthz`, `${upstream.url}/v1/responses`]);
    }).pipe(Effect.scoped, Effect.provide(relayLayer())),
  );

  it.live("frees the connection when the gateway answers before reading a large body", () =>
    Effect.gen(function* () {
      const upstream = yield* gateway((_request, response) => {
        response.writeHead(413);
        response.end("too large");
      });
      const route = yield* routeTo(upstream.url);
      const status = yield* Effect.callback<number | undefined>((resume) => {
        const agent = new NodeHttp.Agent({ keepAlive: true });
        const request = NodeHttp.request(
          `${route.baseUrl}/responses`,
          { method: "POST", agent, headers: route.headers },
          (response) => {
            response.resume();
            const freed = () => {
              agent.destroy();
              resume(Effect.succeed(response.statusCode));
            };
            // Kept for the next request, or closed; not left half-sent.
            agent.once("free", freed);
            response.socket.once("close", freed);
          },
        );
        request.on("error", () => undefined);
        request.end(Buffer.alloc(30 * 1024 * 1024));
      });
      // undici may see the closed upload before the answer.
      assert.include([413, 502], status);
    }).pipe(Effect.scoped, Effect.provide(relayLayer())),
  );

  it("keeps Codex's loopback requests off a proxy", () => {
    const direct = (environment: NodeJS.ProcessEnv, platform: NodeJS.Platform = "win32") =>
      CodexAttestationRelay.withLoopbackDirect(environment, platform);
    assert.equal(direct({}, "darwin").NO_PROXY, "127.0.0.1");
    assert.deepEqual(direct({ HTTPS_PROXY: "http://p" }), { HTTPS_PROXY: "http://p" });
    assert.equal(direct({ HTTP_PROXY: "http://p", no_proxy: "a" }).NO_PROXY, "a,127.0.0.1");
    // Codex reads a set `NO_PROXY`, even an empty one, before `no_proxy`.
    assert.equal(
      direct({ HTTP_PROXY: "http://p", NO_PROXY: "", no_proxy: "127.0.0.1" }).NO_PROXY,
      "127.0.0.1",
    );
    assert.isUndefined(direct({ ALL_PROXY: "http://p", NO_PROXY: "*" }).no_proxy);
  });

  const codexInstalled =
    NodeChildProcess.spawnSync("codex", ["--version"], { encoding: "utf8" }).status === 0;
  it.live.skipIf(!codexInstalled)("serves the installed Codex, a proxy variable set or not", () =>
    Effect.gen(function* () {
      const model = yield* mockModelServer([{ text: "done" }]);
      const route = yield* routeTo(model.url);
      const home = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "fwai-codex-relay-"));
      yield* Effect.addFinalizer(() =>
        Effect.sync(() =>
          NodeFS.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }),
        ),
      );
      const provider = `{name="mock",base_url="${route.baseUrl}",wire_api="responses",requires_openai_auth=false,supports_websockets=false,http_headers={${Object.entries(
        route.headers,
      )
        .map(([name, value]) => `"${name}"="${value}"`)
        .join(",")}}}`;
      const platform = yield* HostProcess.Platform;
      const exit = yield* Effect.callback<number | null>((resume) => {
        const child = NodeChildProcess.spawn(
          "codex",
          [
            "exec",
            "--skip-git-repo-check",
            "--ephemeral",
            "-m",
            "gpt-5",
            "-c",
            `model_providers.mock=${provider}`,
            "-c",
            'model_provider="mock"',
            "hi",
          ],
          {
            cwd: home,
            stdio: "ignore",
            env: CodexAttestationRelay.withLoopbackDirect(
              {
                PATH: COMMAND_PATH,
                HOME: home,
                CODEX_HOME: home,
                HTTP_PROXY: "http://127.0.0.1:1",
              },
              platform,
            ),
          },
        );
        child.once("exit", (code) => resume(Effect.succeed(code)));
      });
      assert.equal(exit, 0);
      assert.equal(model.modelCalls()[0]?.headers["x-fwai-attestation"], "signed");
    }).pipe(Effect.scoped, Effect.provide(relayLayer())),
  );
});
