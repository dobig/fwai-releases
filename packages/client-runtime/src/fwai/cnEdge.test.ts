import { EnvironmentId } from "@t3tools/contracts";
import { RelayEnvironmentStatusScope } from "@t3tools/contracts/relay";
import { CN_EDGE_CONNECT_TIMEOUT_MS, CN_EDGE_RETRY_AFTER_MS } from "@t3tools/shared/fwaiCnEdge";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Socket from "effect/socket/Socket";
import { afterEach, describe, expect, it, vi } from "@effect/vitest";

import * as ManagedRelay from "../relay/managedRelay.ts";
import * as RpcHttp from "../rpc/http.ts";
import {
  CnEdgeWebSocket,
  installCnEdge,
  makeCnEdgeFetch,
  makeCnEdgeRoute,
  withCnEdgeWebSocket,
} from "./cnEdge.ts";

const EDGE_HEALTH = "https://edge.cn.fwaii.com/health";

function makeRoute(probe: (init: RequestInit | undefined) => Promise<Response>) {
  let now = 0;
  const logged: Array<unknown> = [];
  const route = makeCnEdgeRoute({
    // Like the browser's fetch, refuses any `this` but the global one.
    fetch: function (this: unknown, _input, init) {
      if (this !== undefined && this !== globalThis) throw new TypeError("Illegal invocation");
      return probe(init);
    },
    now: () => now,
    log: (cause) => logged.push(cause),
  });
  return {
    route,
    logged,
    advance: (millis: number) => {
      now += millis;
    },
  };
}

function recordingFetch(answer: (url: string, init?: RequestInit) => Promise<Response>) {
  const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
  const fetch: typeof globalThis.fetch = (input, init) => {
    const url = String(input);
    calls.push({ url, init });
    return answer(url, init);
  };
  return { fetch, calls };
}

