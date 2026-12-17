// oxlint-disable effecttsgo/global-timers -- Imperative WebSocket callbacks own their liveness, probe and pacing timers.
import * as NodeWS from "@effect/platform-node/NodeWS";
import {
  FWAI_SYNC_AGENT_PING_INTERVAL_MS,
  type FwaiSyncAgentClientMessage,
  type FwaiSyncAgentLogLevel,
} from "@t3tools/contracts";

import { cnEdgeWsOptions } from "../cnEdgeSocket.ts";
import type { ShimSession } from "./shimServer.ts";

// The client side of the environment's sync agent socket; the protocol is written up in
// apps/server/src/fwai/sync/README.md. Mutagen's own protocol has no heartbeat: the server pings
// every 10 s, so any frame proves the link, and silence past DEAD_AFTER_MS means it is gone.

const DEAD_AFTER_MS = 2 * FWAI_SYNC_AGENT_PING_INTERVAL_MS;
const PROBE_TIMEOUT_MS = 5_000;
const CONNECT_TIMEOUT_MS = 15_000;
// Stop reading the shim while this much is queued for the socket.
const SEND_HIGH_WATER_BYTES = 4 * 1024 * 1024;
const UNEXPECTED_BODY_MAX_BYTES = 4096;
const STDIN_EOF_GRACE_MS = 2_000;
// Mutagen installs an agent over scp after a 126/127 exit, which this transport cannot do.
export const FAILURE_EXIT_CODE = 1;

const SIGNAL_NUMBERS: Record<string, number> = {
  SIGHUP: 1,
  SIGINT: 2,
  SIGQUIT: 3,
  SIGABRT: 6,
  SIGKILL: 9,
  SIGSEGV: 11,
  SIGPIPE: 13,
  SIGTERM: 15,
};

/** The shim's exit code for the agent's: a signal is 128 + its number, never 126 or 127. */
export const shimExitCode = (code: number | null, signal: string | null): number => {
  const value =
    code ??
    (signal !== null && SIGNAL_NUMBERS[signal] !== undefined ? 128 + SIGNAL_NUMBERS[signal] : 1);
  return value === 126 || value === 127 ? FAILURE_EXIT_CODE : value;
};

export const agentUrl = (
  base: string,
  input: { readonly mutagenVersion: string; readonly logLevel: FwaiSyncAgentLogLevel | null },
) => {
  const url = new URL(base);
  url.searchParams.set("mutagenVersion", input.mutagenVersion);
  url.searchParams.set("command", "synchronizer");
  if (input.logLevel !== null) url.searchParams.set("logLevel", input.logLevel);
  return url.toString();
};

/** Token bucket for the upload direction. `take` answers how long to wait before sending more. */
export class UploadLimiter {
  private tokens: number;
  private last: number;
  private bytesPerSecond: number | null;
  private readonly now: () => number;

  constructor(bytesPerSecond: number | null, now: () => number = Date.now) {
    this.bytesPerSecond = bytesPerSecond;
    this.now = now;
    this.last = now();
    this.tokens = bytesPerSecond ?? 0;
  }

  setLimit(bytesPerSecond: number | null) {
    this.bytesPerSecond = bytesPerSecond;
    this.tokens = Math.min(this.tokens, bytesPerSecond ?? 0);
  }

  /** Spends `bytes` and returns the delay in milliseconds before the next send. */
  take(bytes: number): number {
    const rate = this.bytesPerSecond;
    if (rate === null || rate <= 0) return 0;
    const now = this.now();
    // A one-second burst at most, so a long idle does not allow a flood.
    this.tokens = Math.min(rate, this.tokens + ((now - this.last) / 1000) * rate);
    this.last = now;
    this.tokens -= bytes;
    return this.tokens >= 0 ? 0 : Math.ceil((-this.tokens / rate) * 1000);
  }
}

export interface AgentConnection {
  /** Checks the link now (a network change); closes it when nothing answers in time. */
  readonly probe: () => void;
  readonly close: (reason: string) => void;
}

export interface DialInput {
  readonly url: string;
  readonly session: ShimSession;
  readonly limiter: UploadLimiter;
  /** `code` is the environment's refusal code, e.g. `git_busy`. */
  readonly onFailure: (message: string, code?: string) => void;
  readonly onOpen?: () => void;
  readonly deadAfterMs?: number;
  readonly probeTimeoutMs?: number;
}

const HTTP_REFUSALS: Record<number, string> = {
  401: "the environment did not accept this app's sign-in",
  403: "this session may not sync files here (it needs terminal and file write access, as the owner)",
};

const send = (socket: NodeWS.WebSocket, message: FwaiSyncAgentClientMessage) => {
  if (socket.readyState === NodeWS.WebSocket.OPEN) socket.send(JSON.stringify(message));
};

