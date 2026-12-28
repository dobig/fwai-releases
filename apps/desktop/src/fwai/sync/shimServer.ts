// oxlint-disable effecttsgo/node-builtin-import -- A local Unix socket that carries raw stdio bytes between the shim and the transport.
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

export interface ShimServer {
  readonly close: () => Promise<void>;
}

const SHIM_EXIT_CLOSE_MS = 5_000;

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
    if (stdinListener) stdinListener(chunk);
    else pendingStdin.push(chunk);
  });
  socket.on("end", () => {
    stdinEnded = true;
    stdinEndListener?.();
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
      // Drop the rest of the upload and let the shim close after reading the frame: closing
      // with its upload unread fails the shim's next write (EPIPE on Linux) before it reads the
      // code. A paused socket would never see the shim go, so it reads again, and a shim that
      // never closes is cut off.
      stdinListener = () => {};
      stdinEndListener = undefined;
      pendingStdin.length = 0;
      socket.resume();
      socket.end(encodeExitFrame(code), () => {
        // oxlint-disable-next-line effecttsgo/global-timers -- a raw socket callback, outside any Effect fiber.
        setTimeout(() => socket.destroy(), SHIM_EXIT_CLOSE_MS).unref();
      });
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
    pauseStdin: () => socket.pause(),
    resumeStdin: () => socket.resume(),
    onClose: (listener) => {
      if (closed) listener();
      else closeListeners.push(listener);
    },
  };
};

/**
 * Listens on `socketPath` (owner-only) for shims. A connection that does not present the run's
 * token in its header is closed without an answer.
 */
export const startShimServer = (input: {
  readonly platform: NodeJS.Platform;
  readonly socketPath: string;
  readonly token: string;
  readonly onSession: (session: ShimSession) => void;
}): Promise<ShimServer> => {
  const expected = Buffer.from(input.token, "utf8");
  const sockets = new Set<NodeNet.Socket>();
  const server = NodeNet.createServer({ allowHalfOpen: true }, (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    let received = Buffer.alloc(0);
    const readHeader = (chunk: Buffer) => {
      received = Buffer.concat([received, chunk]);
      const split = splitHeader(received);
      if (split === undefined) {
        if (received.length > SHIM_HEADER_MAX_BYTES) socket.destroy();
        return;
      }
      socket.off("data", readHeader);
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
  return new Promise((resolve, reject) => {
    if (input.platform !== "win32") NodeFS.rmSync(input.socketPath, { force: true });
    server.once("error", reject);
    server.listen(input.socketPath, () => {
      server.off("error", reject);
      if (input.platform !== "win32") NodeFS.chmodSync(input.socketPath, 0o600);
      resolve({
        close: () =>
          new Promise<void>((done) => {
            for (const socket of sockets) socket.destroy();
            server.close(() => done());
          }),
      });
    });
  });
};
