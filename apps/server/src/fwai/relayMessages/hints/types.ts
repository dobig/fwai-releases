import { VaultChangedMessage } from "@t3tools/contracts/fwai/relayApi";
import * as Effect from "effect/Effect";

import * as RelayMessageTypes from "../RelayMessageTypes.ts";
import type { DesktopFeatureMessages } from "../undelivered.ts";
import { VaultChangedSignal } from "./VaultChangedSignal.ts";

// fwai: the relay's hints on the message channel. `vault.changed` only starts the vault sync this
// environment already runs; the old `/api/vault/changed` route and the syncs at start and on each
// reconnect stay. A crash after handling loses nothing: the sync at start catches up.

export const hintDesktopMessages: Effect.Effect<DesktopFeatureMessages> = Effect.gen(function* () {
  const signal = yield* VaultChangedSignal;
  return {
    types: [
      RelayMessageTypes.handling({
        definition: VaultChangedMessage,
        // The relay's own hint; no environment can send one.
        handle: (delivery) => (delivery.from === undefined ? signal.changed : Effect.void),
      }),
    ],
    undelivered: [],
  };
});
