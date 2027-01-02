// fwai: a server wake into a delegated task's parent thread acts as the parent run that delegated
// it, so a task a group chat request or another account started never wakes its parent as the owner.
import type { OrchestrationV2Run, OrchestrationV2Subagent } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import type { ProjectionStoreV2 } from "../ProjectionStore.ts";
import { runIdentityFields, wakeSourceFields } from "./fwaiFields.ts";
import { fromBeforeOwner } from "./windowAttendance.ts";

type Task = Pick<OrchestrationV2Subagent, "id" | "threadId" | "runId" | "childThreadId">;

/**
 * The identity of the run that delegated `task`; none, with a warning, when that run is unknown or
 * cannot be read. The wake then fails closed: it is not sent rather than sent as the owner.
 * The personal agent's window wakes with this for work someone else had a part in (`ownersOwn`).
 */
export const parentRunIdentity = Effect.fn("fwai.parentRunIdentity")(function* (
  projections: ProjectionStoreV2["Service"],
  task: Task,
) {
  return Option.map(yield* delegatingRun(projections, task), runIdentityFields);
});

/** `parentRunIdentity` with the owner client that run lends the wake (`wakeSourceFields`). */
export const parentRunWakeFields = Effect.fn("fwai.parentRunWakeFields")(function* (
  projections: ProjectionStoreV2["Service"],
  task: Task,
) {
  return Option.map(yield* delegatingRun(projections, task), wakeSourceFields);
});

const delegatingRun = Effect.fnUntraced(function* (
  projections: ProjectionStoreV2["Service"],
  task: Task,
) {
  const run =
    task.runId === null
      ? undefined
      : yield* projections
          .getRun(task.threadId, task.runId)
          .pipe(Effect.orElseSucceed(() => undefined));
  if (run === undefined) {
    yield* Effect.logWarning(
      "not waking a delegated task's parent: its delegating run is unknown",
      {
        threadId: task.threadId,
        taskId: task.id,
        runId: task.runId,
      },
    );
    return Option.none<OrchestrationV2Run>();
  }
  const unattended = yield* fromBeforeOwner(projections, run, [task]);
  return Option.some(unattended ? { ...run, unattended } : run);
});
