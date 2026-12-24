import { describe, expect, it } from "@effect/vitest";
import { ProviderInstanceId } from "@t3tools/contracts";
import { FWAI_MCP_SERVER_NAME } from "@t3tools/shared/fwaiMcpNames";
import * as Effect from "effect/Effect";

import { makeClaudeQueryOptions } from "../orchestration-v2/Adapters/ClaudeAdapter.ts";
import { buildCodexTurnStartParams } from "../orchestration-v2/Adapters/CodexAdapter.ts";
import { CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES } from "../provider/CodexDeveloperInstructions.ts";
import {
  AGENT_WINDOW_INSTRUCTIONS,
  AGENT_WINDOW_INSTRUCTIONS_WITH_TOOL_SEARCH,
} from "./agentWindowInstructions.ts";
import { requestThreadId, workThreadId } from "./personalAgentPolicy.ts";

const WINDOW = "personal-agent-0b6f7a1e-3c2d-4e5f-8a9b-1c2d3e4f5a6b";
const NOT_WINDOWS = [
  "thread-1",
  requestThreadId("0b6f7a1e-3c2d-4e5f-8a9b-1c2d3e4f5a6b"),
  workThreadId("0b6f7a1e-3c2d-4e5f-8a9b-1c2d3e4f5a6b"),
];

const claudeSystemPrompt = (threadId: string) => {
  const options = makeClaudeQueryOptions({
    modelSelection: {
      instanceId: ProviderInstanceId.make("claudeAgent"),
      model: "claude-haiku-4-5",
    },
    nativeThreadId: "native",
    fwaiThreadId: threadId,
    resume: false,
    cwd: "/tmp/agent",
    mcpServers: { [FWAI_MCP_SERVER_NAME]: { type: "http", url: "http://127.0.0.1:1/mcp" } },
  });
  const systemPrompt = options.systemPrompt;
  return typeof systemPrompt === "object" && "append" in systemPrompt
    ? (systemPrompt.append ?? "")
    : "";
};

const codexContext = (threadId: string) =>
  buildCodexTurnStartParams({
    nativeThreadId: "native",
    codexInput: [{ type: "text", text: "fix the flaky test" }],
    runtimePolicy: { runtimeMode: "full-access", interactionMode: "default", cwd: "/tmp/agent" },
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
    hasT3Mcp: true,
    fwaiThreadId: threadId,
  }).pipe(Effect.map((params) => params.additionalContext ?? {}));

describe("personal agent window dispatcher rules", () => {
  it("are in the window's Claude system prompt and no other thread's", () => {
    expect(claudeSystemPrompt(WINDOW)).toContain(AGENT_WINDOW_INSTRUCTIONS_WITH_TOOL_SEARCH);
    expect(AGENT_WINDOW_INSTRUCTIONS).toContain('`delegate_task` with `mode:"async"`');
    expect(AGENT_WINDOW_INSTRUCTIONS).not.toContain("ToolSearch");
    expect(AGENT_WINDOW_INSTRUCTIONS_WITH_TOOL_SEARCH).toContain(
      `select:mcp__${FWAI_MCP_SERVER_NAME}__fwai_code_project_list,mcp__${FWAI_MCP_SERVER_NAME}__delegate_task`,
    );
    // One hint loads both tools.
    expect(AGENT_WINDOW_INSTRUCTIONS_WITH_TOOL_SEARCH.split("ToolSearch")).toHaveLength(2);
    expect(AGENT_WINDOW_INSTRUCTIONS.split("load them first")).toHaveLength(2);
    for (const rules of [AGENT_WINDOW_INSTRUCTIONS, AGENT_WINDOW_INSTRUCTIONS_WITH_TOOL_SEARCH]) {
      expect(rules).toContain("pass its id as `target.projectId`");
      expect(rules).toContain("never by searching the disk");
      expect(rules).toContain('`isolation:"worktree"` when the work changes a Git repository');
      expect(rules).toContain("leave `target.projectId` out");
      expect(rules).toContain("Ask which one only when more than one fits.");
    }
    for (const threadId of NOT_WINDOWS) {
      expect(claudeSystemPrompt(threadId)).not.toContain("<agent_window>");
    }
  });

  it.effect("are their own Codex context entry in the window only, each within the cap", () =>
    Effect.gen(function* () {
      const window = yield* codexContext(WINDOW);
      // Codex sends entries in key order and later text wins, so the rules must sort last.
      const lastKey = Object.keys(window).toSorted().at(-1) ?? "";
      expect(window[lastKey]).toEqual({ kind: "application", value: AGENT_WINDOW_INSTRUCTIONS });
      for (const entry of Object.values(window)) {
        expect(new TextEncoder().encode(entry.value).length).toBeLessThanOrEqual(
          CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES,
        );
      }
      for (const threadId of NOT_WINDOWS) {
        const context = yield* codexContext(threadId);
        expect(Object.values(context).some((entry) => entry.value.includes("<agent_window>"))).toBe(
          false,
        );
      }
    }),
  );
});
