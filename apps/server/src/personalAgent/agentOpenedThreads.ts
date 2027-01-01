// fwai: top-level threads the personal agent's window opened for its user, which it looks after
// like its tasks until the user writes there. The agent's own record names them; whether one is
// still the window's is read from the thread each time, so a request already waiting changes hands
// with the user's message.
import {
  MessageId,
  type OrchestrationV2ThreadProjection,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import { ownerAlone, tookOtherContext } from "@t3tools/shared/fwaiThreadOwner";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import type * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import { isUsersOwnMessage } from "./agentWindowReminderCommand.ts";
import { threadMarker } from "./agentWorkMarker.ts";

export const AgentOpenedThread = Schema.Struct({
  threadId: ThreadId,
  windowId: ThreadId,
  /** The window's run that opened it. */
  runId: RunId,
  /** The user's own last message there when the window was last given it; a later one takes it over. */
  userMessageId: Schema.NullOr(MessageId),
  /** The user told the window to leave it. */
  released: Schema.Boolean,
  /** The last run the window was told of. */
  reportedRunId: Schema.NullOr(RunId),
});
export type AgentOpenedThread = typeof AgentOpenedThread.Type;

/** Far more than are open at once; the oldest go first. */
const KEPT = 200;

type Records = Pick<ProjectionStore.ProjectionStoreV2["Service"], "getThreadRecords">;

export const newOpenedThread = (
  input: Pick<AgentOpenedThread, "threadId" | "windowId" | "runId">,
): AgentOpenedThread => ({
  ...input,
  userMessageId: null,
  released: false,
  reportedRunId: null,
});

/** A repeated launch keeps the record it made first. */
export const withOpenedThread = (
  opened: ReadonlyArray<AgentOpenedThread>,
  record: AgentOpenedThread,
): ReadonlyArray<AgentOpenedThread> =>
  opened.some(({ threadId }) => threadId === record.threadId)
    ? opened
    : [...opened, record].slice(-KEPT);

export const changeOpenedThread = (
  opened: ReadonlyArray<AgentOpenedThread>,
  threadId: ThreadId,
  change: Partial<AgentOpenedThread>,
): ReadonlyArray<AgentOpenedThread> =>
  opened.map((record) => (record.threadId === threadId ? { ...record, ...change } : record));

/**
 * An answer to a question, not typed in the thread's composer: the window shows the thread's cards
 * too, and the record does not say where it was answered.
 */
const ANSWER_ID_PREFIX = "async-answer:";

/** What the thread itself says about whose it is. */
export const openedThreadFacts = Effect.fn("fwai.agentOpenedThreads.facts")(function* <E>(
  projections: {
    readonly getThreadRecords: (
      ...args: Parameters<Records["getThreadRecords"]>
    ) => Effect.Effect<
      Pick<OrchestrationV2ThreadProjection, "thread" | "messages" | "contextTransfers">,
      E
    >;
  },
  threadId: ThreadId,
) {
  const { thread, messages, contextTransfers } = yield* projections.getThreadRecords(
    threadId,
    ["messages", "contextTransfers"],
    { messageRoles: ["user"] },
  );
  const written = messages.findLast(
    (message) => isUsersOwnMessage(message) && !message.id.startsWith(ANSWER_ID_PREFIX),
  );
  return {
    thread,
    userMessageId: written?.id ?? null,
    userMessageAt: written?.createdAt ?? null,
    /** Someone else can reach it, or another thread's conversation went into it. */
    othersInvolved: !ownerAlone(thread) || tookOtherContext(threadId, contextTransfers),
  };
});
export type OpenedThreadFacts = Effect.Success<ReturnType<typeof openedThreadFacts>>;

/** Whether the window may still answer and report for it. */
export const isManaged = (
  record: AgentOpenedThread,
  windowId: ThreadId,
  { thread, userMessageId, othersInvolved }: OpenedThreadFacts,
) =>
  record.windowId === windowId &&
  !record.released &&
  thread.deletedAt === null &&
  thread.archivedAt === null &&
  thread.lineage.parentThreadId === null &&
  threadMarker(thread) === undefined &&
  !othersInvolved &&
  userMessageId === record.userMessageId;
