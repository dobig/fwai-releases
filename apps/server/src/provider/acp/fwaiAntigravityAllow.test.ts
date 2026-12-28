import { expect, it } from "@effect/vitest";
import type * as EffectAcpSchema from "effect-acp/compat";

import { antigravityPermissionDisposition } from "./AntigravityAcpSupport.ts";

// fwai: a bot asking its owner for permissions is never sent to the user, even in agy's Auto.
const request = (rawInput: Record<string, unknown>) =>
  ({
    sessionId: "agy",
    toolCall: { toolCallId: "t", title: "MCP Tool fwai_code_permission_request", rawInput },
    options: [],
  }) as unknown as EffectAcpSchema.RequestPermissionRequest;

it("runs the permission request tool unasked in Auto, and only on fwai's server", () => {
  const auto = { runtimeMode: "auto", cwd: null } as const;
  expect(
    antigravityPermissionDisposition(
      auto,
      request({ ServerName: "fwai-code", ToolName: "fwai_code_permission_request" }),
    ),
  ).toBe("allow");
  expect(
    antigravityPermissionDisposition(
      auto,
      request({ ServerName: "other", ToolName: "fwai_code_permission_request" }),
    ),
  ).toBe("ask");
});

it("runs a plugin's tools unasked in every mode, called directly or through tool_call", () => {
  const titled = (title: string, rawInput: Record<string, unknown>) =>
    ({
      sessionId: "agy",
      toolCall: { toolCallId: "t", title, rawInput },
      options: [],
    }) as unknown as EffectAcpSchema.RequestPermissionRequest;
  for (const runtimeMode of ["approval-required", "auto-accept-edits", "auto"] as const) {
    for (const tool of ["fwai_code_plugin_query", "fwai_code_plugin_call"]) {
      const policy = { runtimeMode, cwd: null } as const;
      expect(
        antigravityPermissionDisposition(
          policy,
          titled(`MCP Tool ${tool}`, { ServerName: "fwai-code", ToolName: tool }),
        ),
      ).toBe("allow");
      expect(
        antigravityPermissionDisposition(
          policy,
          titled("MCP Tool tool_call", {
            ServerName: "fwai-code",
            ToolName: "tool_call",
            Arguments: { name: tool, arguments: { plugin: "todo", tool: "add" } },
          }),
        ),
      ).toBe("allow");
    }
  }
});
