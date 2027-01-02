import * as Schema from "effect/Schema";

import { VaultSyncCursor } from "../relayVault.ts";
import { defineRelayMessageType } from "./relayMessages.ts";

// fwai: hints on the message channel: content-free nudges that start a sync the
// environment already knows how to run. The vault hint replaces `POST /api/vault/changed`.

export const VAULT_MESSAGES_FEATURE = "vaultMessages";
/** Type prefix `relay.undelivered` notices are routed by. */
export const VAULT_MESSAGE_TYPE_PREFIX = "vault.";
export const VAULT_CHANGED_KEY = "vault";

/** Relay → computer: the vault moved on to `cursor`; sync from the cursor held here. */
export const VaultChangedBody = Schema.Struct({ cursor: VaultSyncCursor });
export type VaultChangedBody = typeof VaultChangedBody.Type;
export const VaultChangedMessage = defineRelayMessageType({
  type: "vault.changed",
  body: VaultChangedBody,
  latest: true,
  feature: VAULT_MESSAGES_FEATURE,
});
