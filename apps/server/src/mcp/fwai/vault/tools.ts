import {
  FwaiVaultToolInput,
  FwaiVaultToolResult,
  OrchestratorMcpFailure,
} from "@t3tools/contracts";
import { Tool, Toolkit } from "effect/ai";

import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as SecretRequests from "../../../secrets/SecretRequests.ts";
import * as VaultEntrySync from "../../../vault/sync/VaultEntrySync.ts";
import * as VaultSyncKeys from "../../../vault/sync/VaultSyncKeys.ts";
import * as VaultService from "../../../vault/VaultService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

// fwai: the owner's vault as Settings → Secrets manages it.

const VaultTool = Tool.make("fwai_vault", {
  description:
    "Manage the environment owner's secrets vault, which every project and thread here shares (not only this thread). Values never come back. list: entries. create: `entry` {name, kind, value, username?, domains?, scope? (default global)}. update: `id` + changed `entry` fields (`username: null` clears). delete: `id`. restore_previous: `id` of an entry `list` shows with `previous`, the value another environment's change replaced or deleted. Give `entry.value` as {value} or {secretRef} from `request_secret`; never ask in chat. Sync across the owner's environments: sync_status, sync_join, sync_leave, sync_turn_off (for every environment), sync_rotate, sync_revoke (`syncEnvironmentId`). Another account's run asking to use an entry: approvals lists them; answer_approval with `threadId`, `requestId`, `decision`.",
  parameters: FwaiVaultToolInput,
  success: FwaiVaultToolResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    VaultService.VaultService,
    VaultSyncKeys.VaultSyncKeys,
    VaultEntrySync.VaultEntrySync,
    SecretRequests.SecretRequests,
  ],
})
  .annotate(Tool.Title, "Manage the vault")
  .annotate(Tool.Destructive, true);

export const VaultToolkit = Toolkit.make(VaultTool);
