// fwai: the user's own word in a run of the personal agent's window, and when they gave it.
import { type OrchestrationV2ThreadProjection, RunId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import { isTaskApprovalWake } from "../../orchestration-v2/fwai/taskApprovalWake.ts";
import type * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import { isUsersOwnMessage } from "../../personalAgent/agentWindowReminderCommand.ts";
import type * as McpInvocationContext from "../McpInvocationContext.ts";

type GetRecords = ProjectionStore.ProjectionStoreV2["Service"]["getThreadRecords"];

/**
 * When the user last wrote in the calling run; null when they did not, or when the run was told
 * since that a request waits for them: what they said before is no answer to that.
 */
export const userWordAt = Effect.fn("fwai.mcp.userWordAt")(
  function* <E>(
    scope: McpInvocationContext.McpInvocationScope,
    threads: {
      readonly getThreadRecords: (
        ...args: Parameters<GetRecords>
      ) => Effect.Effect<Pick<OrchestrationV2ThreadProjection, "messages">, E>;
    },
  ) {
    const threadId = scope.thread?.threadId;
    const runId = scope.fwaiRun?.runId;
    if (threadId === undefined || runId === undefined) return null;
    const { messages } = yield* threads.getThreadRecords(threadId, ["messages"], {
      messageRoles: ["user"],
      messageRunIds: [RunId.make(runId)],
    });
    let word: DateTime.Utc | null = null;
    let told: DateTime.Utc | null = null;
    for (const message of messages) {
      const at = message.createdAt;
      if (isUsersOwnMessage(message)) {
        if (word === null || DateTime.isGreaterThan(at, word)) word = at;
      } else if (
        isTaskApprovalWake(message.id) &&
        message.notification?.source.kind === "system" &&
        (told === null || DateTime.isGreaterThan(at, told))
      ) {
        told = at;
      }
    }
    return word === null || (told !== null && !DateTime.isGreaterThan(word, told)) ? null : word;
  },
  Effect.orElseSucceed(() => null),
);