describe("makeCnEdgeFetch", () => {
  it.effect("signs relay requests for the tunnel host and sends them to the edge", () => {
    const { route } = makeRoute(() => Promise.resolve(new Response("ok")));
    route.health.succeeded();
    const base = recordingFetch((url) =>
      Promise.resolve(
        url.endsWith("/v1/client/dpop-token")
          ? Response.json({
              access_token: "relay-token",
              issued_token_type: "urn:ietf:params:oauth:token-type:access_token",
              token_type: "DPoP",
              expires_in: 1_800,
              scope: RelayEnvironmentStatusScope,
            })
          : new Response("{}", { status: 500 }),
      ),
    );
    const layer = ManagedRelay.layer({
      relayUrl: "https://relay.fwaii-tunnel.com",
      clientId: "t3-web",
    }).pipe(
      Layer.provide(
        Layer.succeed(
          ManagedRelay.ManagedRelayDpopSigner,
          ManagedRelay.ManagedRelayDpopSigner.of({
            thumbprint: Effect.succeed("thumbprint"),
            createProof: (input) => Effect.succeed(`proof for ${input.method} ${input.url}`),
          }),
        ),
      ),
      Layer.provide(RpcHttp.layerRemoteHttpClient(makeCnEdgeFetch(base.fetch, route))),
    );
    return Effect.gen(function* () {
      const relay = yield* ManagedRelay.ManagedRelayClient;
      yield* relay
        .getEnvironmentStatus({
          clerkToken: [{ alg: "RS256" }, { sub: "user-1", nonce: "n" }]
            .map((part) => btoa(JSON.stringify(part)).replace(/=+$/u, ""))
            .concat("c2ln")
            .join("."),
          scopes: [RelayEnvironmentStatusScope],
          environmentId: EnvironmentId.make("env-1"),
        })
        .pipe(Effect.ignore);

      const signed = base.calls.filter((call) => new Headers(call.init?.headers).has("dpop"));
      expect(signed.map((call) => new URL(call.url).pathname)).toEqual([
        "/v1/client/dpop-token",
        "/v1/environments/env-1/status",
      ]);
      for (const call of signed) {
        const sent = new URL(call.url);
        expect(sent.hostname).toBe("relay.cn.fwaii.com");
        expect(new Headers(call.init?.headers).get("dpop")).toBe(
          `proof for ${call.init?.method} https://relay.fwaii-tunnel.com${sent.pathname}`,
        );
      }
    }).pipe(Effect.provide(layer));
  });

  it("sends a request the edge fails again directly, then stays direct for a while", async () => {
    const { route, logged, advance } = makeRoute(() => Promise.resolve(new Response("ok")));
    route.health.succeeded();
    const base = recordingFetch((url) =>
      url.includes(".cn.fwaii.com")
        ? Promise.reject(new TypeError("Failed to fetch"))
        : Promise.resolve(new Response("direct")),
    );
    const fetch = makeCnEdgeFetch(base.fetch, route);
    const init = { method: "GET", headers: { dpop: "proof" } };

    const response = await fetch("https://staging-0123456789abcdef.fwaii-tunnel.com/api/x", init);
    expect(await response.text()).toBe("direct");
    expect(base.calls.map((call) => call.url)).toEqual([
      "https://staging-0123456789abcdef.cn.fwaii.com/api/x",
      "https://staging-0123456789abcdef.fwaii-tunnel.com/api/x",
    ]);
    expect(base.calls[1]!.init).toBe(init);
    expect(logged).toHaveLength(1);

    await fetch("https://relay-staging.fwaii-tunnel.com/v1/x");
    expect(base.calls.at(-1)!.url).toBe("https://relay-staging.fwaii-tunnel.com/v1/x");

    advance(CN_EDGE_RETRY_AFTER_MS);
    await fetch("https://relay-staging.fwaii-tunnel.com/v1/x");
    expect(base.calls.slice(-2).map((call) => call.url)).toEqual([
      "https://relay-staging.cn.fwaii.com/v1/x",
      "https://relay-staging.fwaii-tunnel.com/v1/x",
    ]);
  });

  it("sends a failed POST again only when the edge turns out unreachable", async () => {
    let edgeReachable = true;
    const { route } = makeRoute(() =>
      edgeReachable ? Promise.resolve(new Response(null)) : Promise.reject(new TypeError("down")),
    );
    const base = recordingFetch((url) =>
      url.includes(".cn.fwaii.com")
        ? Promise.reject(new TypeError("Failed to fetch"))
        : Promise.resolve(new Response("direct")),
    );
    const fetch = makeCnEdgeFetch(base.fetch, route);
    const post = { method: "POST", body: "{}" };

    // The edge answers its probe, so the POST may have reached the server: it is not sent twice.
    route.health.succeeded();
    await expect(fetch("https://relay.fwaii-tunnel.com/v1/x", post)).rejects.toThrow(
      "Failed to fetch",
    );
    expect(base.calls.map((call) => call.url)).toEqual(["https://relay.cn.fwaii.com/v1/x"]);

    edgeReachable = false;
    route.health.succeeded();
    const response = await fetch("https://relay.fwaii-tunnel.com/v1/x", post);
    expect(await response.text()).toBe("direct");
    expect(base.calls.map((call) => call.url).slice(1)).toEqual([
      "https://relay.cn.fwaii.com/v1/x",
      "https://relay.fwaii-tunnel.com/v1/x",
    ]);
  });

  it("asks the probe when an edge request has no answer for a few seconds", async () => {
    vi.useFakeTimers();
    let probes = 0;
    const { route } = makeRoute(() => {
      probes += 1;
      return Promise.reject(new TypeError("blackholed"));
    });
    route.health.succeeded();
    const base = recordingFetch((url, init) =>
      url.includes(".cn.fwaii.com")
        ? new Promise<Response>((_resolve, reject) =>
            init?.signal?.addEventListener("abort", () => reject(new Error("aborted"))),
          )
        : Promise.resolve(new Response("direct")),
    );
    const pending = makeCnEdgeFetch(base.fetch, route)("https://relay.fwaii-tunnel.com/v1/x", {
      method: "POST",
      body: "{}",
    });
    await vi.advanceTimersByTimeAsync(CN_EDGE_CONNECT_TIMEOUT_MS - 1);
    expect(probes).toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(await (await pending).text()).toBe("direct");
    expect(probes).toBe(1);
    vi.useRealTimers();
  });

  it("abandons the first edge request when the edge does not answer its probe", async () => {
    const { route } = makeRoute(() => Promise.reject(new TypeError("Failed to fetch")));
    // The edge never answers; like a real fetch, the request ends only when aborted.
    const base = recordingFetch((url, init) =>
      url.includes(".cn.fwaii.com")
        ? new Promise<Response>((_resolve, reject) =>
            init?.signal?.addEventListener("abort", () => reject(new Error("aborted"))),
          )
        : Promise.resolve(new Response("direct")),
    );
    const response = await makeCnEdgeFetch(
      base.fetch,
      route,
    )("https://relay.fwaii-tunnel.com/v1/x");
    expect(await response.text()).toBe("direct");
    expect(route.health.state).toBe("direct");
  });

  it("retries the edge nginx's own gateway errors directly, never the relay's", async () => {
    const { route } = makeRoute(() => Promise.resolve(new Response("ok")));
    route.health.succeeded();
    // nginx rewrites `Server` on everything it proxies; only Cloudflare's answers carry `cf-ray`.
    const base = recordingFetch((url) =>
      Promise.resolve(
        url.includes("relay.cn.fwaii.com")
          ? new Response("bad gateway", { status: 502, headers: { server: "nginx" } })
          : url.includes(".cn.fwaii.com")
            ? new Response("unreachable", {
                status: 503,
                headers: { server: "nginx", "cf-ray": "r" },
              })
            : new Response("direct", { status: 200 }),
      ),
    );
    const fetch = makeCnEdgeFetch(base.fetch, route);
    expect(await (await fetch("https://relay.fwaii-tunnel.com/")).text()).toBe("direct");
    route.health.succeeded();
    route.health.succeeded();
    const post = { method: "POST", body: "{}" };
    expect((await fetch("https://relay.fwaii-tunnel.com/", post)).status).toBe(502);
    route.health.succeeded();
    const upstream = await fetch("https://relay-staging.fwaii-tunnel.com/v1/environments/e/status");
    expect(upstream.status).toBe(503);
    expect(base.calls.map((call) => new URL(call.url).hostname)).toEqual([
      "relay.cn.fwaii.com",
      "relay.fwaii-tunnel.com",
      "relay.cn.fwaii.com",
      "relay-staging.cn.fwaii.com",
    ]);
  });

  it("leaves other hosts and a page's own origin alone", async () => {
    const route = makeCnEdgeRoute({
      fetch: () => Promise.reject(new Error("no probe expected")),
      pageOrigin: "https://prod-0123456789abcdef.fwaii-tunnel.com",
    });
    const base = recordingFetch(() => Promise.resolve(new Response("ok")));
    const fetch = makeCnEdgeFetch(base.fetch, route);
    await fetch("https://api.fwai.space/v1/models");
    await fetch("https://prod-0123456789abcdef.fwaii-tunnel.com/api/x");
    expect(base.calls.map((call) => call.url)).toEqual([
      "https://api.fwai.space/v1/models",
      "https://prod-0123456789abcdef.fwaii-tunnel.com/api/x",
    ]);
  });
});

