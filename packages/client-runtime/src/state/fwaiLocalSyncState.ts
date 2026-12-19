// fwai: the desktop's local server's cloud sync, folded from `fwai.localSync.subscribe`.
import type { FwaiLocalSyncSnapshot, FwaiLocalSyncUpdate, FwaiSyncEvent } from "@t3tools/contracts";

export interface FwaiLocalSyncState {
  readonly snapshot: FwaiLocalSyncSnapshot;
  /** Safety events of every binding, newest last. */
  readonly events: ReadonlyArray<FwaiSyncEvent>;
}

/** An update from the stream, or the recent history read when a snapshot arrives. */
export type FwaiLocalSyncInput =
  | FwaiLocalSyncUpdate
  | { readonly type: "history"; readonly events: ReadonlyArray<FwaiSyncEvent> };

const MAX_EVENTS = 200;

export function mergeSyncEvents(
  older: ReadonlyArray<FwaiSyncEvent>,
  newer: ReadonlyArray<FwaiSyncEvent>,
): ReadonlyArray<FwaiSyncEvent> {
  const at = new Map<string, number>();
  const merged: FwaiSyncEvent[] = [];
  for (const event of [...older, ...newer]) {
    const index = at.get(event.id);
    if (index === undefined) {
      at.set(event.id, merged.length);
      merged.push(event);
    } else if (event.type === "conflict-resolved" && event.restoredAt !== undefined) {
      // A restored copy comes back as the same event, marked.
      merged[index] = event;
    }
  }
  return merged.slice(-MAX_EVENTS);
}

/** Null until the first snapshot; statuses and events before it have nothing to land on. */
export function applyFwaiLocalSyncInput(
  state: FwaiLocalSyncState | null,
  input: FwaiLocalSyncInput,
): FwaiLocalSyncState | null {
  switch (input.type) {
    case "snapshot":
      return { snapshot: input.snapshot, events: state?.events ?? [] };
    case "status":
      if (state === null) return null;
      return {
        ...state,
        snapshot: {
          ...state.snapshot,
          bindings: state.snapshot.bindings.map((view) =>
            view.binding.id === input.status.bindingId ? { ...view, status: input.status } : view,
          ),
        },
      };
    case "event":
      return state === null
        ? null
        : { ...state, events: mergeSyncEvents(state.events, [input.event]) };
    case "history":
      return state === null
        ? null
        : { ...state, events: mergeSyncEvents(input.events, state.events) };
  }
}
