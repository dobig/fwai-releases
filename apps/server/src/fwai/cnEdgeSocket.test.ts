import * as NodeNet from "node:net";

import * as NodeWS from "@effect/platform-node/NodeWS";
import type * as Undici from "undici";
import { afterEach, beforeEach, describe, expect, it } from "@effect/vitest";

import type { CnEdgeRouteNode } from "./cnEdgeFetch.ts";
import { cnEdgeWsOptions, makeCnEdgeWebSocketConstructor } from "./cnEdgeSocket.ts";
import { loadUndici } from "../outboundHttp.ts";

// A local echo server stands in for the edge: the route's connector dials it for whitelisted
// hosts, so a socket that reaches it went through the route.
let server: NodeWS.WebSocketServer;
let port = 0;
let dialed: Array<string> = [];

const route = (): CnEdgeRouteNode => {
  const undici = loadUndici();
  const connector: Undici.buildConnector.connector = (options, callback) => {
    dialed.push(options.hostname);
    const socket = NodeNet.connect(port, "127.0.0.1");
    socket.once("connect", () => callback(null, socket));
    socket.once("error", (error) => callback(error, null));
  };
  return { undici, connector, dispatcher: new undici.Agent({ connect: connector }) };
};

beforeEach(async () => {
  dialed = [];
  server = new NodeWS.WebSocketServer({ port: 0, host: "127.0.0.1" });
  server.on("connection", (socket) => socket.on("message", (data) => socket.send(String(data))));
  await new Promise<void>((resolve) => server.once("listening", resolve));
  port = (server.address() as NodeNet.AddressInfo).port;
});

afterEach(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

const echo = (socket: {
  addEventListener: (type: string, listener: (event: { data?: unknown }) => void) => void;
  send: (data: string) => void;
}) =>
  new Promise<string>((resolve, reject) => {
    socket.addEventListener("open", () => socket.send("ping"));
    socket.addEventListener("message", (event) => resolve(String(event.data)));
    socket.addEventListener("error", () => reject(new Error("socket failed")));
  });

describe("makeCnEdgeWebSocketConstructor", () => {
  it("opens a tunnel host's socket through the edge route", async () => {
    const open = makeCnEdgeWebSocketConstructor(route);
    const socket = open("wss://staging-0123456789abcdef.fwaii-tunnel.com/ws?wsTicket=t");
    expect(await echo(socket as never)).toBe("ping");
    expect(dialed).toEqual(["staging-0123456789abcdef.fwaii-tunnel.com"]);
    socket.close();
  });

  it("leaves other hosts on the platform socket", async () => {
    const open = makeCnEdgeWebSocketConstructor(route);
    const socket = open(`ws://127.0.0.1:${port}/ws`);
    expect(await echo(socket as never)).toBe("ping");
    expect(dialed).toEqual([]);
    socket.close();
  });
});

describe("cnEdgeWsOptions", () => {
  it("connects the sync agent socket through the edge route", async () => {
    const url = "wss://prod-0123456789abcdef.fwaii-tunnel.com/api/fwai/sync/agent?wsTicket=t";
    const socket = new NodeWS.WebSocket(url, { ...cnEdgeWsOptions(url, route) });
    expect(await echo(socket as never)).toBe("ping");
    expect(dialed).toEqual(["prod-0123456789abcdef.fwaii-tunnel.com"]);
    socket.close();
  });

  it("adds nothing for other hosts or with the edge off", () => {
    expect(cnEdgeWsOptions("wss://example.com/x", route)).toEqual({});
    expect(cnEdgeWsOptions("wss://relay.fwaii-tunnel.com/x", () => null)).toEqual({});
  });
});
