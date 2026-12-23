import { describe, expect, it } from "vite-plus/test";

import type * as EffectAcpSchema from "effect-acp/compat";

import { extractMcpToolCallIdentity, parseSessionUpdateEvent } from "./runtimeModel.ts";

// fwai: agents call upstream's `t3_*` and fwai's `fwai_*` tools alike as `fwai_code_*`; the
// identity keeps the name the tool is registered under, and older histories' `t3_*` names for
// fwai's tools still resolve.

const toolCallFromUpdate = (update: EffectAcpSchema.SessionNotification["update"]) => {
  const event = parseSessionUpdateEvent({ sessionId: "session-1", update }).events.find(
    (candidate) => candidate._tag === "ToolCallUpdated",
  );
  if (event?._tag !== "ToolCallUpdated") throw new Error("expected a tool call event");
  return event.toolCall;
};

const titled = (title: string) =>
  toolCallFromUpdate({
    sessionUpdate: "tool_call",
    toolCallId: "fwai-prefix-1",
    kind: "other",
    title,
    status: "pending",
  });

describe("fwai tool names in ACP tool calls", () => {
  it("resolves an fwai_ tool by the name agents call it, and by its former t3_ name", () => {
    for (const title of [
      "fwai_code_thread_shares",
      "fwai-code_fwai_code_thread_shares",
      'mcp__fwai-code__fwai_code_thread_shares: {"threadId":"t"}',
      "fwai-code/fwai_code_thread_shares",
      "fwai_thread_shares",
      "t3-code/t3_thread_shares",
    ]) {
      expect(extractMcpToolCallIdentity(titled(title)), title).toEqual({
        server: "t3-code",
        tool: "fwai_thread_shares",
      });
    }
    const viaMeta = toolCallFromUpdate({
      sessionUpdate: "tool_call",
      toolCallId: "fwai-prefix-meta",
      kind: "other",
      title: "unrelated display title",
      status: "pending",
      _meta: { toolName: "mcp::fwai-code::fwai_code_thread_shares", serverId: "fwai-code" },
    });
    expect(extractMcpToolCallIdentity(viaMeta)).toEqual({
      server: "t3-code",
      tool: "fwai_thread_shares",
    });
  });

  it("keeps upstream's t3_ tools resolving next to fwai's", () => {
    expect(extractMcpToolCallIdentity(titled("fwai-code/fwai_code_thread_send"))).toEqual({
      server: "t3-code",
      tool: "t3_thread_send",
    });
  });

  it("resolves acp-mcp-call fallbacks by the registered name", () => {
    const executed = (command: string) =>
      extractMcpToolCallIdentity(
        toolCallFromUpdate({
          sessionUpdate: "tool_call",
          toolCallId: "exec-fwai-1",
          kind: "execute",
          title: "Ran command",
          status: "in_progress",
        }),
        { embeddedTerminalCommands: [command] },
      );
    expect(executed("/srv/t3/bin.ts acp-mcp-call fwai_code_thread_shares {}")).toEqual({
      server: "t3-code",
      tool: "fwai_thread_shares",
      input: {},
    });
    expect(executed("/srv/t3/bin.ts acp-mcp-call fwai_code_thread_send {}")).toEqual({
      server: "t3-code",
      tool: "t3_thread_send",
      input: {},
    });
  });
});
