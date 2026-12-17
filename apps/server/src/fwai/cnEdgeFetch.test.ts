import type * as NodeNet from "node:net";

import { CN_EDGE_RETRY_AFTER_MS, CnEdgeHealth } from "@t3tools/shared/fwaiCnEdge";
import type * as Undici from "undici";
import { describe, expect, it } from "@effect/vitest";

import { installCnEdgeFetch, makeCnEdgeConnector } from "./cnEdgeFetch.ts";

type ConnectOptions = Undici.buildConnector.Options;

const connectTo = (hostname: string): ConnectOptions => ({
  hostname,
  host: hostname,
  protocol: "https:",
  port: "443",
  servername: hostname,
});

function makeFixture(edgeFails: () => boolean) {
  let now = 0;
  const logged: Array<unknown> = [];
  const attempts: Array<{ route: "edge" | "direct"; hostname: string }> = [];
  const resolved: Array<string> = [];
  const health = new CnEdgeHealth({ now: () => now, log: (cause) => logged.push(cause) });
  const socket = {} as NodeNet.Socket;
  const builtWith: Array<Undici.buildConnector.BuildOptions> = [];
  const buildConnector = ((
    options: Undici.buildConnector.BuildOptions & {
      readonly lookup?: NodeNet.LookupFunction;
    },
  ) => {
    builtWith.push(options);
    const route = options.lookup === undefined ? "direct" : "edge";
    return (connect: ConnectOptions, callback: Undici.buildConnector.Callback) => {
      attempts.push({ route, hostname: connect.hostname });
      if (route === "edge") {
        options.lookup!(connect.hostname, { all: true }, () => undefined);
        if (edgeFails()) return callback(new Error("connect ETIMEDOUT"), null);
      }
      callback(null, socket);
    };
  }) as unknown as typeof Undici.buildConnector;
  const lookup = ((hostname: string) => {
    resolved.push(hostname);
  }) as unknown as NodeNet.LookupFunction;
  const connector = makeCnEdgeConnector({ buildConnector, health, lookup });
  const connect = (hostname: string) =>
    new Promise<NodeNet.Socket | null>((resolve, reject) =>
      connector(connectTo(hostname), (error, connected) =>
        error === null ? resolve(connected) : reject(error),
      ),
    );
  return {
    builtWith,
    attempts,
    resolved,
    logged,
    connect,
    advance: (millis: number) => {
      now += millis;
    },
  };
}

describe("makeCnEdgeConnector", () => {
  it("connects whitelisted hosts to the edge's address and leaves others alone", async () => {
    const fixture = makeFixture(() => false);
    await fixture.connect("prod-0123456789abcdef.fwaii-tunnel.com");
    await fixture.connect("relay-db-staging.fwaii-tunnel.com");
    await fixture.connect("api.fwaii.com");
    expect(fixture.attempts).toEqual([
      { route: "edge", hostname: "prod-0123456789abcdef.fwaii-tunnel.com" },
      { route: "direct", hostname: "relay-db-staging.fwaii-tunnel.com" },
      { route: "direct", hostname: "api.fwaii.com" },
    ]);
    // The TLS name stays the tunnel host; only the address lookup asks for the edge.
    expect(fixture.resolved).toEqual(["edge.cn.fwaii.com"]);
  });

  it("negotiates HTTP/1.1 on both routes so WebSockets can upgrade", () => {
    const fixture = makeFixture(() => false);
    expect(fixture.builtWith).toHaveLength(2);
    for (const options of fixture.builtWith) expect(options.allowH2).toBe(false);
  });

  it("connects directly when the edge fails, stays direct for a while, then tries the edge again", async () => {
    let edgeDown = true;
    const fixture = makeFixture(() => edgeDown);
    expect(await fixture.connect("relay.fwaii-tunnel.com")).not.toBeNull();
    await fixture.connect("relay-staging.fwaii-tunnel.com");
    expect(fixture.attempts.map((attempt) => attempt.route)).toEqual(["edge", "direct", "direct"]);
    expect(fixture.logged).toHaveLength(1);

    fixture.advance(CN_EDGE_RETRY_AFTER_MS);
    edgeDown = false;
    await fixture.connect("relay.fwaii-tunnel.com");
    expect(fixture.attempts.at(-1)?.route).toBe("edge");
  });
});

describe("installCnEdgeFetch", () => {
  it("leaves the global fetch alone with T3CODE_FWAI_CN_EDGE=off", () => {
    const platformFetch = globalThis.fetch;
    installCnEdgeFetch({ T3CODE_FWAI_CN_EDGE: "off" });
    expect(globalThis.fetch).toBe(platformFetch);
  });
});
