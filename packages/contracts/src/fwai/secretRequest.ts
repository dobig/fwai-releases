import * as Schema from "effect/Schema";

import { ThreadId, TrimmedNonEmptyString, TurnItemId } from "../baseSchemas.ts";
import { SecretReference } from "../secretReference.ts";
import { VaultDomain, VaultEntryId, VaultSaveFromRequest } from "./vault.ts";

/**
 * The site a typed value may be typed into pages on, as the user left it on the card: a host, or
 * null for any site. Left out by older clients; the server then binds the card's own `site`.
 */
export const SecretRequestSiteAnswer = Schema.NullOr(VaultDomain);

/**
 * Spread into the answers of `SecretRequestAnswerInput`, ahead of upstream's: a `save` or
 * `reference` answer with `saveToVault` or `site` decodes here before upstream's would drop them.
 */
export const FwaiSecretRequestAnswers = [
  /** A typed value of a request without fields, also kept as a vault entry. */
  Schema.Struct({
    type: Schema.Literal("save"),
    secret: TrimmedNonEmptyString,
    saveToVault: VaultSaveFromRequest,
    site: Schema.optional(SecretRequestSiteAnswer),
  }),
  /** A typed value of a request without fields, with the site the user left on the card. */
  Schema.Struct({
    type: Schema.Literal("save"),
    secret: TrimmedNonEmptyString,
    site: SecretRequestSiteAnswer,
  }),
  /** A value read through a secret provider, with the site the user left on the card. */
  Schema.Struct({
    type: Schema.Literal("reference"),
    reference: SecretReference,
    site: SecretRequestSiteAnswer,
  }),
  /** Answer with a vault entry; `alsoAllowProject` adds this project to its scope. */
  Schema.Struct({
    type: Schema.Literal("vault"),
    entryId: VaultEntryId,
    alsoAllowProject: Schema.optional(Schema.Boolean),
  }),
] as const;

/**
 * The owner allows or denies one use of a vault entry by another account's run, or confirms the
 * site an entry without domains may be typed into pages on. `site` answers a `confirmSite` card;
 * left out, the card's own `site` is confirmed.
 */
export const SecretVaultApprovalInput = Schema.Struct({
  threadId: ThreadId,
  turnItemId: TurnItemId,
  decision: Schema.Literals(["allow", "deny"]),
  site: Schema.optional(VaultDomain),
});
export type SecretVaultApprovalInput = typeof SecretVaultApprovalInput.Type;

export const FWAI_SECRET_REQUEST_FAILURE_MESSAGES = {
  vault_entry_unavailable: "That vault entry no longer exists or is not available here.",
  vault_save_failed: "Could not save the secret to the vault.",
  vault_name_taken: "Another vault entry visible to this project already has that name.",
  invalid_site: "Enter a site such as example.com, or clear it to allow any site.",
  site_required: "Enter the site this secret may be typed into.",
} as const;
