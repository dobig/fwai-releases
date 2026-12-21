import { describe, expect, it } from "vite-plus/test";

import {
  FWAI_MCP_TOOLS,
  agentFacingMcpText,
  agentMcpToolName,
  mcpToolNameAliases,
  mcpToolNameResolver,
} from "./fwaiMcpNames.ts";
import { resolveT3McpToolId, resolveT3McpToolPresentation } from "./t3McpToolPresentation.ts";

// Tools that were never `t3_*` in source, so histories carry no former name for them.
const BORN_FWAI: ReadonlySet<string> = new Set([
  "fwai_client_preferences_read",
  "fwai_client_preferences_update",
  "fwai_credentials",
  "fwai_vault",
  "fwai_issue_update",
]);

describe("fwaiMcpNames", () => {
  it("shows upstream's t3_ and fwai's fwai_ tools to agents as fwai_code_", () => {
    expect(agentMcpToolName("t3_thread_send")).toBe("fwai_code_thread_send");
    expect(agentMcpToolName("fwai_agent_inbox")).toBe("fwai_code_agent_inbox");
    expect(agentMcpToolName("fwai_code_thread_send")).toBe("fwai_code_thread_send");
    expect(agentMcpToolName("delegate_task")).toBe("delegate_task");
    expect(agentMcpToolName("secret_list")).toBe("secret_list");
    expect(agentMcpToolName("run_on_local")).toBe("run_on_local");
  });

  it("resolves an agent's name to the tool registered under it, whichever prefix it has", () => {
    const resolve = mcpToolNameResolver([
      "t3_thread_send",
      "fwai_agent_inbox",
      "fwai_thread_shares",
      "delegate_task",
    ]);
    expect(resolve("fwai_code_thread_send")).toBe("t3_thread_send");
    expect(resolve("fwai_code_agent_inbox")).toBe("fwai_agent_inbox");
    expect(resolve("fwai_code_thread_shares")).toBe("fwai_thread_shares");
    expect(resolve("t3_thread_send")).toBe("t3_thread_send");
    expect(resolve("fwai_agent_inbox")).toBe("fwai_agent_inbox");
    expect(resolve("delegate_task")).toBe("delegate_task");
    expect(resolve("fwai_code_agent_request")).toBeUndefined();
    expect(resolve("t3_agent_inbox_x")).toBeUndefined();
  });

  it("resolves the t3_ name an fwai tool had before, as histories still carry it", () => {
    const resolve = mcpToolNameResolver(FWAI_MCP_TOOLS);
    for (const tool of FWAI_MCP_TOOLS) {
      if (BORN_FWAI.has(tool)) continue;
      const former = `t3_${tool.slice("fwai_".length)}`;
      expect(mcpToolNameAliases(tool)).toEqual([tool, agentMcpToolName(tool), former]);
      expect(resolve(former), former).toBe(tool);
    }
    expect(mcpToolNameAliases("t3_thread_send")).toEqual([
      "t3_thread_send",
      "fwai_code_thread_send",
    ]);
    expect(mcpToolNameResolver(["t3_thread_send"])("fwai_thread_send")).toBeUndefined();
  });

  it("names the vault, credentials and issue update tools fwai_ in source and fwai_code_ for agents", () => {
    const resolve = mcpToolNameResolver(FWAI_MCP_TOOLS);
    for (const [tool, agent] of [
      ["fwai_vault", "fwai_code_vault"],
      ["fwai_credentials", "fwai_code_credentials"],
      ["fwai_issue_update", "fwai_code_issue_update"],
    ] as const) {
      expect(FWAI_MCP_TOOLS.has(tool)).toBe(true);
      expect(agentMcpToolName(tool)).toBe(agent);
      expect(mcpToolNameAliases(tool)).toEqual([tool, agent]);
      expect(resolve(agent)).toBe(tool);
      expect(resolve(`t3_${tool.slice("fwai_".length)}`)).toBeUndefined();
    }
    expect(agentFacingMcpText("Call `fwai_vault`, then fwai_credentials.")).toBe(
      "Call `fwai_code_vault`, then fwai_code_credentials.",
    );
  });

  it("rewrites tool mentions in agent text but not tags, env vars or other words", () => {
    expect(
      agentFacingMcpText(
        "<t3_code_instructions>Call `t3_thread_read`, then mcp__t3-code__t3_thread_send or `t3_pending_request_*`. T3_MCP_URL stays; so does at3_x.</t3_code_instructions>",
      ),
    ).toBe(
      "<t3_code_instructions>Call `fwai_code_thread_read`, then mcp__fwai-code__fwai_code_thread_send or `fwai_code_pending_request_*`. T3_MCP_URL stays; so does at3_x.</t3_code_instructions>",
    );
  });

  it("rewrites fwai's own tool names only, never fwai_code_ or other fwai_ words", () => {
    expect(
      agentFacingMcpText(
        "Call fwai_agent_propose, then mcp__t3-code__fwai_chat_attach or `fwai_agent_*`. <fwai_link_context> and fwai_chat_bots stay, as do fwai_code_agent_inbox, fwai_agent_unknown, T3CODE_FWAI_X and afwai_link_peers.</fwai_link_context>",
      ),
    ).toBe(
      "Call fwai_code_agent_propose, then mcp__fwai-code__fwai_code_chat_attach or `fwai_code_agent_*`. <fwai_link_context> and fwai_chat_bots stay, as do fwai_code_agent_inbox, fwai_agent_unknown, T3CODE_FWAI_X and afwai_link_peers.</fwai_link_context>",
    );
  });

  it("shows a history's tool rows under the tool's former t3_ name as the renamed tool", () => {
    const presentation = resolveT3McpToolPresentation("fwai_thread_shares");
    expect(presentation).not.toBeNull();
    for (const label of [
      "mcp__t3-code__t3_thread_shares",
      "t3-code.t3_thread_shares",
      "t3-code-thread_opencode2-adapter_t3_thread_shares",
      "mcp__fwai-code__fwai_code_thread_shares",
    ]) {
      expect(resolveT3McpToolId(label), label).toBe("fwai_thread_shares");
      expect(resolveT3McpToolPresentation(label), label).toEqual(presentation);
    }
  });
});
