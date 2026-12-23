// fwai: `fwai_thread_rollback`, the thread's Rewind to an earlier turn as an MCP tool.
import {
  FwaiThreadCheckpoints,
  FwaiThreadRollbackInput,
  FwaiThreadRolledBack,
  OrchestratorMcpFailure,
} from "@t3tools/contracts";
import {
  findRewindCheckpoint,
  rewindRestoresFiles,
  rewindTargets,
} from "@t3tools/shared/fwaiThreadRewind";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { Tool, Toolkit } from "effect/ai";

import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../McpInvocationContext.ts";
import * as McpToolAccess from "../McpToolAccess.ts";
import { dispatchFailure, newCommandId, readThread } from "../threadAccess.ts";

export const FWAI_THREAD_ROLLBACK_TOOL = "fwai_thread_rollback";

const ThreadRollbackTool = Tool.make(FWAI_THREAD_ROLLBACK_TOOL, {
  description:
    "Rewind a thread to an earlier turn, as the user's Rewind does; changes only that thread. Omit `threadId` for this thread. list: the turns it can return to. rollback: return to `turnCount`, removing later turns, and restore its files if `restoreFiles` (default: whether that turn kept files). Not while a turn runs.",
  parameters: FwaiThreadRollbackInput,
  success: Schema.Union([FwaiThreadCheckpoints, FwaiThreadRolledBack]),
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    SecureRandom.SecureRandom,
  ],
})
  .annotate(Tool.Title, "Rewind a thread")
  .annotate(Tool.Destructive, true);

export const ThreadRollbackToolkit = Toolkit.make(ThreadRollbackTool);

const invalid = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });

const list = Effect.fn("fwai.mcp.threadRollbackList")(function* (input: FwaiThreadRollbackInput) {
  const { projection } = yield* readThread(input.threadId, ["checkpoints", "checkpointScopes"]);
  return {
    threadId: projection.thread.id,
    checkpoints: rewindTargets(projection).map(({ turnCount, checkpoint }) => ({
      turnCount,
      checkpointId: checkpoint.id,
      runId: checkpoint.runId,
      conversationOnly: !rewindRestoresFiles(checkpoint),
      changedFiles: checkpoint.filesTotal?.count ?? checkpoint.files.length,
      capturedAt: DateTime.formatIso(checkpoint.capturedAt),
    })),
  };
});

const rollback = Effect.fn("fwai.mcp.threadRollback")(function* (input: FwaiThreadRollbackInput) {
  if (input.turnCount === undefined) return yield* invalid("rollback needs `turnCount`.");
  const turnCount = input.turnCount;
  const { threads, projection } = yield* readThread(input.threadId, [
    "checkpoints",
    "checkpointScopes",
  ]);
  const checkpoint = findRewindCheckpoint(projection, turnCount);
  if (checkpoint === undefined) {
    return yield* invalid(`The thread has no turn ${turnCount} to return to; see action list.`);
  }
  const restoreFiles = input.restoreFiles ?? rewindRestoresFiles(checkpoint);
  // A missing snapshot may still restore a task folder's repositories; the orchestrator decides.
  if (restoreFiles && checkpoint.status !== "missing" && !rewindRestoresFiles(checkpoint)) {
    return yield* invalid(
      `Turn ${turnCount} kept only the conversation; call again with restoreFiles: false.`,
    );
  }
  const result = yield* threads
    .dispatch({
      type: "checkpoint.rollback",
      commandId: yield* newCommandId(),
      threadId: projection.thread.id,
      scopeId: checkpoint.scopeId,
      checkpointId: checkpoint.id,
      restoreFiles,
    })
    .pipe(Effect.mapError(dispatchFailure));
  return { sequence: result.sequence, turnCount, restoredFiles: restoreFiles };
});

export const layer = McpToolAccess.toLayer(ThreadRollbackToolkit, {
  [FWAI_THREAD_ROLLBACK_TOOL]: McpToolAccess.either(
    (input: FwaiThreadRollbackInput) => input.action === "list",
    McpToolAccess.reads(list),
    McpToolAccess.writesThreads((input: FwaiThreadRollbackInput) => [input.threadId], rollback),
  ),
});
