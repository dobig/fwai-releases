import { FRAME_EXIT, FRAME_STDERR, FRAME_STDOUT, SHIM_PROTOCOL_VERSION } from "./shimProtocol.ts";

// Mutagen's `ssh`/`scp` on macOS and Linux (MUTAGEN_SSH_PATH): a sh launcher running this script
// in Node mode. It carries no credentials: it hands its stdio to the server over the socket or
// 127.0.0.1 port named in the daemon's environment, with the per-run token from there, and never
// runs a real ssh. Windows' Go ssh.exe (native/mutagen/ssh-shim) does the same.

export const SHIM_SOCKET_ENV = "FWAI_SYNC_SHIM_SOCKET";
/** Set instead of the socket for loopback TCP; native/mutagen/ssh-shim reads it too. */
export const SHIM_PORT_ENV = "FWAI_SYNC_SHIM_PORT";
export const SHIM_TOKEN_ENV = "FWAI_SYNC_SHIM_TOKEN";
const SHIM_MARKER = "Written by fwai: Mutagen's ssh transport for fwai cloud sync.";

const shellWord = (value: string) => `'${value.replaceAll("'", `'"'"'`)}'`;

export const renderShimLauncher = (input: {
  readonly tool: "ssh" | "scp";
  readonly nodeExecutable: string;
  readonly scriptPath: string;
}) =>
  [
    "#!/bin/sh",
    `# ${SHIM_MARKER}`,
    "export ELECTRON_RUN_AS_NODE=1",
    `exec ${shellWord(input.nodeExecutable)} ${shellWord(input.scriptPath)} ${input.tool} "$@"`,
    "",
  ].join("\n");

export const renderShimScript = () => `"use strict";
// ${SHIM_MARKER}
const net = require("node:net");
const [tool, ...args] = process.argv.slice(2);
const socketPath = process.env.${SHIM_SOCKET_ENV};
const port = Number(process.env.${SHIM_PORT_ENV});
const token = process.env.${SHIM_TOKEN_ENV};
// Never 126/127: Mutagen would then try to install an agent over scp.
let exitCode = 1;
let finished = false;
const finish = () => {
  if (finished) return;
  finished = true;
  process.stdout.write("", () => process.exit(exitCode));
};
if ((!socketPath && !port) || !token) {
  process.stderr.write("fwai sync: this ssh only runs under the fwai desktop app\\n");
  process.exit(1);
}
const socket = net.createConnection(
  port ? { host: "127.0.0.1", port, allowHalfOpen: true } : { path: socketPath, allowHalfOpen: true },
);
socket.on("connect", () => {
  socket.write(JSON.stringify({ v: ${SHIM_PROTOCOL_VERSION}, token, tool, args }) + "\\n");
  process.stdin.pipe(socket);
});
process.stdin.on("error", () => socket.end());
process.stdout.on("error", () => {
  socket.destroy();
  process.exit(exitCode);
});
let buffered = Buffer.alloc(0);
socket.on("data", (chunk) => {
  buffered = Buffer.concat([buffered, chunk]);
  while (buffered.length >= 5) {
    const length = buffered.readUInt32BE(1);
    if (buffered.length < 5 + length) break;
    const type = buffered.readUInt8(0);
    const payload = buffered.subarray(5, 5 + length);
    buffered = buffered.subarray(5 + length);
    if (type === ${FRAME_STDOUT}) {
      if (!process.stdout.write(payload)) {
        socket.pause();
        process.stdout.once("drain", () => socket.resume());
      }
    } else if (type === ${FRAME_STDERR}) {
      process.stderr.write(payload);
    } else if (type === ${FRAME_EXIT} && payload.length === 4) {
      exitCode = payload.readInt32BE(0);
    }
  }
});
socket.on("error", (error) => {
  process.stderr.write("fwai sync: the desktop app is not reachable (" + error.code + ")\\n");
  finish();
});
// Main ends its side after the exit frame; the agent is gone, so stop reading stdin too.
socket.on("end", finish);
socket.on("close", finish);
`;
