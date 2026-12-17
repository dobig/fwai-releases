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
  const seen = new Set<string>();
  const merged: FwaiSyncEvent[] = [];
  for (const event of [...older, ...newer]) {
    if (seen.has(event.id)) continue;
    seen.add(event.id);
    merged.push(event);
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
