// fwai: where a request of a task below fwai Bot's window shows: in every thread above the one that
// asks, up to the window. Read from the lineage on record, so a thread between them that ended, was
// archived or was deleted breaks nothing.
import type {
  OrchestrationV2AppThread,
  OrchestrationV2ThreadProjection,
  ThreadId,
} from "@t3tools/contracts";
import { othersHadPart } from "@t3tools/shared/fwaiThreadOwner";
import * as Effect from "effect/Effect";

import { threadMarker } from "../agentWorkMarker.ts";
import { isAgentWindowThreadId } from "../personalAgentPolicy.ts";

export interface AskPlace {
  readonly asker: OrchestrationV2AppThread;
  /** The task of the window it works under, itself when the window gave it the work. */
  readonly task: OrchestrationV2AppThread;
  /** Nearest first; the window comes last. */
  readonly above: ReadonlyArray<ThreadId>;
  readonly window: ThreadId;
  /**
   * Somebody else can reach a thread on the way up, or could and left something there, or it is a
   * colleague's: it shows in none.
   */
  readonly apart: boolean;
}

/** Null for what no window gave out, such as a thread the user or the Bot opened by itself. */
export const askPlace = Effect.fn("fwai.jobs.askPlace")(function* <E, E2>(
  read: {
    readonly findThread: (threadId: ThreadId) => Effect.Effect<OrchestrationV2AppThread | null, E>;
    /** Its runs and what was merged into it, also of a deleted one. */
    readonly records: (
      threadId: ThreadId,
    ) => Effect.Effect<Pick<OrchestrationV2ThreadProjection, "runs" | "contextTransfers">, E>;
    /** Whether a job of the window knows the thread, for one whose parent's record is gone. */
    readonly isJobThread: (threadId: ThreadId) => Effect.Effect<boolean, E2>;
    /** The Bot's window now; null while the Bot is off. */
    readonly currentWindow: ThreadId | null;
  },
  threadId: ThreadId,
) {
  const asker = yield* read.findThread(threadId);
  if (asker === null || asker.deletedAt !== null || isAgentWindowThreadId(asker.id)) return null;
  const above: Array<ThreadId> = [];
  let thread = asker;
  let apart = false;
  for (;;) {
    apart ||=
      threadMarker(thread) !== undefined ||
      othersHadPart({ ...(yield* read.records(thread.id)), thread });
    const parent = thread.lineage.parentThreadId;
    if (thread.lineage.relationshipToParent !== "subagent" || parent === null) return null;
    if (above.includes(parent)) return null;
    above.push(parent);
    const next = yield* read.findThread(parent);
    if (isAgentWindowThreadId(parent)) {
      const { currentWindow } = read;
      // Work an earlier window gave out is the current one's to show once that is gone.
      const gone = next === null || next.deletedAt !== null || next.archivedAt !== null;
      if (gone && currentWindow !== null && currentWindow !== parent) above.push(currentWindow);
      return { asker, task: thread, above, window: above.at(-1)!, apart } satisfies AskPlace;
    }
    if (next === null) {
      if (read.currentWindow === null || !(yield* read.isJobThread(thread.id))) return null;
      above.push(read.currentWindow);
      return { asker, task: thread, above, window: read.currentWindow, apart } satisfies AskPlace;
    }
    thread = next;
  }
});
