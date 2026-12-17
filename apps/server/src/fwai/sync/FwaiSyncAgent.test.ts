// oxlint-disable effecttsgo/node-builtin-import -- writes a stand-in agent script and probes its pid.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import {
  AuthFilesystemWriteScope,
  AuthOrchestrationOperateScope,
  AuthSessionId,
  AuthTerminalOperateScope,
  FWAI_SYNC_AGENT_PATH,
  FwaiSyncAgentServerMessage,
  ThreadShareId,
  type AuthAccountPrincipal,
  type AuthEnvironmentScope,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import {
  HttpClient,
  HttpRouter,
  HttpServer,
  HttpServerRequest,
  HttpServerResponse,
} from "effect/http";
import type * as NetAddress from "effect/net/NetAddress";
import { expect } from "vite-plus/test";

import * as EnvironmentAuth from "../../auth/EnvironmentAuth.ts";
import * as FwaiSyncAgent from "./FwaiSyncAgent.ts";
import * as SyncAgentRoute from "./syncAgentRoute.ts";

const decodeServerMessage = Schema.decodeUnknownSync(
  Schema.fromJsonString(FwaiSyncAgentServerMessage),
);

/**
 * A stand-in agent: `version` prints 0.18.1, any other command records its pid and arguments
 * next to the script and echoes stdin to stdout until stdin ends.
 */
function fakeAgent() {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "fwai-sync-agent-test-"));
  const agentPath = NodePath.join(dir, "mutagen-agent");
  NodeFS.writeFileSync(
    agentPath,
    [
      "#!/bin/sh",
      'dir=$(dirname "$0")',
      'if [ "$1" = version ]; then echo 0.18.1; exit 0; fi',
      'echo "$$" > "$dir/pid"',
      'echo "$@" > "$dir/args"',
      "echo agent-started >&2",
      "exec cat",
    ].join("\n"),
    { mode: 0o755 },
  );
  return {
    agentPath,
    pid: () => Number(NodeFS.readFileSync(NodePath.join(dir, "pid"), "utf8")),
    args: () => NodeFS.readFileSync(NodePath.join(dir, "args"), "utf8").trim(),
    started: () => NodeFS.existsSync(NodePath.join(dir, "pid")),
    [Symbol.dispose]: () => NodeFS.rmSync(dir, { recursive: true, force: true }),
  };
}

const isAlive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

type Received =
  | { readonly kind: "bytes"; readonly text: string }
  | { readonly kind: "message"; readonly message: FwaiSyncAgentServerMessage }
  | { readonly kind: "close"; readonly code: number };

function client(url: string) {
  const socket = new WebSocket(url);
  socket.binaryType = "arraybuffer";
  const received: Received[] = [];
  const waiters: Array<() => void> = [];
  const push = (item: Received) => {
    received.push(item);
    for (const wake of waiters.splice(0)) wake();
  };
  socket.addEventListener("message", ({ data }) =>
    push(
      typeof data === "string"
        ? { kind: "message", message: decodeServerMessage(data) }
        : { kind: "bytes", text: new TextDecoder().decode(data as ArrayBuffer) },
    ),
  );
  socket.addEventListener("close", ({ code }) => push({ kind: "close", code }));
  const opened = new Promise<void>((resolve) => socket.addEventListener("open", () => resolve()));
  return {
    socket,
    opened,
    received,
    /** Resolves once a received item satisfies `match`. */
    until: async (match: (item: Received) => boolean) => {
      for (;;) {
        const found = received.find(match);
        if (found) return found;
        await new Promise<void>((resolve) => waiters.push(resolve));
      }
    },
  };
}

const isClose = (item: Received): item is Extract<Received, { kind: "close" }> =>
  item.kind === "close";