type Listener = (event: Socket.WebSocketEvent) => void;

class FakeSocket implements Socket.WebSocketLike {
  readyState = 0;
  binaryType = "blob";
  readonly sent: Array<unknown> = [];
  readonly #listeners = new Map<string, Set<Listener>>();
  readonly url: string;
  constructor(url: string) {
    this.url = url;
  }
  addEventListener(type: string, listener: Listener) {
    this.#listeners.set(type, (this.#listeners.get(type) ?? new Set()).add(listener));
  }
  removeEventListener(type: string, listener: Listener) {
    this.#listeners.get(type)?.delete(listener);
  }
  send(data: unknown) {
    this.sent.push(data);
  }
  close() {
    this.readyState = 3;
  }
  emit(type: "open" | "message" | "error" | "close", event: Socket.WebSocketEvent = { type }) {
    if (type === "open") this.readyState = 1;
    if (type === "close") this.readyState = 3;
    for (const listener of this.#listeners.get(type) ?? []) listener(event);
  }
}

function socketFixture() {
  const { route, logged } = makeRoute(() => Promise.resolve(new Response("ok")));
  const opened: Array<FakeSocket> = [];
  const make = withCnEdgeWebSocket(route, (url) => {
    const socket = new FakeSocket(url);
    opened.push(socket);
    return socket;
  });
  return { route, logged, opened, make };
}

describe("CnEdgeWebSocket", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("continues the same connect attempt directly when the edge socket fails", () => {
    const { route, logged, opened, make } = socketFixture();
    const socket = make("wss://relay.fwaii-tunnel.com/v1/shared-threads/events?proof=p");
    const events: Array<string> = [];
    for (const type of ["open", "message", "error", "close"] as const) {
      socket.addEventListener(type, (event) => events.push(`${type}:${String(event.data ?? "")}`));
    }
    (socket as CnEdgeWebSocket).binaryType = "arraybuffer";
    expect(opened.map((s) => s.url)).toEqual([
      "wss://relay.cn.fwaii.com/v1/shared-threads/events?proof=p",
    ]);

    opened[0]!.emit("error");
    opened[0]!.emit("close", { type: "close", code: 1006 });
    expect(opened.map((s) => s.url)).toEqual([
      "wss://relay.cn.fwaii.com/v1/shared-threads/events?proof=p",
      "wss://relay.fwaii-tunnel.com/v1/shared-threads/events?proof=p",
    ]);
    expect(opened[1]!.binaryType).toBe("arraybuffer");
    expect(socket.readyState).toBe(0);
    opened[1]!.emit("open");
    opened[1]!.emit("message", { type: "message", data: "hi" });
    socket.send("ping");
    expect(events).toEqual(["open:", "message:hi"]);
    expect(opened[1]!.sent).toEqual(["ping"]);
    expect(socket.readyState).toBe(1);
    expect(logged).toHaveLength(1);
    expect(route.health.state).toBe("direct");

    // The next reconnect tries the edge first again.
    make("wss://relay.fwaii-tunnel.com/v1/shared-threads/events?proof=q");
    expect(opened.at(-1)!.url).toBe("wss://relay.cn.fwaii.com/v1/shared-threads/events?proof=q");
  });

  it("races a direct socket after a few seconds and keeps a slow edge that opens first", () => {
    vi.useFakeTimers();
    const { route, opened, make } = socketFixture();
    const socket = make("wss://prod-0123456789abcdef.fwaii-tunnel.com/ws?wsTicket=t&dpop=p");
    const events: Array<string> = [];
    socket.addEventListener("open", () => events.push("open"), { once: true });
    socket.addEventListener("error", () => events.push("error"));
    vi.advanceTimersByTime(CN_EDGE_CONNECT_TIMEOUT_MS - 1);
    expect(opened).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(opened.map((s) => s.url)).toEqual([
      "wss://prod-0123456789abcdef.cn.fwaii.com/ws?wsTicket=t&dpop=p",
      "wss://prod-0123456789abcdef.fwaii-tunnel.com/ws?wsTicket=t&dpop=p",
    ]);
    // The slow edge upgrade already spent the proof, so the server refuses the direct one.
    expect(opened[0]!.readyState).toBe(0);
    opened[1]!.emit("error");
    opened[1]!.emit("close", { type: "close", code: 1006 });
    expect(socket.readyState).toBe(0);
    opened[0]!.emit("open");
    expect(events).toEqual(["open"]);
    expect(socket.readyState).toBe(1);
    expect(route.health.state).toBe("edge");
  });

  it("goes direct when the direct socket of the race opens first", () => {
    vi.useFakeTimers();
    const { route, logged, opened, make } = socketFixture();
    const socket = make("wss://relay.fwaii-tunnel.com/ws");
    vi.advanceTimersByTime(CN_EDGE_CONNECT_TIMEOUT_MS);
    opened[1]!.emit("open");
    expect(socket.readyState).toBe(1);
    expect(opened[0]!.readyState).toBe(3);
    // A late open of the dropped edge socket changes nothing.
    opened[0]!.emit("open");
    socket.send("x");
    expect(opened[1]!.sent).toEqual(["x"]);
    expect(route.health.state).toBe("direct");
    expect(logged).toHaveLength(1);
  });

  it("reports one failure only when every socket of the race failed", () => {
    vi.useFakeTimers();
    const { opened, make } = socketFixture();
    const socket = make("wss://relay.fwaii-tunnel.com/ws");
    const events: Array<string> = [];
    socket.addEventListener("error", () => events.push("error"));
    socket.addEventListener("close", (event) => events.push(`close:${event.code}`));
    vi.advanceTimersByTime(CN_EDGE_CONNECT_TIMEOUT_MS);
    opened[0]!.emit("error");
    opened[0]!.emit("close", { type: "close", code: 1006 });
    expect(events).toEqual([]);
    opened[1]!.emit("error");
    opened[1]!.emit("close", { type: "close", code: 1006 });
    expect(events).toEqual(["error", "close:1006"]);
    expect(socket.readyState).toBe(3);
  });

  it("closes a connecting socket without starting a direct one", () => {
    vi.useFakeTimers();
    const { opened, make } = socketFixture();
    const socket = make("wss://relay.fwaii-tunnel.com/ws");
    const closes: Array<number | undefined> = [];
    socket.addEventListener("close", (event) => closes.push(event.code));
    socket.close();
    vi.advanceTimersByTime(CN_EDGE_CONNECT_TIMEOUT_MS * 2);
    expect(opened).toHaveLength(1);
    opened[0]!.emit("close", { type: "close", code: 1006 });
    expect(closes).toEqual([1006]);
  });

  it("stays on an edge socket once it opens", () => {
    vi.useFakeTimers();
    const { route, opened, make } = socketFixture();
    const socket = make("wss://relay.fwaii-tunnel.com/ws");
    const closes: Array<number | undefined> = [];
    socket.addEventListener("close", (event) => closes.push(event.code));
    opened[0]!.emit("open");
    vi.advanceTimersByTime(CN_EDGE_CONNECT_TIMEOUT_MS * 2);
    opened[0]!.emit("close", { type: "close", code: 1001 });
    expect(opened).toHaveLength(1);
    expect(closes).toEqual([1001]);
    expect(route.health.state).toBe("edge");
    expect(socket).toBeInstanceOf(CnEdgeWebSocket);
  });

  it("passes other hosts straight through", () => {
    const { opened, make } = socketFixture();
    const socket = make("wss://localhost:3773/ws");
    expect(socket).toBe(opened[0]);
  });
});

describe("installCnEdge", () => {
  it("leaves fetch and WebSocket alone when T3CODE_FWAI_CN_EDGE is off", () => {
    const fetch = globalThis.fetch;
    const WebSocket = globalThis.WebSocket;
    expect(installCnEdge({ enabled: false })).toBeNull();
    expect(globalThis.fetch).toBe(fetch);
    expect(globalThis.WebSocket).toBe(WebSocket);
  });
});

it("never probes through the page's own fetch more than once at a time", async () => {
  let probes = 0;
  const { route } = makeRoute((init) => {
    probes += 1;
    expect(init?.mode).toBe("no-cors");
    return Promise.resolve(new Response(null));
  });
  await Promise.all([route.probe(), route.probe()]);
  expect(probes).toBe(1);
  expect(EDGE_HEALTH).toContain("edge.cn.fwaii.com");
});
