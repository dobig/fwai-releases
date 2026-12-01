import * as Schema from "effect/Schema";

import { TrimmedNonEmptyString } from "../baseSchemas.ts";
import { VaultDomains, VaultEntryKind, VaultEntryName } from "./vault.ts";

/** Spread into upstream's `OrchestratorMcpDelegatedTaskStatus`. */
export const FWAI_ORCHESTRATOR_MCP_DELEGATED_TASK_STATUSES = [
  /** A linked thread in another environment (#21): its owner must approve its commands. */
  "waiting_for_owner_approval",
  /** A linked thread in another environment cannot be reached right now. */
  "peer_offline",
] as const;

/** Spread into upstream's `OrchestratorMcpRequestSecretInput`. */
export const FwaiOrchestratorMcpRequestSecretFields = {
  name: Schema.optional(VaultEntryName).annotate({
    description:
      "A vault entry from secret_list. The owner's runs get it without a card; others wait for the owner to allow it.",
  }),
} as const;

/** Vault entries the caller's project may use. Never values. */
export const OrchestratorMcpSecretListResult = Schema.Struct({
  entries: Schema.Array(
    Schema.Struct({
      name: VaultEntryName,
      kind: VaultEntryKind,
      username: Schema.optional(TrimmedNonEmptyString),
      domains: VaultDomains,
    }),
  ),
});
export type OrchestratorMcpSecretListResult = typeof OrchestratorMcpSecretListResult.Type;

/** Spread into `OrchestratorMcpFailure` codes: vault tool failures, messages from VAULT_TOOL_FAILURE_MESSAGES. */
export const FWAI_ORCHESTRATOR_MCP_FAILURE_CODES = [
  "not_allowed",
  "out_of_scope",
  "ambiguous_name",
  "approval_denied",
] as const;
