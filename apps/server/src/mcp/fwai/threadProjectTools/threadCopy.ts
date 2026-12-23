// fwai: `fwai_thread_copy`: a thread copied to another environment of the owner's account by the
// app the user sent this message from, as its Copy to environment does: the app carries the copy
// over its own connections to both environments.
import {
  FwaiClientActionError,
  McpThreadCopyInput,
  McpThreadCopyResult,
  OrchestratorMcpFailure,
} from "@t3tools/contracts";
import { formatThreadLink } from "@t3tools/shared/threadLinks";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { Tool, Toolkit } from "effect/ai";

import * as FwaiClientActions from "../../../fwai/clientActions/FwaiClientActions.ts";
import { sha256Hex } from "../../../link/linkEnvelopeRoute.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { readCaller, unavailable } from "../../threadAccess.ts";
import { requestOriginClient } from "../currentClient/originClient.ts";
import { required } from "./required.ts";

/** A copy with code moves a git bundle through the app; it gets more room than a quick action. */
const COPY_TIMEOUT = Duration.minutes(5);

const ThreadCopyTool = Tool.make("fwai_thread_copy", {
  description:
    "Copy a thread to another environment of this account (e.g. this computer to a cloud environment) as a new thread there; this one stays as it is. The app the user sent this message from carries it, as its Copy to environment does. targets: where it can go, each environment's projects and whether code can come too. copy: `targetEnvironmentId`, `projectId` there; `withCode` also brings the branch and uncommitted work, only into a project targets marks `withCode`.",
  parameters: McpThreadCopyInput,
  success: McpThreadCopyResult,
  failure: Schema.Union([FwaiClientActionError, OrchestratorMcpFailure]),
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    FwaiClientActions.FwaiClientActions,
  ],
})
  .annotate(Tool.Title, "Copy a thread to another environment")
  .annotate(Tool.Destructive, false)
  .annotate(Tool.OpenWorld, true);

export const ThreadCopyToolkit = Toolkit.make(ThreadCopyTool);

/** The thread to copy and its project, which decides where its code can go. */
const sourceThread = Effect.fn("fwai.mcp.threadCopy.source")(function* (
  threadId: McpThreadCopyInput["threadId"],
) {
  const { caller } = yield* readCaller();
  const id = threadId ?? caller?.id;
  if (id === undefined) {
    return yield* new OrchestratorMcpFailure({
      code: "target_required",
      message: "Pass threadId: this MCP client is not running inside a T3 thread.",
    });
  }
  const shell = yield* ThreadManagementService.ThreadManagementService.use((threads) =>
    threads.getThreadShell(id),
  ).pipe(Effect.mapError(unavailable));
  if (shell === null) {
    return yield* new OrchestratorMcpFailure({
      code: "thread_not_found",
      message: `Thread ${id} was not found.`,
    });
  }
  return { threadId: id, shell };
});

export const layer = McpToolAccess.toLayer(ThreadCopyToolkit, {
  fwai_thread_copy: McpToolAccess.either(
    (input) => input.action === "targets",
    McpToolAccess.reads((input) =>
      Effect.gen(function* () {
        const { shell } = yield* sourceThread(input.threadId);
        const answer = yield* requestOriginClient({
          action: "thread_copy_targets",
          sourceProjectId: shell.projectId,
        });
        if (answer.action !== "thread_copy_targets") {
          return yield* Effect.die("The client answered another action.");
        }
        return { targets: answer.targets };
      }),
    ),
    McpToolAccess.writesEnvironment((input) =>
      Effect.gen(function* () {
        const { threadId, shell } = yield* sourceThread(input.threadId);
        const targetEnvironmentId = yield* required(input, "targetEnvironmentId");
        const projectId = yield* required(input, "projectId");
        const withCode = input.withCode ?? false;
        // The same copy asked again with nothing new in the thread, as after an answer lost to a
        // timeout, lands on the thread the first one made; a new turn or message makes a new copy.
        const copyId = yield* sha256Hex(
          [
            threadId,
            targetEnvironmentId,
            projectId,
            withCode ? "code" : "conversation",
            shell.latestRunId ?? "",
            shell.latestUserMessageAt === null ? "" : DateTime.formatIso(shell.latestUserMessageAt),
          ].join("\n"),
        );
        const answer = yield* requestOriginClient(
          {
            action: "thread_copy",
            threadId,
            sourceProjectId: shell.projectId,
            targetEnvironmentId,
            projectId,
            withCode,
            copyId,
          },
          { timeout: COPY_TIMEOUT },
        );
        if (answer.action !== "thread_copy") {
          return yield* Effect.die("The client answered another action.");
        }
        return {
          threadId: answer.threadId,
          link: formatThreadLink({ environmentId: targetEnvironmentId, threadId: answer.threadId }),
          ...(answer.codeSkipped ? { codeSkipped: true } : {}),
        };
      }),
    ),
  ),
});
