// oxlint-disable effecttsgo/node-builtin-import -- Runs the rendered shim in a real Node process against a local WebSocket server.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeWS from "@effect/platform-node/NodeWS";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { dialAgent, shimExitCode, UploadLimiter } from "./agentTransport.ts";
import { renderShimScript, SHIM_PORT_ENV, SHIM_SOCKET_ENV, SHIM_TOKEN_ENV } from "./sshShim.ts";
import { type ShimServer, type ShimSession, startShimServer } from "./shimServer.ts";

const AGENT_COMMAND = ".mutagen/agents/0.18.1/mutagen-agent synchronizer --log-level=info";
const TOKEN = "t".repeat(64);
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).toReversed()) await cleanup();
});

const tempDir = () => {
  // Short: a Unix socket path must stay under ~104 bytes.
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "fws-"));
  cleanups.push(() => NodeFS.rmSync(dir, { recursive: true, force: true }));
  return dir;
};

type Transport = "unix-socket" | "loopback-tcp";

interface ShimTarget {
  readonly env: Record<string, string>;
  readonly scriptPath: string;
}

const startServer = async (
  onSession: (session: ShimSession) => void,
  transport: Transport = "unix-socket",
): Promise<ShimTarget> => {
  const dir = tempDir();
  const scriptPath = NodePath.join(dir, "shim.cjs");
  NodeFS.writeFileSync(scriptPath, renderShimScript());
  const server: ShimServer = await startShimServer({
    listen:
      transport === "unix-socket"
        ? { type: "unix-socket", path: NodePath.join(dir, "s.sock") }
        : { type: "loopback-tcp" },
    token: TOKEN,
    onSession,
  });
  cleanups.push(() => server.close());
  const { address } = server;
  return {
    scriptPath,
    env:
      address.type === "unix-socket"
        ? { [SHIM_SOCKET_ENV]: address.path }
        : { [SHIM_PORT_ENV]: String(address.port) },
  };
};

