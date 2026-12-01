import * as Schema from "effect/Schema";

import { ThreadId, TrimmedNonEmptyString, TurnItemId } from "../baseSchemas.ts";
import { VaultEntryId, VaultSaveFromRequest } from "./vault.ts";

/**
 * Spread into the answers of `SecretRequestAnswerInput`, ahead of upstream's: a `save` answer with
 * `saveToVault` decodes here before upstream's plain `save` would drop the field.
 */
export const FwaiSecretRequestAnswers = [
  /** A typed value of a request without fields, also kept as a vault entry. */
  Schema.Struct({
    type: Schema.Literal("save"),
    secret: TrimmedNonEmptyString,
    saveToVault: VaultSaveFromRequest,
  }),
  /** Answer with a vault entry; `alsoAllowProject` adds this project to its scope. */
  Schema.Struct({
    type: Schema.Literal("vault"),
    entryId: VaultEntryId,
    alsoAllowProject: Schema.optional(Schema.Boolean),
  }),
] as const;

/** The owner allows or denies one use of a vault entry by another account's run. */
export const SecretVaultApprovalInput = Schema.Struct({
  threadId: ThreadId,
  turnItemId: TurnItemId,
  decision: Schema.Literals(["allow", "deny"]),
});
export type SecretVaultApprovalInput = typeof SecretVaultApprovalInput.Type;

export const FWAI_SECRET_REQUEST_FAILURE_MESSAGES = {
  vault_entry_unavailable: "That vault entry no longer exists or is not available here.",
  vault_save_failed: "Could not save the secret to the vault.",
  vault_name_taken: "Another vault entry visible to this project already has that name.",
} as const;
