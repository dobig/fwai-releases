// fwai: cloud sync as an environment sees it: the bindings desktops registered there (read-only,
// for clients without the desktop bridge) and the cloud history of synced folders; and the sync
// a desktop's own local server runs (`fwai.localSync.*`).
import { WS_METHODS } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import type { Atom } from "effect/reactivity";

import type * as EnvironmentRegistry from "../connection/registry.ts";
import { requestGuarded } from "../rpc/client.ts";
import {
  applyFwaiLocalSyncInput,
  type FwaiLocalSyncInput,
  type FwaiLocalSyncState,
} from "./fwaiLocalSyncState.ts";
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
  createEnvironmentRpcSubscriptionAtomFamily,
} from "./runtime.ts";

export { mergeSyncEvents, type FwaiLocalSyncState } from "./fwaiLocalSyncState.ts";

export function createFwaiSyncEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry.EnvironmentRegistry | R, E>,
) {
  return {
    bindings: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:fwai-sync:bindings",
      tag: WS_METHODS.fwaiSyncListBindings,
      staleTimeMs: 30_000,
    }),
    listSnapshots: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:fwai-sync:snapshots-list",
      tag: WS_METHODS.syncSnapshotsList,
    }),
    createSnapshot: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:fwai-sync:snapshots-create",
      tag: WS_METHODS.syncSnapshotsCreate,
    }),
    fileVersions: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:fwai-sync:snapshots-file-versions",
      tag: WS_METHODS.syncSnapshotsFileVersions,
    }),
    restoreSnapshot: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:fwai-sync:snapshots-restore",
      tag: WS_METHODS.syncSnapshotsRestore,
    }),
    /**
     * The local server's bindings, live statuses and recent events. Each snapshot (the first one,
     * and again after a reconnect or a binding change) also reads the events it may have missed.
     */
    localSync: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
      label: "environment-data:fwai-sync:local",
      tag: WS_METHODS.localSyncSubscribe,
      transform: (stream) =>
        Stream.suspend(() => {
          let state: FwaiLocalSyncState | null = null;
          return stream.pipe(
            Stream.mapEffect((update) =>
              update.type === "snapshot" && update.snapshot.availability.available
                ? requestGuarded(WS_METHODS.localSyncCommand, { type: "listEvents" }).pipe(
                    Effect.map((result): ReadonlyArray<FwaiLocalSyncInput> =>
                      result.type === "events"
                        ? [update, { type: "history", events: result.events }]
                        : [update],
                    ),
                    Effect.catchCause(() =>
                      Effect.succeed<ReadonlyArray<FwaiLocalSyncInput>>([update]),
                    ),
                  )
                : Effect.succeed<ReadonlyArray<FwaiLocalSyncInput>>([update]),
            ),
            Stream.map((inputs) => {
              for (const input of inputs) state = applyFwaiLocalSyncInput(state, input);
              return state;
            }),
            Stream.filter((current): current is FwaiLocalSyncState => current !== null),
          );
        }),
    }),
    localSyncCommand: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:fwai-sync:local-command",
      tag: WS_METHODS.localSyncCommand,
    }),
  };
}