const runShim = (
  input: ShimTarget & { token?: string },
  args: ReadonlyArray<string>,
  stdin: string,
) =>
  new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) => {
    const child = NodeChildProcess.spawn(process.execPath, [input.scriptPath, ...args], {
      env: { ...process.env, ...input.env, [SHIM_TOKEN_ENV]: input.token ?? TOKEN },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.on("close", (code) => resolve({ code, stdout, stderr }));
    // The shim may exit before reading everything.
    child.stdin.on("error", () => undefined);
    child.stdin.end(stdin);
  });

/**
 * A stand-in for the sync agent endpoint (apps/server/src/fwai/sync/README.md): upper-cases what
 * it receives, pings once, and exits with 7 when it sees "bye".
 */
const startAgentServer = async (
  options: { silent?: boolean; refuse?: { status: number; body: string } } = {},
) => {
  const urls: Array<string> = [];
  const pongs: Array<string> = [];
  const server = await new Promise<NodeWS.WebSocketServer>((resolve) => {
    const created: NodeWS.WebSocketServer = new NodeWS.WebSocketServer(
      {
        host: "127.0.0.1",
        port: 0,
        autoPong: !options.silent,
        verifyClient: (_info, done) =>
          options.refuse ? done(false, options.refuse.status, options.refuse.body) : done(true),
      },
      () => resolve(created),
    );
  });
  server.on("connection", (socket, request) => {
    urls.push(request.url ?? "");
    let received = "";
    socket.on("message", (data, isBinary) => {
      if (!isBinary) {
        pongs.push(String(data));
        return;
      }
      received += String(data);
      socket.send(Buffer.from(String(data).toUpperCase()), { binary: true });
      if (received.includes("bye")) {
        socket.send(JSON.stringify({ type: "exit", code: 7, signal: null }));
        socket.close(1000);
      }
    });
    if (options.silent) return;
    socket.send(JSON.stringify({ type: "ping" }));
    socket.send(JSON.stringify({ type: "stderr", data: "agent says hi\n" }));
  });
  const address = server.address();
  const port = typeof address === "object" && address !== null ? address.port : 0;
  cleanups.push(
    () =>
      new Promise<void>((done) => {
        for (const client of server.clients) client.terminate();
        server.close(() => done());
      }),
  );
  return { url: `ws://127.0.0.1:${port}/api/fwai/sync/agent?wsTicket=x`, urls, pongs };
};

// Unix socket on macOS and Linux; loopback TCP on Windows, where the Go ssh.exe speaks the same
// protocol and needs the same half-close for the agent's stdin EOF.
describe.each(["unix-socket", "loopback-tcp"] as const)("ssh shim over %s", (transport) => {
  it("bridges stdio to the endpoint and exits with the agent's code", async () => {
    const agent = await startAgentServer();
    const failures: Array<string> = [];
    const shim = await startServer((session) => {
      expect(session.invocation).toMatchObject({ kind: "agent", bindingId: "abcdefgh12" });
      dialAgent({
        url: agent.url,
        session,
        limiter: new UploadLimiter(null),
        onFailure: (message) => failures.push(message),
      });
    }, transport);
    const result = await runShim(
      shim,
      ["ssh", "-oConnectTimeout=5", "fwai-abcdefgh12", AGENT_COMMAND],
      "hello bye",
    );
    expect(result.stdout).toBe("HELLO BYE");
    expect(result.stderr).toContain("agent says hi");
    expect(result.code).toBe(7);
    expect(failures).toEqual([]);
    expect(agent.urls).toHaveLength(1);
    expect(agent.pongs).toContain(JSON.stringify({ type: "pong" }));
  });

  it("refuses the commands Mutagen runs to install an agent", async () => {
    const shim = await startServer((session) => {
      if (session.invocation.kind === "refused") {
        session.writeStderr(`${session.invocation.reason}\n`);
        session.exit(1);
      }
    }, transport);
    const result = await runShim(shim, ["ssh", "fwai-abcdefgh12", "uname -s -m"], "");
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("is not run");
  });

  it("closes a shim that does not present the run's token, without an answer", async () => {
    let sessions = 0;
    const shim = await startServer(() => sessions++, transport);
    const result = await runShim(
      { ...shim, token: "wrong" },
      ["ssh", "fwai-abcdefgh12", AGENT_COMMAND],
      "",
    );
    expect(result.code).toBe(1);
    expect(result.stdout).toBe("");
    expect(sessions).toBe(0);
  });

  it("ends the session when the endpoint goes silent", async () => {
    const agent = await startAgentServer({ silent: true });
    const failures: Array<string> = [];
    const shim = await startServer(
      (session) =>
        dialAgent({
          url: agent.url,
          session,
          limiter: new UploadLimiter(null),
          onFailure: (message) => failures.push(message),
          deadAfterMs: 100,
        }),
      transport,
    );
    const result = await runShim(shim, ["ssh", "fwai-abcdefgh12", AGENT_COMMAND], "");
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("stopped answering");
    expect(failures).toContain("the cloud environment stopped answering");
  });

  it("tells Mutagen why the endpoint refused the upgrade", async () => {
    const agent = await startAgentServer({ refuse: { status: 403, body: "" } });
    const failures: Array<string> = [];
    const shim = await startServer(
      (session) =>
        dialAgent({
          url: agent.url,
          session,
          limiter: new UploadLimiter(null),
          onFailure: (message) => failures.push(message),
        }),
      transport,
    );
    const result = await runShim(shim, ["ssh", "fwai-abcdefgh12", AGENT_COMMAND], "");
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("may not sync files here");
    expect(failures).toHaveLength(1);
  });

  it("never exits 126 or 127, which would send Mutagen to install an agent", () => {
    expect(shimExitCode(0, null)).toBe(0);
    expect(shimExitCode(127, null)).toBe(1);
    expect(shimExitCode(126, null)).toBe(1);
    expect(shimExitCode(null, "SIGTERM")).toBe(143);
    expect(shimExitCode(null, "SIGWHAT")).toBe(1);
  });
});

describe("UploadLimiter", () => {
  it("allows a one-second burst, then paces to the limit", () => {
    let now = 0;
    const limiter = new UploadLimiter(1000, () => now);
    expect(limiter.take(1000)).toBe(0);
    expect(limiter.take(500)).toBe(500);
    now += 500;
    expect(limiter.take(0)).toBe(0);
    expect(limiter.take(1000)).toBe(1000);
  });

  it("does not limit without a rate, and follows a changed rate", () => {
    let now = 0;
    const limiter = new UploadLimiter(null, () => now);
    expect(limiter.take(10_000_000)).toBe(0);
    limiter.setLimit(100);
    now += 1000;
    expect(limiter.take(200)).toBe(1000);
  });
});

describe.each(["unix-socket", "loopback-tcp"] as const)("shim session over %s", (transport) => {
  it("closes after the exit code even while stdin is paused", async () => {
    let markClosed = () => {};
    const closed = new Promise<void>((resolve) => {
      markClosed = resolve;
    });
    const shim = await startServer((session) => {
      session.pauseStdin();
      session.onClose(() => markClosed());
      session.exit(3);
    }, transport);
    const result = await runShim(
      shim,
      ["ssh", "fwai-abcdefgh12", AGENT_COMMAND],
      "x".repeat(1_000_000),
    );
    expect(result.code).toBe(3);
    await closed;
  });
});
