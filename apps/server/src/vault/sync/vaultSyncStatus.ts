import type { VaultSyncStatus } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import type * as VaultEntrySync from "./VaultEntrySync.ts";

/** A membership change's status with this environment's upload state, as Settings shows it. */
export const withUploadState = <E, R>(
  entrySync: VaultEntrySync.VaultEntrySync["Service"],
  status: Effect.Effect<VaultSyncStatus, E, R>,
) =>
  Effect.zipWith(status, entrySync.uploadState(), (membership, upload) => ({
    ...membership,
    ...upload,
  }));