/** Serves `make(options)` on a test route; `served` resolves once each socket's agent is gone. */
const withAgentServer = Effect.fn("test.syncAgent.withServer")(function* (
  options: FwaiSyncAgent.FwaiSyncAgentOptions,
  run: (input: { url: (query: string) => string; served: () => Promise<void> }) => Promise<void>,
) {
  const agent = yield* FwaiSyncAgent.make(options);
  // Counts sockets whose agent is gone; each `served()` waits for one more.
  let completed = 0;
  let awaited = 0;
  const wakers: Array<() => void> = [];
  const routes = HttpRouter.add(
    "GET",
    FWAI_SYNC_AGENT_PATH,
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const query = Object.fromEntries(new URL(request.url, "http://x").searchParams);
      const socket = yield* request.upgrade;
      yield* agent.serve(socket, { sessionId: "session-1", query });
      completed++;
      for (const wake of wakers.splice(0)) wake();
      return HttpServerResponse.empty();
    }),
  );
  yield* Layer.build(HttpRouter.serve(routes, { disableLogger: true, disableListenLog: true }));
  const server = yield* HttpServer.HttpServer;
  const address = server.address as NetAddress.InetAddress;
  const host = address._tag === "InetAddressV6" ? "[::1]" : "127.0.0.1";
  yield* Effect.promise(() =>
    run({
      url: (query) => `ws://${host}:${address.port}${FWAI_SYNC_AGENT_PATH}?${query}`,
      served: async () => {
        const target = ++awaited;
        while (completed < target) await new Promise<void>((resolve) => wakers.push(resolve));
      },
    }),
  );
});

const runWith = (
  options: Omit<FwaiSyncAgent.FwaiSyncAgentOptions, "agentPath"> & { agentPath?: string },
  test: (
    agent: ReturnType<typeof fakeAgent>,
    server: { url: (query: string) => string; served: () => Promise<void> },
  ) => Promise<void>,
) => {
  const agent = fakeAgent();
  return withAgentServer({ agentPath: agent.agentPath, ...options }, (server) =>
    test(agent, server),
  ).pipe(
    Effect.scoped,
    Effect.provide(Layer.mergeAll(NodeHttpServer.layerTest, NodeServices.layer)),
    Effect.ensuring(Effect.sync(() => agent[Symbol.dispose]())),
  );
};

const SYNCHRONIZER = "mutagenVersion=0.18.1&command=synchronizer";

it.live("relays the agent's stdio and reports its exit after stdin ends", () =>
  runWith({}, async (agent, server) => {
    const connection = client(server.url(`${SYNCHRONIZER}&logLevel=debug`));
    await connection.opened;
    connection.socket.send(new TextEncoder().encode("hello"));
    await connection.until((item) => item.kind === "bytes" && item.text === "hello");
    await connection.until(
      (item) =>
        item.kind === "message" &&
        item.message.type === "stderr" &&
        item.message.data.includes("agent-started"),
    );
    expect(agent.args()).toBe("synchronizer --log-level=debug");
    connection.socket.send(JSON.stringify({ type: "eof" }));
    await connection.until(isClose);
    await server.served();
    expect(connection.received.filter((item) => item.kind !== "bytes").slice(-2)).toEqual([
      { kind: "message", message: { type: "exit", code: 0, signal: null } },
      { kind: "close", code: 1000 },
    ]);
    expect(isAlive(agent.pid())).toBe(false);
  }),
);

it.live("stops the agent when the client goes away", () =>
  runWith({}, async (agent, server) => {
    const connection = client(server.url(SYNCHRONIZER));
    await connection.opened;
    connection.socket.send(new TextEncoder().encode("ping"));
    await connection.until((item) => item.kind === "bytes");
    const pid = agent.pid();
    expect(isAlive(pid)).toBe(true);
    connection.socket.close();
    await server.served();
    expect(isAlive(pid)).toBe(false);
  }),
);

it.live("stops the agent when the client falls silent", () =>
  runWith({ pingIntervalMs: 20, idleTimeoutMs: 60 }, async (agent, server) => {
    const connection = client(server.url(SYNCHRONIZER));
    const closed = await connection.until(isClose);
    await server.served();
    expect(closed).toEqual({ kind: "close", code: 4408 });
    expect(connection.received).toContainEqual({ kind: "message", message: { type: "ping" } });
    expect(isAlive(agent.pid())).toBe(false);
  }),
);