/** Bridges one shim session to the endpoint until either side goes away. */
export const dialAgent = (input: DialInput): AgentConnection => {
  const { session, limiter } = input;
  const deadAfterMs = input.deadAfterMs ?? DEAD_AFTER_MS;
  const probeMs = input.probeTimeoutMs ?? PROBE_TIMEOUT_MS;
  const socket = new NodeWS.WebSocket(input.url, {
    handshakeTimeout: CONNECT_TIMEOUT_MS,
    ...cnEdgeWsOptions(input.url),
  });
  socket.binaryType = "nodebuffer";
  let exitCode: number | null = null;
  let refused = false;
  let finished = false;
  let deadTimer: ReturnType<typeof setTimeout> | undefined;
  let probeTimer: ReturnType<typeof setTimeout> | undefined;
  let resumeTimer: ReturnType<typeof setTimeout> | undefined;
  let stdinPaused = false;
  let socketError: string | null = null;

  const fail = (message: string, code?: string) => {
    session.writeStderr(`fwai sync: ${message}\n`);
    input.onFailure(message, code);
  };

  const stopTimers = () => {
    clearTimeout(deadTimer);
    clearTimeout(probeTimer);
    clearTimeout(resumeTimer);
  };

  const finish = (code: number) => {
    if (finished) return;
    finished = true;
    stopTimers();
    socket.removeAllListeners("close");
    if (socket.readyState !== NodeWS.WebSocket.CLOSED) socket.terminate();
    session.exit(code);
  };

  const dead = (message: string) => {
    fail(message);
    finish(FAILURE_EXIT_CODE);
  };

  const heard = () => {
    clearTimeout(probeTimer);
    probeTimer = undefined;
    clearTimeout(deadTimer);
    deadTimer = setTimeout(() => dead("the cloud environment stopped answering"), deadAfterMs);
  };

  const probe = () => {
    if (finished || probeTimer !== undefined) return;
    if (socket.readyState === NodeWS.WebSocket.OPEN) socket.ping();
    // Any frame (a pong, the server's ping, data) clears this. A handshake still pending is
    // likely lost with the old route.
    probeTimer = setTimeout(
      () =>
        dead(
          socket.readyState === NodeWS.WebSocket.OPEN
            ? "the cloud environment stopped answering"
            : "the cloud environment did not answer",
        ),
      probeMs,
    );
  };

  socket.on("error", (error) => {
    socketError = error.message;
  });

  socket.on("unexpected-response", (_request, response) => {
    const chunks: Array<Buffer> = [];
    let size = 0;
    response.on("data", (chunk: Buffer) => {
      if (size < UNEXPECTED_BODY_MAX_BYTES) chunks.push(chunk);
      size += chunk.length;
    });
    response.on("end", () => {
      const status = response.statusCode ?? 0;
      const body = Buffer.concat(chunks).toString("utf8").trim().slice(0, 300);
      dead(
        HTTP_REFUSALS[status] ??
          `the cloud environment refused sync (HTTP ${status})${body ? `: ${body}` : ""}`,
      );
    });
    response.on("error", () => finish(FAILURE_EXIT_CODE));
  });

  socket.on("open", () => {
    clearTimeout(probeTimer);
    probeTimer = undefined;
    heard();
    input.onOpen?.();
    session.onStdin((chunk) => {
      if (socket.readyState !== NodeWS.WebSocket.OPEN) return;
      socket.send(chunk, { binary: true });
      const delay = limiter.take(chunk.length);
      const backlogged = socket.bufferedAmount > SEND_HIGH_WATER_BYTES;
      if ((delay > 0 || backlogged) && !stdinPaused) {
        stdinPaused = true;
        session.pauseStdin();
        const resume = () => {
          if (finished) return;
          if (socket.bufferedAmount > SEND_HIGH_WATER_BYTES) {
            resumeTimer = setTimeout(resume, 20);
            return;
          }
          stdinPaused = false;
          session.resumeStdin();
        };
        resumeTimer = setTimeout(resume, Math.max(delay, backlogged ? 20 : 0));
      }
    });
    // A WebSocket cannot half-close: tell the endpoint, and give the agent a moment to finish.
    session.onStdinEnd(() => {
      send(socket, { type: "eof" });
      resumeTimer = setTimeout(() => finish(exitCode ?? 0), STDIN_EOF_GRACE_MS);
    });
  });

  socket.on("pong", heard);

  socket.on("message", (data, isBinary) => {
    heard();
    if (isBinary) {
      const chunk = Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data as Buffer);
      if (!session.writeStdout(chunk)) {
        socket.pause();
        session.onDrain(() => socket.resume());
      }
      return;
    }
    let message: {
      type?: unknown;
      data?: unknown;
      code?: unknown;
      signal?: unknown;
      message?: unknown;
    };
    try {
      message = JSON.parse(String(data));
    } catch {
      return;
    }
    if (message.type === "ping") {
      send(socket, { type: "pong" });
    } else if (message.type === "stderr" && typeof message.data === "string") {
      session.writeStderr(message.data);
    } else if (message.type === "exit") {
      exitCode = shimExitCode(
        typeof message.code === "number" ? message.code : null,
        typeof message.signal === "string" ? message.signal : null,
      );
    } else if (message.type === "error") {
      refused = true;
      fail(
        typeof message.message === "string"
          ? message.message
          : `the cloud environment refused sync (${String(message.code)})`,
        typeof message.code === "string" ? message.code : undefined,
      );
    }
  });

  socket.on("close", (code) => {
    if (exitCode === null && !refused && code !== 1000) {
      fail(
        socketError === null ? `the connection closed (${code})` : `cannot connect: ${socketError}`,
      );
    }
    finish(exitCode ?? FAILURE_EXIT_CODE);
  });

  session.onClose(() => {
    finished = true;
    stopTimers();
    socket.removeAllListeners("close");
    if (socket.readyState !== NodeWS.WebSocket.CLOSED) socket.terminate();
  });

  return {
    probe,
    close: (reason) => {
      fail(reason);
      finish(FAILURE_EXIT_CODE);
    },
  };
};
