// Shim → main: a JSON header line `{"v":1,"token","tool","args"}`, then raw stdin bytes.
// Main → shim: frames of [type u8][length u32 BE][payload] for stdout, stderr and the exit
// code (i32 BE). `renderShimScript` embeds a copy of this framing; change both together.

import type { FwaiSyncAgentLogLevel } from "@t3tools/contracts";

export const SHIM_PROTOCOL_VERSION = 1;
export const SHIM_HEADER_MAX_BYTES = 64 * 1024;

export const FRAME_STDOUT = 1;
export const FRAME_STDERR = 2;
export const FRAME_EXIT = 3;
const FRAME_HEADER_BYTES = 5;
export const FRAME_MAX_PAYLOAD = 1024 * 1024;

export interface ShimHeader {
  readonly v: number;
  readonly token: string;
  readonly tool: string;
  readonly args: ReadonlyArray<string>;
}

export const encodeFrame = (type: number, payload: Uint8Array): Buffer => {
  const header = Buffer.alloc(FRAME_HEADER_BYTES);
  header.writeUInt8(type, 0);
  header.writeUInt32BE(payload.byteLength, 1);
  return Buffer.concat([header, payload]);
};

export const encodeExitFrame = (code: number): Buffer => {
  const payload = Buffer.alloc(4);
  payload.writeInt32BE(code, 0);
  return encodeFrame(FRAME_EXIT, payload);
};

export interface Frame {
  readonly type: number;
  readonly payload: Buffer;
}

/** Splits a byte stream into frames; holds partial frames until the rest arrives. */
export class FrameDecoder {
  private buffered: Buffer = Buffer.alloc(0);

  push(chunk: Uint8Array): Array<Frame> {
    this.buffered = Buffer.concat([this.buffered, chunk]);
    const frames: Array<Frame> = [];
    while (this.buffered.length >= FRAME_HEADER_BYTES) {
      const length = this.buffered.readUInt32BE(1);
      if (this.buffered.length < FRAME_HEADER_BYTES + length) break;
      frames.push({
        type: this.buffered.readUInt8(0),
        payload: this.buffered.subarray(FRAME_HEADER_BYTES, FRAME_HEADER_BYTES + length),
      });
      this.buffered = this.buffered.subarray(FRAME_HEADER_BYTES + length);
    }
    return frames;
  }
}

/** Splits the header line off the first bytes; undefined until the newline arrives. */
export const splitHeader = (
  received: Buffer,
): { readonly header: string; readonly rest: Buffer } | undefined => {
  const newline = received.indexOf(0x0a);
  if (newline < 0) return undefined;
  return {
    header: received.subarray(0, newline).toString("utf8"),
    rest: received.subarray(newline + 1),
  };
};

export const parseHeader = (line: string): ShimHeader | null => {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return null;
  }
  if (typeof value !== "object" || value === null) return null;
  const { v, token, tool, args } = value as Record<string, unknown>;
  if (
    v !== SHIM_PROTOCOL_VERSION ||
    typeof token !== "string" ||
    typeof tool !== "string" ||
    !Array.isArray(args) ||
    !args.every((arg) => typeof arg === "string")
  ) {
    return null;
  }
  return { v, token, tool, args };
};

const HOST_PREFIX = "fwai-";

/** The ssh host Mutagen is given for a binding: `fwai-<bindingId>:<remotePath>`. */
export const hostForBinding = (bindingId: string) => `${HOST_PREFIX}${bindingId}`;

const LOG_LEVELS = new Set<FwaiSyncAgentLogLevel>([
  "disabled",
  "error",
  "warn",
  "info",
  "debug",
  "trace",
]);

export type SshInvocation =
  | {
      readonly kind: "agent";
      readonly bindingId: string;
      readonly agentVersion: string;
      readonly logLevel: FwaiSyncAgentLogLevel | null;
    }
  | { readonly kind: "refused"; readonly reason: string };

// Mutagen runs `ssh [-oKey=value…] <host> '.mutagen/agents/<version>/mutagen-agent <mode> [flags]'`.
// Anything else (its `uname`/`cmd.exe` probes before installing an agent) is refused: the
// environment starts its own agent, so there is nothing to install.
const AGENT_COMMAND = /^\.mutagen\/agents\/([0-9A-Za-z.+-]+)\/mutagen-agent$/;
const BINDING_ID = /^[a-z0-9]{8,32}$/;

export const parseSshInvocation = (tool: string, args: ReadonlyArray<string>): SshInvocation => {
  if (tool !== "ssh") {
    return { kind: "refused", reason: `fwai sync does not install agents (${tool} refused).` };
  }
  let index = 0;
  while (index < args.length && args[index]!.startsWith("-")) {
    // Mutagen passes options as single `-oKey=value` words; a bare `-o` takes the next word.
    index += args[index] === "-o" ? 2 : 1;
  }
  const host = args[index];
  // ssh hands the remote command to a shell as one string, and Mutagen passes it as one word.
  const command = args
    .slice(index + 1)
    .join(" ")
    .split(/\s+/)
    .filter((word) => word.length > 0);
  if (host === undefined || !host.startsWith(HOST_PREFIX)) {
    return { kind: "refused", reason: `fwai sync: unknown host ${host ?? "(none)"}.` };
  }
  const bindingId = host.slice(HOST_PREFIX.length);
  if (!BINDING_ID.test(bindingId)) {
    return { kind: "refused", reason: `fwai sync: unknown host ${host}.` };
  }
  const agent = AGENT_COMMAND.exec(command[0] ?? "");
  const flags = command.slice(2);
  const logFlag = flags
    .find((flag) => flag.startsWith("--log-level="))
    ?.slice("--log-level=".length);
  if (
    agent === null ||
    command[1] !== "synchronizer" ||
    flags.some((flag) => !flag.startsWith("--log-level=")) ||
    (logFlag !== undefined && !LOG_LEVELS.has(logFlag as FwaiSyncAgentLogLevel))
  ) {
    return {
      kind: "refused",
      reason: `fwai sync: the environment runs its own agent; "${command.join(" ")}" is not run.`,
    };
  }
  return {
    kind: "agent",
    bindingId,
    agentVersion: agent[1]!,
    logLevel: (logFlag as FwaiSyncAgentLogLevel | undefined) ?? null,
  };
};