it.live.each([
  {
    name: "a different Mutagen release",
    query: "mutagenVersion=0.18.0&command=synchronizer",
    code: "version_mismatch",
    close: 4409,
  },
  {
    name: "the forwarder",
    query: "mutagenVersion=0.18.1&command=forwarder",
    code: "invalid_request",
    close: 4400,
  },
  {
    name: "the installer",
    query: "mutagenVersion=0.18.1&command=install",
    code: "invalid_request",
    close: 4400,
  },
  {
    name: "an unknown log level",
    query: `${SYNCHRONIZER}&logLevel=--help`,
    code: "invalid_request",
    close: 4400,
  },
  { name: "no version", query: "command=synchronizer", code: "invalid_request", close: 4400 },
] as const)("refuses $name without starting the agent", ({ query, code, close }) =>
  runWith({}, async (agent, server) => {
    const connection = client(server.url(query));
    await connection.until(isClose);
    await server.served();
    expect(connection.received).toEqual([
      { kind: "message", message: { type: "error", code, message: expect.any(String) } },
      { kind: "close", code: close },
    ]);
    expect(agent.started()).toBe(false);
  }),
);

it.live("accepts a client build of the same release", () =>
  runWith({}, async (agent, server) => {
    const connection = client(server.url("mutagenVersion=0.18.1-fwai.1&command=synchronizer"));
    await connection.opened;
    connection.socket.send(new TextEncoder().encode("x"));
    await connection.until((item) => item.kind === "bytes");
    expect(agent.started()).toBe(true);
    connection.socket.close();
    await server.served();
  }),
);

it.live("reports a missing agent", () =>
  runWith({ agentPath: "/nonexistent/fwai-sync-ep-test/mutagen-agent" }, async (_agent, server) => {
    const connection = client(server.url(SYNCHRONIZER));
    await connection.until(isClose);
    await server.served();
    expect(connection.received.at(-1)).toEqual({ kind: "close", code: 4503 });
    expect(connection.received[0]).toMatchObject({
      kind: "message",
      message: { type: "error", code: "agent_unavailable" },
    });
  }),
);

it.live("caps the agents one session runs at once", () =>
  runWith({ maxPerSession: 1 }, async (agent, server) => {
    const first = client(server.url(SYNCHRONIZER));
    await first.opened;
    first.socket.send(new TextEncoder().encode("x"));
    await first.until((item) => item.kind === "bytes");

    const second = client(server.url(SYNCHRONIZER));
    expect(await second.until(isClose)).toEqual({ kind: "close", code: 4429 });
    await server.served();

    first.socket.close();
    await server.served();
    expect(isAlive(agent.pid())).toBe(false);

    // The slot is free again once the first agent is gone.
    const third = client(server.url(SYNCHRONIZER));
    await third.opened;
    third.socket.send(new TextEncoder().encode("y"));
    await third.until((item) => item.kind === "bytes" && item.text === "y");
    third.socket.close();
    await server.served();
  }),
);

// The route itself: who may open the socket at all.
const owner: AuthAccountPrincipal = { accountId: "user-alice", organization: null };
const collaborator: AuthAccountPrincipal = {
  accountId: "user-bob",
  organization: null,
  shareIds: [ThreadShareId.make("share:bob")],
};
const ownerScopes = [
  AuthOrchestrationOperateScope,
  AuthTerminalOperateScope,
  AuthFilesystemWriteScope,
];

const authenticateAs =
  (session: {
    readonly authenticated: boolean;
    readonly scopes?: ReadonlyArray<AuthEnvironmentScope>;
    readonly principal?: AuthAccountPrincipal;
  }): EnvironmentAuth.EnvironmentAuth["Service"]["authenticateWebSocketUpgrade"] =>
  () =>
    session.authenticated
      ? Effect.succeed({
          sessionId: AuthSessionId.make("session-sync"),
          subject: "desktop",
          method: "bearer-access-token",
          scopes: session.scopes ?? ownerScopes,
          ...(session.principal ? { principal: session.principal } : {}),
        } satisfies EnvironmentAuth.AuthenticatedSession)
      : Effect.fail(new EnvironmentAuth.ServerAuthMissingCredentialError({}));

