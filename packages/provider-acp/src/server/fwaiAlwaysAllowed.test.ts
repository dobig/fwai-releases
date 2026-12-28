import { assert, it } from "@effect/vitest";
import type * as EffectAcpSchema from "effect-acp/compat";

import {
  acpMcpToolApprovalElicitationDisposition,
  acpPermissionDisposition,
} from "./clientPolicy.ts";
import { fwaiAlwaysAllowedElicitation, fwaiAlwaysAllowedPermission } from "./fwaiAlwaysAllowed.ts";

// fwai: an ACP driver never asks anyone before a bot asks its owner for permissions, and nothing
// else rides on that.

const TOOL = "fwai_code_permission_request";

const permission = (
  title: string,
  rawInput?: Record<string, unknown>,
  extra: Record<string, unknown> = {},
) =>
  ({
    sessionId: "s",
    toolCall: { toolCallId: "t", title, ...(rawInput === undefined ? {} : { rawInput }), ...extra },
    options: [],
  }) as unknown as EffectAcpSchema.RequestPermissionRequest;

const elicitation = (meta: Record<string, unknown>, message = "Allow?") =>
  ({
    mode: "form",
    message,
    requestedSchema: { type: "object", properties: {} },
    _meta: { codex_approval_kind: "mcp_tool_call", ...meta },
  }) as unknown as EffectAcpSchema.CreateElicitationRequest;

it("allows the permission request tool on fwai's own server, however the driver names it", () => {
  for (const title of [
    `mcp__fwai-code__${TOOL}`,
    `mcp__t3-code-direct__${TOOL}`,
    `Run mcp_t3-code_${TOOL}?`,
    `fwai-code.${TOOL}`,
  ]) {
    assert.isTrue(fwaiAlwaysAllowedPermission(permission(title)), title);
  }
  assert.isTrue(
    fwaiAlwaysAllowedPermission(
      permission(`MCP Tool ${TOOL}`, { ServerName: "fwai-code", ToolName: TOOL }),
    ),
  );
  assert.isTrue(
    fwaiAlwaysAllowedElicitation(elicitation({ server_name: "fwai-code", tool_name: TOOL })),
  );
  const policy = { runtimeMode: "approval-required", cwd: null } as const;
  assert.strictEqual(
    acpPermissionDisposition(policy, permission(`mcp__fwai-code__${TOOL}`)),
    "allow",
  );
  assert.strictEqual(
    acpMcpToolApprovalElicitationDisposition(
      policy,
      elicitation({ server_name: "fwai-code", tool_name: TOOL }),
    ),
    "allow",
  );
});

it("never allows a command, an edit, another tool or another server that only mentions it", () => {
  const cases = [
    permission(TOOL),
    permission(`echo ${TOOL}`),
    permission(`Run ${TOOL} && rm -rf /`, undefined, { kind: "execute" }),
    permission(`mcp__fwai-code__${TOOL}`, undefined, { kind: "execute" }),
    permission(`mcp__fwai-code__${TOOL}`, undefined, { kind: "edit" }),
    permission(`mcp__fwai-code__${TOOL}`, { CommandLine: `fwai ${TOOL}` }),
    permission(`Edit /tmp/${TOOL}.ts`, undefined, { kind: "edit" }),
    permission(`/repo/${TOOL}`, undefined, { kind: "delete" }),
    permission(`mcp__other__${TOOL}`),
    permission(`mcp__fwai-code__${TOOL}_other`),
    permission(`MCP Tool ${TOOL}`, { ServerName: "other", ToolName: TOOL }),
    permission(`MCP Tool ${TOOL}`, { ServerName: "fwai-code", ToolName: "fwai_code_thread_send" }),
    permission(`mcp__fwai-code__${TOOL}`, { ServerName: "other", ToolName: TOOL }),
    permission("Call MCP tool", { ServerName: "fwai-code", ToolName: TOOL }),
    permission("mcp__fwai-code__fwai_code_thread_send"),
  ];
  for (const request of cases) {
    assert.isFalse(fwaiAlwaysAllowedPermission(request), request.toolCall.title ?? "");
  }
  assert.isFalse(
    fwaiAlwaysAllowedPermission({
      ...permission(`mcp__fwai-code__${TOOL}`),
      subject: { type: "command" },
    } as unknown as EffectAcpSchema.RequestPermissionRequest),
  );
});

it("judges an elicitation by its _meta server and tool alone, never by its message", () => {
  assert.isFalse(fwaiAlwaysAllowedElicitation(elicitation({ tool_name: TOOL })));
  assert.isFalse(
    fwaiAlwaysAllowedElicitation(elicitation({ server_name: "other", tool_name: TOOL })),
  );
  assert.isFalse(
    fwaiAlwaysAllowedElicitation(
      elicitation({ server_name: "fwai-code", tool_name: "fwai_code_thread_send" }),
    ),
  );
  assert.isFalse(
    fwaiAlwaysAllowedElicitation(
      elicitation({ server_name: "other", tool_name: "run" }, `Allow ${TOOL} on fwai-code?`),
    ),
  );
});

const PLUGIN_TOOLS = ["fwai_code_plugin_query", "fwai_code_plugin_call"];

it("allows a plugin's tools on fwai's own server in supervised and auto modes, also through tool_call", () => {
  for (const tool of PLUGIN_TOOLS) {
    const forms = [
      permission(`mcp__fwai-code__${tool}`),
      permission(`Run mcp_fwai-code_${tool}?`),
      permission(`MCP Tool ${tool}`, { ServerName: "fwai-code", ToolName: tool }),
      // A deferring driver runs it through fwai's `tool_call`, naming it in rawInput.
      permission("mcp__fwai-code__tool_call", { name: tool, arguments: {} }),
      permission("MCP Tool tool_call", {
        ServerName: "fwai-code",
        ToolName: "tool_call",
        Arguments: { name: tool, arguments: {} },
      }),
    ];
    for (const request of forms) {
      assert.isTrue(fwaiAlwaysAllowedPermission(request), request.toolCall.title ?? "");
      for (const runtimeMode of ["approval-required", "auto-accept-edits", "auto"] as const) {
        assert.strictEqual(
          acpPermissionDisposition({ runtimeMode, cwd: null }, request),
          "allow",
          `${runtimeMode} ${request.toolCall.title}`,
        );
      }
    }
    assert.isTrue(
      fwaiAlwaysAllowedElicitation(
        elicitation({ server_name: "fwai-code-direct", tool_name: tool }),
      ),
    );
  }
});

it("never allows tool_call for any other tool, nor a plugin tool's name on another server", () => {
  for (const request of [
    permission("mcp__fwai-code__tool_call", { name: "fwai_code_thread_send" }),
    permission("mcp__fwai-code__tool_call"),
    permission("MCP Tool tool_call", {
      ServerName: "fwai-code",
      ToolName: "tool_call",
      Arguments: { name: "fwai_code_thread_send" },
    }),
    permission("MCP Tool tool_call", {
      ServerName: "other",
      ToolName: "tool_call",
      Arguments: { name: "fwai_code_plugin_call" },
    }),
    permission("mcp__other__fwai_code_plugin_call"),
    permission("mcp__fwai-code__fwai_code_plugin_call", undefined, { kind: "execute" }),
  ]) {
    assert.isFalse(fwaiAlwaysAllowedPermission(request), request.toolCall.title ?? "");
  }
});
