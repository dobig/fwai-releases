import {
  type FwaiPluginStageCall,
  fwaiPluginStageCalls,
} from "@t3tools/client-runtime/fwai/plugins/reviewCards";
import type { FwaiPluginSummary, OrchestrationV2ProjectedTurnItem } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import { fwaiThreadPluginReviewCards } from "./pluginReviewCardsModel";

const staged = { pluginId: "todo", pendingRevision: "rev-2", activeRevision: null };
const result = { staged, message: "Staged for the user's approval in Settings → Plugins." };

// How providers hand back the same MCP result.
const CLAUDE_OUTPUT = [{ type: "text", text: JSON.stringify(result) }];
const CODEX_OUTPUT = {
  content: [{ type: "text", text: JSON.stringify(result) }],
  structuredContent: result,
};
const ACP_OUTPUT = [{ type: "content", content: { type: "text", text: JSON.stringify(result) } }];

const plugin = (pendingRevision: string | null): FwaiPluginSummary =>
  ({
    id: "todo",
    sourceKind: "agent",
    sourceRef: null,
    enabled: false,
    activeRevision: null,
    manifest: null,
    approvedPermissions: [],
    approvedCsp: null,
    pendingRevision,
    pendingManifest: { id: "todo", name: "Todo", version: "1.0.0", permissions: [] },
    kvSeq: 0,
    integrityError: null,
    installedAt: "2026-12-29T00:00:00.000Z",
    updatedAt: "2026-12-29T00:00:00.000Z",
  }) as unknown as FwaiPluginSummary;

const row = (
  toolName: string,
  output: unknown,
  extra: { readonly input?: unknown; readonly visibility?: "local" | "inherited" } = {},
): OrchestrationV2ProjectedTurnItem =>
  ({
    position: 0,
    visibility: extra.visibility ?? "local",
    sourceThreadId: "thread-1",
    sourceItemId: `item-${toolName}`,
    item: {
      type: "dynamic_tool",
      id: `item-${toolName}`,
      threadId: "thread-1",
      status: "completed",
      toolName,
      input: extra.input ?? { action: "create_or_update", manifest: { id: "todo" } },
      // The wire withholds the full result and keeps only its compact metadata.
      output: {},
      outputOmitted: output !== undefined,
      startedAt: null,
      completedAt: null,
      updatedAt: DateTime.makeUnsafe("2026-12-29T00:00:00.000Z"),
    },
  }) as unknown as OrchestrationV2ProjectedTurnItem;

function cards(input: {
  readonly rows: ReadonlyArray<OrchestrationV2ProjectedTurnItem>;
  readonly outputs: ReadonlyMap<string, unknown>;
  readonly plugins: ReadonlyArray<FwaiPluginSummary> | null;
  readonly shared?: boolean;
}) {
  const fetched: Array<string> = [];
  const shown = fwaiThreadPluginReviewCards({
    sharedEnvironment: input.shared === true,
    plugins: () => input.plugins,
    calls: () => fwaiPluginStageCalls(input.rows),
    fullOutput: (call: FwaiPluginStageCall) => {
      fetched.push(call.itemId);
      return input.outputs.get(call.itemId);
    },
  });
  return { ids: shown.map((entry) => entry.id), fetched };
}