const routeStatus = (session: Parameters<typeof authenticateAs>[0]) =>
  Effect.gen(function* () {
    let served = false;
    const services = yield* Layer.build(
      HttpRouter.serve(
        SyncAgentRoute.makeRoute(authenticateAs(session), () =>
          Effect.sync(() => void (served = true)),
        ),
        { disableListenLog: true, disableLogger: true },
      ).pipe(Layer.provideMerge(NodeHttpServer.layerTest)),
    );
    const response = yield* Context.get(services, HttpClient.HttpClient).get(
      `${FWAI_SYNC_AGENT_PATH}?${SYNCHRONIZER}`,
    );
    return { status: response.status, served };
  }).pipe(Effect.scoped);

it.effect("refuses sessions that may not run the agent before upgrading", () =>
  Effect.gen(function* () {
    expect(yield* routeStatus({ authenticated: false })).toEqual({ status: 401, served: false });
    expect(
      yield* routeStatus({ authenticated: true, scopes: [AuthOrchestrationOperateScope] }),
    ).toEqual({ status: 403, served: false });
    expect(
      yield* routeStatus({
        authenticated: true,
        scopes: [AuthOrchestrationOperateScope, AuthTerminalOperateScope],
      }),
    ).toEqual({ status: 403, served: false });
  }),
);

it.effect("refuses a collaborator on a shared environment, even with the owner's scopes", () =>
  Effect.gen(function* () {
    expect(yield* routeStatus({ authenticated: true, principal: collaborator })).toEqual({
      status: 403,
      served: false,
    });
  }),
);

it.live("hands an owner's socket to the agent without its credentials", () =>
  Effect.gen(function* () {
    let seen: { sessionId: string; query: Record<string, string> } | undefined;
    yield* Layer.build(
      HttpRouter.serve(
        SyncAgentRoute.makeRoute(
          authenticateAs({ authenticated: true, principal: owner }),
          (_socket, input) => Effect.sync(() => void (seen = input)),
        ),
        { disableListenLog: true, disableLogger: true },
      ),
    );
    const server = yield* HttpServer.HttpServer;
    const address = server.address as NetAddress.InetAddress;
    const host = address._tag === "InetAddressV6" ? "[::1]" : "127.0.0.1";
    const connection = client(
      `ws://${host}:${address.port}${FWAI_SYNC_AGENT_PATH}?${SYNCHRONIZER}&wsTicket=secret&dpop=proof`,
    );
    yield* Effect.promise(() => connection.until(isClose));
    expect(seen).toEqual({
      sessionId: "session-sync",
      query: { mutagenVersion: "0.18.1", command: "synchronizer" },
    });
  }).pipe(Effect.scoped, Effect.provide(NodeHttpServer.layerTest)),
);

// A git command in a synced repository turns sync away until it ends.
const gitGate = () => {
  let busy = false;
  const listeners = new Set<() => void>();
  return {
    isBusy: () => busy,
    onBusy: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    start: () => {
      busy = true;
      for (const listener of listeners) listener();
    },
  };
};

it.live("refuses to start an agent while git runs in the environment", () => {
  const gate = gitGate();
  gate.start();
  return runWith({ gitActivity: gate }, async (agent, server) => {
    const connection = client(server.url(SYNCHRONIZER));
    const closed = await connection.until(isClose);
    await server.served();
    expect(closed).toEqual({ kind: "close", code: 4423 });
    expect(connection.received).toContainEqual({
      kind: "message",
      message: expect.objectContaining({ type: "error", code: "git_busy" }),
    });
    expect(agent.started()).toBe(false);
  });
});

it.live("stops a running agent when a git command starts", () => {
  const gate = gitGate();
  return runWith({ gitActivity: gate }, async (agent, server) => {
    const connection = client(server.url(SYNCHRONIZER));
    await connection.opened;
    connection.socket.send(new TextEncoder().encode("ping"));
    await connection.until((item) => item.kind === "bytes");
    const pid = agent.pid();
    gate.start();
    const closed = await connection.until(isClose);
    await server.served();
    expect(closed).toEqual({ kind: "close", code: 4423 });
    expect(isAlive(pid)).toBe(false);
  });
});
