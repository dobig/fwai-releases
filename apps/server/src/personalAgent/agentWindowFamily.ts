// fwai: which threads belong to the personal agent's window: the tasks it delegated, and theirs.
import { type OrchestrationV2ThreadProjection, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import type * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import { isAgentWindowThreadId } from "./personalAgentPolicy.ts";

/** How many parents a thread may sit below the window; deeper counts as below it. */
export const MAX_WINDOW_DEPTH = 32;

/** A thread's parent: null for a top-level thread, `unreadable` when it could not be read. */
export type ParentOf = (threadId: ThreadId) => Effect.Effect<string | null | "unreadable">;

/** Reads a deleted thread too, where a shell is gone and would pass for a top-level thread. */
export const recordedParentOf =
  <E>(
    read: (threadId: ThreadId) => Effect.Effect<Pick<OrchestrationV2ThreadProjection, "thread">, E>,
  ): ParentOf =>
  (threadId) =>
    read(threadId).pipe(
      Effect.map(({ thread }) => thread.lineage.parentThreadId),
      Effect.orElseSucceed(() => "unreadable" as const),
    );

export const projectedParentOf = (
  projections: Option.Option<ProjectionStore.ProjectionStoreV2["Service"]>,
): ParentOf =>
  Option.isNone(projections)
    ? () => Effect.succeed("unreadable")
    : recordedParentOf((threadId) => projections.value.getThreadRecords(threadId, []));

/**
 * Whether the thread or anything it comes from, delegated or forked, deleted or not, `matches`. A
 * lineage that cannot be read, or is too deep, counts as one: callers only ever withhold by this.
 */
export const descendsFrom = Effect.fn("fwai.agentWindow.descendsFrom")(function* (
  matches: (threadId: ThreadId) => Effect.Effect<boolean>,
  parentOf: ParentOf,
  threadId: string,
) {
  let id = threadId.trim();
  for (let depth = 0; depth <= MAX_WINDOW_DEPTH; depth++) {
    if (yield* matches(ThreadId.make(id))) return true;
    const parent = yield* parentOf(ThreadId.make(id));
    if (parent === "unreadable") return true;
    if (parent === null || parent.trim() === "") return false;
    id = parent.trim();
  }
  return true;
});

/** Whether the thread is a window or comes from one. */
export const descendsFromAgentWindow = (parentOf: ParentOf, threadId: string) =>
  descendsFrom((id) => Effect.succeed(isAgentWindowThreadId(id)), parentOf, threadId);