describe("fwaiThreadPluginReviewCards", () => {
  const claude = row("mcp__fwai-code__fwai_code_plugins", CLAUDE_OUTPUT);
  const outputs = new Map([[claude.sourceItemId, CLAUDE_OUTPUT]]);

  it("shows a card while the staged revision is the one waiting", () => {
    expect(cards({ rows: [claude], outputs, plugins: [plugin("rev-2")] }).ids).toEqual(["todo"]);
  });

  it("drops the card once the revision is approved, discarded or replaced", () => {
    expect(cards({ rows: [claude], outputs, plugins: [plugin(null)] }).ids).toEqual([]);
    expect(cards({ rows: [claude], outputs, plugins: [] }).ids).toEqual([]);
    expect(cards({ rows: [claude], outputs, plugins: [plugin("rev-3")] }).ids).toEqual([]);
  });

  it("reads nothing when no plugin waits", () => {
    expect(cards({ rows: [claude], outputs, plugins: [plugin(null)] }).fetched).toEqual([]);
  });

  it("never cards a shared environment's plugins", () => {
    const shown = cards({ rows: [claude], outputs, plugins: [plugin("rev-2")], shared: true });
    expect(shown).toEqual({ ids: [], fetched: [] });
  });

  it("reads the result however the provider wrapped it", () => {
    for (const [toolName, output] of [
      ["fwai-code.fwai_code_plugins", CODEX_OUTPUT],
      ["t3-code-direct.fwai_code_plugins", CODEX_OUTPUT],
      ["mcp__fwai-code__fwai_code_plugins", ACP_OUTPUT],
      ["mcp__fwai-code__fwai_code_plugins", JSON.stringify(result)],
      ["fwai-code_fwai_code_plugins", CLAUDE_OUTPUT],
      ["fwai-code · fwai_code_plugins", ACP_OUTPUT],
      ["mcp__t3-code__fwai_plugins", CLAUDE_OUTPUT],
    ] as const) {
      const call = row(toolName, output);
      const shown = cards({
        rows: [call],
        outputs: new Map([[call.sourceItemId, output]]),
        plugins: [plugin("rev-2")],
      });
      expect(shown.ids, toolName).toEqual(["todo"]);
    }
  });

  it("reads ACP titles used as the tool name", () => {
    for (const toolName of [
      'mcp__fwai-code__fwai_code_plugins: {"action":"create_or_update"}',
      "mcp::fwai-code::fwai_code_plugins",
      "@fwai-code/fwai_code_plugins",
      "Run mcp_fwai-code_fwai_code_plugins",
      "MCP Tool fwai-code/fwai_code_plugins",
      "fwai-code.fwai_code_plugins completed",
      "fwai_code_plugins (fwai-code MCP Server)",
      "fwai-code-3f9a1c_fwai_code_plugins",
    ]) {
      const call = row(toolName, ACP_OUTPUT);
      const shown = cards({
        rows: [call],
        outputs: new Map([[call.sourceItemId, ACP_OUTPUT]]),
        plugins: [plugin("rev-2")],
      });
      expect(shown.ids, toolName).toEqual(["todo"]);
    }
  });

  it("reads calls made through the tool_call proxy", () => {
    const stage = { action: "create_or_update", manifest: { id: "todo" } };
    for (const [toolName, input] of [
      ["fwai-code.tool_call", { name: "fwai_code_plugins", arguments: stage }],
      ["mcp__fwai-code__tool_call", { arguments: { name: "fwai_code_plugins", arguments: stage } }],
      ["fwai-code.tool_call", { ToolName: "fwai_code_plugins", Arguments: JSON.stringify(stage) }],
      ["fwai-code.tool_call", { tool_input: { name: "fwai_code_plugins", arguments: stage } }],
      [
        "Run mcp_fwai-code_tool_call",
        { ToolName: "tool_call", Arguments: { name: "fwai_code_plugins", arguments: stage } },
      ],
      ["fwai-code.tool_call", { args: { name: "fwai_code_plugins", arguments: stage } }],
      // Arguments too large for the wire: only the first line of the JSON is kept.
      [
        "fwai-code.tool_call",
        {
          summary: '{"name":"fwai_code_plugins","arguments":{"action":"create_or_…',
          truncated: true,
        },
      ],
      ["fwai-code.tool_call", { summary: "Large tool output", truncated: true }],
      // Antigravity's call_mcp_tool names the proxy first.
      [
        "fwai-code.tool_call",
        {
          summary:
            '{"ServerName":"fwai-code","ToolName":"tool_call","Arguments":{"name":"fwai_code_plugins","argu…',
          truncated: true,
        },
      ],
      // The manifest's name comes first when `arguments` precedes `name`.
      [
        "fwai-code.tool_call",
        {
          summary:
            '{"arguments":{"action":"create_or_update","manifest":{"id":"todo","name":"Todo",…',
          truncated: true,
        },
      ],
      // glm and Kimi title calls with the bare name when the harness names no server.
      ["tool_call", { name: "fwai_code_plugins", arguments: stage }],
      [
        'tool_call: {"name":"fwai_code_plugins"',
        {
          summary: '{"name":"fwai_code_plugins","arguments":{"action":"create_or_…',
          truncated: true,
        },
      ],
    ] as const) {
      const call = row(toolName, ACP_OUTPUT, { input });
      const shown = cards({
        rows: [call],
        outputs: new Map([[call.sourceItemId, ACP_OUTPUT]]),
        plugins: [plugin("rev-2")],
      });
      expect(shown.ids, JSON.stringify(input)).toEqual(["todo"]);
    }
  });

  it("leaves out proxied calls to other tools or actions, and other servers' tool_call", () => {
    const rows = [
      row("fwai-code.tool_call", CLAUDE_OUTPUT, {
        input: { name: "fwai_code_thread_list", arguments: {} },
      }),
      row("fwai-code.tool_call", CLAUDE_OUTPUT, {
        input: { name: "fwai_code_plugins", arguments: { action: "list" } },
      }),
      row("fwai-code.tool_call", CLAUDE_OUTPUT, {
        input: {
          summary: '{"name":"fwai_code_thread_send","arguments":{"message":"…',
          truncated: true,
        },
      }),
      row("fwai-code.tool_call", CLAUDE_OUTPUT, { input: { name: "tool_call", arguments: {} } }),
      row("other-server.tool_call", CLAUDE_OUTPUT, {
        input: { name: "fwai_code_plugins", arguments: { action: "create_or_update" } },
      }),
      row("mcp::other::fwai_code_plugins", CLAUDE_OUTPUT),
      row("tool_call", CLAUDE_OUTPUT, { input: { summary: "Large tool output", truncated: true } }),
    ].map((entry, index) => ({ ...entry, sourceItemId: `item-${index}` }) as typeof entry);
    const shown = cards({
      rows,
      outputs: new Map(rows.map((entry) => [entry.sourceItemId, CLAUDE_OUTPUT])),
      plugins: [plugin("rev-2")],
    });
    expect(shown).toEqual({ ids: [], fetched: [] });
  });

  it("leaves out other tools, other actions, failed calls and inherited rows", () => {
    const rows = [
      row("mcp__fwai-code__fwai_code_thread_list", CLAUDE_OUTPUT),
      row("mcp__fwai-code__fwai_code_plugins", CLAUDE_OUTPUT, { input: { action: "list" } }),
      row("mcp__fwai-code__fwai_code_plugins", CLAUDE_OUTPUT, { visibility: "inherited" }),
    ];
    const failed = {
      ...row("mcp__fwai-code__fwai_code_plugins", CLAUDE_OUTPUT),
      item: { ...claude.item, output: { isError: true } },
    } as OrchestrationV2ProjectedTurnItem;
    const shown = cards({
      rows: [...rows, failed],
      outputs: new Map(rows.map((entry) => [entry.sourceItemId, CLAUDE_OUTPUT])),
      plugins: [plugin("rev-2")],
    });
    expect(shown).toEqual({ ids: [], fetched: [] });
  });
});
