// fwai: `fwai_tool_permissions`, offered to every caller: owner threads, group chat runs,
// collaborators and outside MCP clients. Read-only; the answer is the caller's own.
import { OrchestratorMcpFailure } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { Tool, Toolkit } from "effect/ai";

import * as McpInvocationContext from "../../McpInvocationContext.ts";
import { FWAI_TOOL_PERMISSIONS_TOOL } from "./lookup.ts";

const TOOLS_MAX = 20;

const PermissionEntry = Schema.Struct({
  // A string: the whole catalog as an enum would bloat every run's tool list.
  permission: Schema.String,
  description: Schema.String,
  highRisk: Schema.Boolean,
  status: Schema.optional(
    Schema.Literals(["held", "requestable", "aboveCeiling", "notRequestable", "notHeld"]),
  ),
  snoozedUntil: Schema.optional(Schema.String),
});

const CallEntry = Schema.Struct({
  actions: Schema.optional(Schema.Array(Schema.String)),
  branch: Schema.optional(Schema.Struct({ argument: Schema.String, value: Schema.String })),
  form: Schema.optional(
    Schema.Struct({
      kind: Schema.Literals(["read", "write"]),
      fields: Schema.Array(Schema.String),
    }),
  ),
  permissions: Schema.Array(PermissionEntry),
  status: Schema.Literals(["runs", "confirm", "missing", "refused"]),
  reason: Schema.optional(Schema.String),
  note: Schema.optional(Schema.String),
  moreWith: Schema.optional(
    Schema.Array(
      Schema.Struct({
        argument: Schema.optional(Schema.String),
        value: Schema.optional(Schema.Union([Schema.String, Schema.Boolean])),
        keys: Schema.optional(Schema.Array(Schema.String)),
        includes: Schema.optional(Schema.Array(Schema.String)),
        when: Schema.optional(Schema.String),
        permissions: Schema.Array(PermissionEntry),
      }),
    ),
  ),
});

const FwaiToolPermissionsResult = Schema.Struct({
  caller: Schema.Literals(["groupBot", "owner", "collaborator", "client"]),
  requestable: Schema.optional(Schema.Boolean),
  hint: Schema.optional(Schema.String),
  tools: Schema.Array(
    Schema.Struct({
      tool: Schema.String,
      calls: Schema.optional(Schema.Array(CallEntry)),
      note: Schema.optional(Schema.String),
      error: Schema.optional(Schema.String),
    }),
  ),
});

const ToolPermissionsTool = Tool.make(FWAI_TOOL_PERMISSIONS_TOOL, {
  description:
    "Look up the permissions tools need and your status on each, before calling or asking for them. Name tools as you see them, with the `action` or `arguments` you plan if known; else every action is listed. In a group chat, look up every tool the request needs, then ask for all that is missing in one fwai_permission_request.",
  parameters: Schema.Struct({
    tools: Schema.Array(
      Schema.Struct({
        name: Schema.String.check(Schema.isMaxLength(128)),
        action: Schema.optional(Schema.String.check(Schema.isMaxLength(64))),
        arguments: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
      }),
    ).check(Schema.isMinLength(1), Schema.isMaxLength(TOOLS_MAX)),
  }),
  success: FwaiToolPermissionsResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [McpInvocationContext.McpInvocationContext],
})
  .annotate(Tool.Title, "Look up tool permissions")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false);

export const ToolPermissionsToolkit = Toolkit.make(ToolPermissionsTool);
