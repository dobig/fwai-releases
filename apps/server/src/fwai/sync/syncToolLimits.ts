// fwai: how much of a folder's sync state an agent gets (dobig/fwai_code#641), on a computer and
// from one through its cloud environment alike.
import type {
  FwaiSyncBarrierBinding,
  FwaiSyncBindingStatus,
  FwaiSyncBindingView,
  FwaiSyncEvent,
  FwaiSyncFlushResult,
} from "@t3tools/contracts";

/** The newest events, and a folder's first few conflicts and problems. */
export const EVENT_LIMIT = 30;
const DETAIL_LIMIT = 20;

export const latestEvents = (events: ReadonlyArray<FwaiSyncEvent>) => events.slice(-EVENT_LIMIT);

const trimmedStatus = (status: FwaiSyncBindingStatus): FwaiSyncBindingStatus => ({
  ...status,
  conflicts: status.conflicts.slice(0, DETAIL_LIMIT),
  problems: status.problems.slice(0, DETAIL_LIMIT),
});

export const trimmedView = (view: FwaiSyncBindingView): FwaiSyncBindingView => ({
  ...view,
  status: trimmedStatus(view.status),
});

export const trimmedFlush = (result: FwaiSyncFlushResult): FwaiSyncFlushResult => ({
  ...result,
  status: trimmedStatus(result.status),
  ...(result.events === undefined ? {} : { events: latestEvents(result.events) }),
});

export const trimmedBarrierFlush = (entry: FwaiSyncBarrierBinding): FwaiSyncBarrierBinding => ({
  ...entry,
  conflicts: entry.conflicts.slice(0, DETAIL_LIMIT),
  problems: entry.problems.slice(0, DETAIL_LIMIT),
  ...(entry.events === undefined ? {} : { events: latestEvents(entry.events) }),
});
