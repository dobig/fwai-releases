// oxlint-disable effecttsgo/node-builtin-import -- A local socket (Unix or loopback TCP) that carries raw stdio bytes between the shim and the transport.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";

import {
  encodeExitFrame,
  encodeFrame,
  FRAME_MAX_PAYLOAD,
  FRAME_STDERR,
  FRAME_STDOUT,
  parseHeader,
  parseSshInvocation,
  SHIM_HEADER_MAX_BYTES,
  type SshInvocation,
  splitHeader,
} from "./shimProtocol.ts";

/** One `ssh` the daemon started, seen from the main process. */
export interface ShimSession {
  readonly invocation: SshInvocation;
  /** False when the shim is behind; wait for `onDrain` before writing more. */
  readonly writeStdout: (chunk: Uint8Array) => boolean;
  readonly onDrain: (listener: () => void) => void;
  readonly writeStderr: (text: string) => void;
  /** Sends the exit code and closes; the shim exits with it. */
  readonly exit: (code: number) => void;
  readonly onStdin: (listener: (chunk: Buffer) => void) => void;
  readonly onStdinEnd: (listener: () => void) => void;
  readonly pauseStdin: () => void;
  readonly resumeStdin: () => void;
  /** Called once when the shim goes away, whoever closed it. */
  readonly onClose: (listener: () => void) => void;
}

/** Where the server listens: a Unix socket (macOS, Linux) or 127.0.0.1 (Windows). */
export type ShimListen =
  | { readonly type: "unix-socket"; readonly path: string }
  | { readonly type: "loopback-tcp" };

export type ShimAddress =
  | { readonly type: "unix-socket"; readonly path: string }
  | { readonly type: "loopback-tcp"; readonly port: number };

export interface ShimServer {
  readonly address: ShimAddress;
  readonly close: () => Promise<void>;
}

// A loopback port is open to every local user: one that never finishes its header is dropped.
const HEADER_TIMEOUT_MS = 10_000;
const EXIT_LINGER_MS = 5_000;

const sameToken = (expected: Buffer, received: string) => {
  const candidate = Buffer.from(received, "utf8");
  return candidate.length === expected.length && NodeCrypto.timingSafeEqual(candidate, expected);
};

const makeSession = (
  socket: NodeNet.Socket,
  invocation: SshInvocation,
  rest: Buffer,
): ShimSession => {
  let stdinListener: ((chunk: Buffer) => void) | undefined;
  let stdinEndListener: (() => void) | undefined;
  const pendingStdin: Array<Buffer> = rest.length > 0 ? [rest] : [];
  let stdinEnded = false;
  let exited = false;
  let closed = false;
  const closeListeners: Array<() => void> = [];
  const markClosed = () => {
    if (closed) return;
    closed = true;
    for (const listener of closeListeners.splice(0)) listener();
  };
  socket.on("close", markClosed);
  socket.on("error", () => socket.destroy());
  socket.on("data", (chunk: Buffer) => {
    if (exited) return;
    if (stdinListener) stdinListener(chunk);
    else pendingStdin.push(chunk);
  });
  socket.on("end", () => {
    stdinEnded = true;
    if (!exited) stdinEndListener?.();
  });

  const write = (type: number, payload: Uint8Array) => {
    if (closed || socket.writableEnded) return true;
    let ok = true;
    for (let offset = 0; offset < payload.byteLength; offset += FRAME_MAX_PAYLOAD) {
      ok = socket.write(encodeFrame(type, payload.subarray(offset, offset + FRAME_MAX_PAYLOAD)));
    }
    return ok;
  };

  return {
    invocation,
    writeStdout: (chunk) => write(FRAME_STDOUT, chunk),
    onDrain: (listener) => socket.once("drain", listener),
    writeStderr: (text) => void write(FRAME_STDERR, Buffer.from(text, "utf8")),
    exit: (code) => {
      if (closed || socket.writableEnded) return;
      // Drain and drop the rest of stdin until the shim hangs up: TCP closed with unread bytes
      // sends a reset, which can beat the exit frame. A shim idle without hanging up is cut off.
      exited = true;
      socket.setTimeout(EXIT_LINGER_MS, () => socket.destroy());
      socket.resume();
      socket.end(encodeExitFrame(code));
    },
    onStdin: (listener) => {
      stdinListener = listener;
      for (const chunk of pendingStdin.splice(0)) listener(chunk);
      if (stdinEnded) stdinEndListener?.();
    },
    onStdinEnd: (listener) => {
      stdinEndListener = listener;
      if (stdinEnded && pendingStdin.length === 0) listener();
    },
    pauseStdin: () => {
      if (!exited) socket.pause();
    },
    resumeStdin: () => socket.resume(),
    onClose: (listener) => {
      if (closed) listener();
      else closeListeners.push(listener);
    },
  };
};

/**
 * Listens for shims on an owner-only Unix socket, or on 127.0.0.1 where any local user can
 * connect. Either way, a connection that does not present the run's token in its header is
 * closed without an answer.
 */
export const startShimServer = (input: {
  readonly listen: ShimListen;
  readonly token: string;
  readonly onSession: (session: ShimSession) => void;
}): Promise<ShimServer> => {
  const expected = Buffer.from(input.token, "utf8");
  const sockets = new Set<NodeNet.Socket>();
  const server = NodeNet.createServer({ allowHalfOpen: true }, (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    let received = Buffer.alloc(0);
    socket.setTimeout(HEADER_TIMEOUT_MS, () => socket.destroy());
    const readHeader = (chunk: Buffer) => {
      received = Buffer.concat([received, chunk]);
      const split = splitHeader(received);
      if (split === undefined) {
        if (received.length > SHIM_HEADER_MAX_BYTES) socket.destroy();
        return;
      }
      socket.off("data", readHeader);
      socket.setTimeout(0);
      socket.pause();
      const header = parseHeader(split.header);
      if (header === null || !sameToken(expected, header.token)) {
        socket.destroy();
        return;
      }
      const session = makeSession(socket, parseSshInvocation(header.tool, header.args), split.rest);
      socket.resume();
      input.onSession(session);
    };
    socket.on("data", readHeader);
    socket.on("error", () => socket.destroy());
  });
  const { listen } = input;
  return new Promise((resolve, reject) => {
    if (listen.type === "unix-socket") NodeFS.rmSync(listen.path, { force: true });
    server.once("error", reject);
    const ready = () => {
      server.off("error", reject);
      let address: ShimAddress;
      if (listen.type === "unix-socket") {
        NodeFS.chmodSync(listen.path, 0o600);
        address = listen;
      } else {
        const bound = server.address();
        address = {
          type: "loopback-tcp",
          port: typeof bound === "object" && bound !== null ? bound.port : 0,
        };
      }
      resolve({
        address,
        close: () =>
          new Promise<void>((done) => {
            for (const socket of sockets) socket.destroy();
            server.close(() => done());
          }),
      });
    };
    if (listen.type === "unix-socket") server.listen(listen.path, ready);
    else server.listen({ host: "127.0.0.1", port: 0 }, ready);
  });
};
