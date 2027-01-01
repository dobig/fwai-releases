// fwai: Codex's side of the third-lookup stop. Codex runs a hook by calling an MCP tool, so this is
// one: hidden from the model (`_meta.ui.visibility`), listed only for the window's Codex session.
import { OrchestratorMcpFailure } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { McpSchema, Tool, Toolkit } from "effect/ai";

import { checkLookup } from "../../../personalAgent/jobs/lookupGuard.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { lookupGateOnly } from "../agentWindowTool.ts";

export const LOOKUP_GATE_TOOL = "fwai_lookup_gate";

const LookupGateTool = Tool.make(LOOKUP_GATE_TOOL, {
  description: "Internal to fwai.",
  parameters: Schema.Struct({
    tool_name: Schema.String,
    tool_input: Schema.Unknown,
    tool_use_id: Schema.String,
    session_id: Schema.String,
    cwd: Schema.optional(Schema.String),
  }),
  success: Schema.Struct({
    hookSpecificOutput: Schema.optional(
      Schema.Struct({
        hookEventName: Schema.Literal("PreToolUse"),
        permissionDecision: Schema.Literal("deny"),
        permissionDecisionReason: Schema.String,
      }),
    ),
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [McpInvocationContext.McpInvocationContext],
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  // Codex keeps it from the model and still lets its hook call it.
  .annotate(Tool.Meta, { ui: { visibility: ["app"] } })
  .annotate(McpSchema.EnabledWhen, lookupGateOnly);

export const LookupGateToolkit = Toolkit.make(LookupGateTool);

const handlers = {
  [LOOKUP_GATE_TOOL]: McpToolAccess.readsAsCaller((input) =>
    Effect.gen(function* () {
      const { thread } = yield* McpInvocationContext.McpInvocationContext;
      const client = yield* Effect.serviceOption(McpSchema.McpServerClient);
      const asking = Option.getOrUndefined(client)?.requestMetadata?.threadId;
      // Codex's own subagents share the session but ask from a thread of their own.
      const subagent = typeof asking === "string" && asking !== input.session_id;
      const reason =
        thread === undefined || subagent
          ? null
          : checkLookup({
              threadId: thread.threadId,
              tool: input.tool_name,
              input: input.tool_input,
              id: input.tool_use_id,
              cwd: input.cwd,
            });
      return reason === null
        ? {}
        : {
            hookSpecificOutput: {
              hookEventName: "PreToolUse" as const,
              permissionDecision: "deny" as const,
              permissionDecisionReason: reason,
            },
          };
    }),
  ),
} satisfies McpToolAccess.Handlers<typeof LookupGateToolkit.tools>;

export const layer = McpToolAccess.toLayer(LookupGateToolkit, handlers);
