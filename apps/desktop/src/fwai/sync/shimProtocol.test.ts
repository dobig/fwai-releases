import { describe, expect, it } from "vite-plus/test";

import {
  encodeExitFrame,
  encodeFrame,
  FRAME_EXIT,
  FRAME_STDOUT,
  FrameDecoder,
  hostForBinding,
  parseHeader,
  parseSshInvocation,
} from "./shimProtocol.ts";

const SSH_OPTIONS = ["-oConnectTimeout=5", "-oServerAliveInterval=10", "-oServerAliveCountMax=1"];

describe("parseSshInvocation", () => {
  it("reads the agent command Mutagen 0.18 passes as one word", () => {
    expect(
      parseSshInvocation("ssh", [
        ...SSH_OPTIONS,
        hostForBinding("abcdefgh12"),
        ".mutagen/agents/0.18.1/mutagen-agent synchronizer --log-level=info",
      ]),
    ).toEqual({
      kind: "agent",
      bindingId: "abcdefgh12",
      agentVersion: "0.18.1",
      logLevel: "info",
    });
  });

  it("also reads the command split into words", () => {
    expect(
      parseSshInvocation("ssh", [
        "-o",
        "ConnectTimeout=5",
        "fwai-abcdefgh12",
        ".mutagen/agents/0.18.1/mutagen-agent",
        "synchronizer",
      ]),
    ).toMatchObject({ kind: "agent", bindingId: "abcdefgh12" });
  });

  it("refuses the platform probes and installs Mutagen tries when the agent is missing", () => {
    expect(parseSshInvocation("ssh", [...SSH_OPTIONS, "fwai-abcdefgh12", "uname -s -m"]).kind).toBe(
      "refused",
    );
    expect(parseSshInvocation("ssh", ["fwai-abcdefgh12", "cmd.exe /c set"]).kind).toBe("refused");
    expect(parseSshInvocation("scp", ["agent", "fwai-abcdefgh12:.mutagen-x"]).kind).toBe("refused");
  });

  it("refuses the forwarder and unknown agent flags", () => {
    const agent = ".mutagen/agents/0.18.1/mutagen-agent";
    expect(parseSshInvocation("ssh", ["fwai-abcdefgh12", `${agent} forwarder`]).kind).toBe(
      "refused",
    );
    expect(
      parseSshInvocation("ssh", ["fwai-abcdefgh12", `${agent} synchronizer --log-level=loud`]).kind,
    ).toBe("refused");
    expect(parseSshInvocation("ssh", ["fwai-abcdefgh12", `${agent} synchronizer --x`]).kind).toBe(
      "refused",
    );
  });

  it("refuses hosts that are not fwai bindings and commands with shell tricks", () => {
    expect(parseSshInvocation("ssh", ["example.com", "mutagen-agent synchronizer"]).kind).toBe(
      "refused",
    );
    expect(parseSshInvocation("ssh", ["fwai-../../x", "x"]).kind).toBe("refused");
    expect(
      parseSshInvocation("ssh", [
        "fwai-abcdefgh12",
        "rm -rf / ; .mutagen/agents/0.18.1/mutagen-agent synchronizer",
      ]).kind,
    ).toBe("refused");
  });
});

describe("frames", () => {
  it("splits frames that arrive in arbitrary pieces", () => {
    const bytes = Buffer.concat([
      encodeFrame(FRAME_STDOUT, Buffer.from("hello")),
      encodeExitFrame(3),
    ]);
    const decoder = new FrameDecoder();
    const frames = [...bytes].flatMap((byte) => decoder.push(Uint8Array.of(byte)));
    expect(frames.map((frame) => frame.type)).toEqual([FRAME_STDOUT, FRAME_EXIT]);
    expect(frames[0]!.payload.toString()).toBe("hello");
    expect(frames[1]!.payload.readInt32BE(0)).toBe(3);
  });
});

describe("parseHeader", () => {
  it("accepts only the current version with string arguments", () => {
    expect(parseHeader(JSON.stringify({ v: 1, token: "t", tool: "ssh", args: ["a"] }))).toEqual({
      v: 1,
      token: "t",
      tool: "ssh",
      args: ["a"],
    });
    expect(parseHeader(JSON.stringify({ v: 2, token: "t", tool: "ssh", args: [] }))).toBeNull();
    expect(parseHeader(JSON.stringify({ v: 1, token: "t", tool: "ssh", args: [1] }))).toBeNull();
    expect(parseHeader("not json")).toBeNull();
  });
});
