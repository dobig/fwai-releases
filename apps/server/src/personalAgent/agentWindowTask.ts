// fwai: the task of the personal agent's window a waiting thread works for, and whether the window
// may decide its permission requests: only for work the owner alone started and alone can reach.
import {
  NodeId,
  type OrchestrationV2Run,
  type OrchestrationV2Subagent,
  type OrchestrationV2ThreadProjection,
  type RunId,
  type RuntimeMode,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import type * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import { type AgentOpenedThread, isManaged, openedThreadFacts } from "./agentOpenedThreads.ts";
import { isSupervisedMode } from "./agentTaskGrant.ts";
import { ownerAlone, tookOtherContext } from "./agentThreadOwner.ts";
import { MAX_WINDOW_DEPTH } from "./agentWindowFamily.ts";

interface Projections<E> {
  readonly getThreadRecords: (
    ...args: Parameters<ProjectionStore.ProjectionStoreV2["Service"]["getThreadRecords"]>
  ) => Effect.Effect<
    Pick<
      OrchestrationV2ThreadProjection,
      | "thread"
      | "runs"
      | "messages"
      | "subagents"
      | "nodes"
      | "runtimeRequests"
      | "contextTransfers"
    >,
    E
  >;
}

type RunOwner = Pick<OrchestrationV2Run, "actingAccountId" | "originBotDeliveryId" | "unattended">;

const isOthersRun = (run: RunOwner) =>
  run.actingAccountId !== undefined || run.originBotDeliveryId !== undefined;

/** A run the owner started and is there for: no other account, group chat, schedule or webhook. */
const isOwnAttendedRun = (run: RunOwner) => !isOthersRun(run) && run.unattended !== true;

/** The run that made a request. Read from its node, which is stored before the request is. */
const askingRunId = Effect.fn("fwai.agentWindow.askingRunId")(function* <E>(
  projections: Projections<E>,
  threadId: ThreadId,
  requestId: string,
) {
  const { runtimeRequests } = yield* projections.getThreadRecords(threadId, ["runtimeRequests"], {
    runtimeRequestStatuses: ["pending"],
  });
  const request = runtimeRequests.find((entry) => entry.id === requestId);
  if (request === undefined) return null;
  const { nodes } = yield* projections.getThreadRecords(threadId, ["nodes"], {
    nodeIds: [request.nodeId],
  });
  return nodes.find((node) => node.id === request.nodeId)?.runId ?? null;
});

/** The last record: a follow-up adds one of its own, and that is what the task works on now. */
const taskRecord = Effect.fn("fwai.agentWindow.taskRecord")(function* <E>(
  projections: Projections<E>,
  parent: ThreadId,
  child: ThreadId,
) {
  const { subagents } = yield* projections.getThreadRecords(parent, ["subagents"], {
    subagentChildThreadIds: [child],
  });
  const task = subagents.findLast(
    (entry) => entry.origin === "app_owned" && entry.childThreadId === child,
  );
  return task === undefined || task.runId === null ? null : { ...task, runId: task.runId };
});

/** What the window may do about a request below it, and the task of its own that leads there. */
export interface WindowVerdict {
  /**
   * `decide`: the window answers it. `tell`: only the user does, and the window may read it to say
   * what it is. `notify`: only the user does, and someone else may have a hand in it, so the
   * window is told facts only.
   */
  readonly kind: "decide" | "tell" | "notify";
  /** The asking thread runs supervised and the user did not leave its requests to the window. */
  readonly supervised: boolean;
  readonly task: Pick<
    OrchestrationV2Subagent,
    "id" | "threadId" | "title" | "prompt" | "childThreadId"
  > & { readonly runId: RunId };
  /** It is no task but a top-level thread the window opened and still looks after. */
  readonly opened: boolean;
  /** The owner's own attended runs alone asked and delegated on every hop, whatever the modes. */
  readonly ownersOwn: boolean;
}

/** What the agent's own record says of a thread. */
export interface WindowRecord {
  readonly mayApproveTask: (threadId: string, mode: RuntimeMode) => Effect.Effect<boolean>;
  readonly openedThread: (threadId: string) => Effect.Effect<AgentOpenedThread | undefined>;
}

/**
 * Judges a request for the window; null when the thread is neither a task below it nor a thread it
 * opened. It decides only what the owner's own attended runs asked and delegated on every hop.
 */
export const windowVerdict = Effect.fn("fwai.agentWindow.verdict")(function* <E>(
  projections: Projections<E>,
  threadId: string,
  windowId: ThreadId,
  requestId: string,
  record: WindowRecord,
) {
  let id = ThreadId.make(threadId);
  const opened = yield* record.openedThread(id);
  if (opened !== undefined) {
    const facts = yield* openedThreadFacts(projections, id);
    if (!isManaged(opened, windowId, facts)) return null;
  }
  let runId = yield* askingRunId(projections, id, requestId);
  let supervised = false;
  let decides = true;
  let ownersOwn = true;
  let othersInvolved = false;
  for (let depth = 0; depth < MAX_WINDOW_DEPTH; depth++) {
    const { thread, runs, contextTransfers } = yield* projections.getThreadRecords(id, [
      "runs",
      "contextTransfers",
    ]);
    const parent = opened === undefined ? thread.lineage.parentThreadId : windowId;
    if (
      (opened === undefined && thread.lineage.relationshipToParent !== "subagent") ||
      parent === null ||
      thread.deletedAt !== null
    ) {
      return null;
    }
    if (depth === 0) {
      // Left to the window for this one thread: a task below it is supervised on its own account.
      supervised =
        isSupervisedMode(thread.runtimeMode) &&
        !(parent === windowId && (yield* record.mayApproveTask(id, thread.runtimeMode)));
      decides = !supervised && thread.runtimeMode !== "full-access";
    }
    const run = runs.find((entry) => entry.id === runId);
    ownersOwn &&= run !== undefined && isOwnAttendedRun(run);
    decides &&= ownersOwn;
    othersInvolved ||=
      !ownerAlone(thread) ||
      tookOtherContext(id, contextTransfers) ||
      run === undefined ||
      runs.some(isOthersRun);
    const task =
      opened === undefined
        ? yield* taskRecord(projections, parent, id)
        : {
            id: NodeId.make(id),
            threadId: windowId,
            title: thread.title,
            prompt: "",
            childThreadId: id,
            runId: opened.runId,
          };
    if (task === null) return null;
    if (parent !== windowId) {
      id = parent;
      runId = task.runId;
      continue;
    }
    const window = yield* projections.getThreadRecords(windowId, ["runs", "contextTransfers"], {
      runIds: [task.runId],
    });
    const delegating = window.runs.find((entry) => entry.id === task.runId);
    if (window.thread.deletedAt !== null) return null;
    othersInvolved ||=
      !ownerAlone(window.thread) ||
      tookOtherContext(windowId, window.contextTransfers) ||
      delegating === undefined ||
      isOthersRun(delegating);
    ownersOwn &&= !othersInvolved && delegating !== undefined && isOwnAttendedRun(delegating);
    decides &&= ownersOwn;
    return {
      kind: decides ? "decide" : othersInvolved ? "notify" : "tell",
      supervised,
      task,
      opened: opened !== undefined,
      ownersOwn,
    } satisfies WindowVerdict;
  }
  return null;
});
