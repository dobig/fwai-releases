// fwai: what the personal agent's window records of the threads it looks after: the top-level ones
// it opened (`managed`), and the supervised ones whose requests the user left to it
// (`approveForUser`). Only a reply to the user's own message may change either, so a wake for a
// request can never give itself the permission.
import {
  OrchestratorMcpFailure,
  type OrchestrationV2AppThread,
  RunId,
  type RuntimeMode,
  type ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { narrowerRuntimeMode } from "../../orchestration-v2/fwai/fwaiRuntimePolicy.ts";
import type * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import { isManaged, openedThreadFacts } from "../../personalAgent/agentOpenedThreads.ts";
import { isSupervisedMode } from "../../personalAgent/agentTaskGrant.ts";
import { windowVerdict } from "../../personalAgent/agentWindowTask.ts";
import { threadMarker } from "../../personalAgent/agentWorkMarker.ts";
import * as PersonalAgentService from "../../personalAgent/PersonalAgentService.ts";
import * as McpInvocationContext from "../McpInvocationContext.ts";
import { AGENT_OFF_REFUSAL } from "./approveForOthers.ts";
import { isCurrentAgentWindow } from "./currentAgentWindow.ts";
import { ownerOwnCaller } from "./modeGate.ts";
import { userWordAt } from "./windowUserWord.ts";

type Scope = McpInvocationContext.McpInvocationScope;
type Threads = Pick<ThreadManagementService.ThreadManagementService["Service"], "getThreadRecords">;

const refuse = (message: string) =>
  Effect.fail(new OrchestratorMcpFailure({ code: "invalid_request", message }));

/** When the user last wrote in the calling run; null when it does not answer them. */
const ownersWord = (scope: Scope, threads: Threads) =>
  ownerOwnCaller(scope) && scope.fwaiRun?.unattended !== true
    ? userWordAt(scope, threads)
    : Effect.succeed(null);

/**
 * How far the user's word in this run reaches for `threadId`: in a thread the window opened, what
 * they wrote there later says more than what this run answers.
 */
const wordFor = Effect.fn("fwai.mcp.agentWindowThreads.wordFor")(function* (
  scope: Scope,
  threads: Threads,
  threadId: ThreadId,
) {
  const word = yield* ownersWord(scope, threads);
  if (word === null) return "none";
  const agents = yield* Effect.serviceOption(PersonalAgentService.PersonalAgentService);
  if (Option.isNone(agents)) return "none";
  if ((yield* agents.value.openedThread(threadId)) === undefined) return "given";
  return yield* openedThreadFacts(threads, threadId).pipe(
    Effect.map(({ userMessageAt }) =>
      userMessageAt === null || DateTime.isGreaterThan(word, userMessageAt) ? "given" : "older",
    ),
    Effect.orElseSucceed(() => "older" as const),
  );
});

const OLDER_WORD =
  "Your user wrote in that thread after the message you are answering, so it is theirs now. Leave it to them; only a newer message of theirs here can hand it to you.";

/**
 * Refuses `approveForUser` from anywhere but the window's own reply to its user, and for a task
 * that would not run supervised in `mode`.
 */
export const checkApproveForUser = Effect.fn("fwai.mcp.agentWindowThreads.check")(function* (
  scope: Scope,
  threads: Threads,
  input: {
    readonly approveForUser?: boolean | undefined;
    readonly target?: { readonly environmentId?: string | undefined } | undefined;
  },
  mode?: RuntimeMode,
) {
  if (input.approveForUser === undefined) return;
  if (!(yield* isCurrentAgentWindow(scope.thread?.threadId))) {
    return yield* refuse("Only fwai Bot's window may set `approveForUser`. Omit it.");
  }
  const environmentId = input.target?.environmentId;
  if (environmentId !== undefined && environmentId !== scope.environmentId) {
    return yield* refuse(
      "`approveForUser` is only for a task in this environment. Omit it; your user answers a task's requests there.",
    );
  }
  if ((yield* ownersWord(scope, threads)) === null) {
    return yield* refuse(
      "`approveForUser` can only be set in a reply to your user's own message that says so. Until then only they answer this task's requests, on its card.",
    );
  }
  if (input.approveForUser && mode !== undefined && !isSupervisedMode(mode)) {
    return yield* refuse(
      `\`approveForUser\` is only for a supervised task, and this one runs in ${mode} mode, where you decide its requests by this window's rules already. Omit it.`,
    );
  }
});

/** The window's record of a thread it opened, and whether that thread is still the window's. */
const isManagedHere = Effect.fn("fwai.mcp.agentWindowThreads.isManagedHere")(function* (
  scope: Scope,
  threads: Threads,
  threadId: ThreadId,
) {
  const windowId = scope.thread?.threadId;
  const agents = yield* Effect.serviceOption(PersonalAgentService.PersonalAgentService);
  if (Option.isNone(agents) || windowId === undefined) return false;
  const record = yield* agents.value.openedThread(threadId);
  if (record === undefined) return false;
  return yield* openedThreadFacts(threads, threadId).pipe(
    Effect.map((facts) => isManaged(record, windowId, facts)),
    Effect.orElseSucceed(() => false),
  );
});

/** Why the window may not take `threadId` back or give it up in this run. */
const checkManaged = Effect.fn("fwai.mcp.agentWindowThreads.checkManaged")(function* (
  scope: Scope,
  threads: Threads,
  threadId: ThreadId,
  managed: boolean,
) {
  const windowId = scope.thread?.threadId;
  const agents = yield* Effect.serviceOption(PersonalAgentService.PersonalAgentService);
  if (Option.isNone(agents) || !(yield* isCurrentAgentWindow(windowId))) {
    return yield* refuse("Only fwai Bot's window may set `managed`. Omit it.");
  }
  if ((yield* agents.value.openedThread(threadId))?.windowId !== windowId) {
    return yield* refuse(
      "This window did not open that thread, or it was archived since, so it cannot look after it.",
    );
  }
  const word = yield* wordFor(scope, threads, threadId);
  if (word === "none") {
    return yield* refuse("`managed` can only be set in a reply to your user's own message.");
  }
  if (!managed) return;
  if (word === "older") return yield* refuse(OLDER_WORD);
  const others = yield* openedThreadFacts(threads, threadId).pipe(
    Effect.map(({ othersInvolved }) => othersInvolved),
    Effect.orElseSucceed(() => true),
  );
  if (others) {
    return yield* refuse(
      "Others can reach that thread, or another thread's conversation was merged into it, so it stays your user's.",
    );
  }
});

/**
 * A top-level thread the window's own attended run opened here is the window's to look after.
 * True when it is recorded; any other caller's thread is its own. A replayed call (`fresh` false)
 * changes nothing: the user may have taken or archived the thread since.
 */
export const recordOpenedThread = Effect.fn("fwai.mcp.agentWindowThreads.opened")(
  function* (
    scope: Scope,
    { id: threadId, runtimeMode }: Pick<OrchestrationV2AppThread, "id" | "runtimeMode">,
    fresh: boolean,
    input: { readonly approveForUser?: boolean | undefined } = {},
  ) {
    const windowId = scope.thread?.threadId;
    const runId = scope.fwaiRun?.runId;
    const agents = yield* Effect.serviceOption(PersonalAgentService.PersonalAgentService);
    if (
      Option.isNone(agents) ||
      windowId === undefined ||
      runId === undefined ||
      !ownerOwnCaller(scope) ||
      scope.fwaiRun?.unattended === true ||
      !(yield* isCurrentAgentWindow(windowId))
    ) {
      return false;
    }
    if (!fresh) return (yield* agents.value.openedThread(threadId))?.windowId === windowId;
    yield* agents.value.recordOpenedThread({ threadId, windowId, runId: RunId.make(runId) });
    if (input.approveForUser === true) yield* agents.value.setTaskGrant(threadId, runtimeMode);
    return true;
  },
  // The thread runs either way; unrecorded, it is only the user's.
  Effect.catchCause((cause) =>
    Effect.logWarning("a thread the agent's window opened was not recorded", { cause }).pipe(
      Effect.as(false),
    ),
  ),
);

/** Records the choice for a task the checked call delegated, in the mode it runs in. */
export const recordApproveForUser = Effect.fn("fwai.mcp.agentWindowThreads.record")(function* (
  threadId: ThreadId | null,
  allowed: boolean | undefined,
  mode: RuntimeMode,
) {
  if (threadId === null || allowed === undefined) return;
  const agents = yield* Effect.serviceOption(PersonalAgentService.PersonalAgentService);
  if (Option.isNone(agents)) return;
  yield* agents.value
    .setTaskGrant(threadId, allowed ? mode : null)
    .pipe(
      Effect.catch(() => refuse("`approveForUser` could not be saved; only your user answers.")),
    );
});

/**
 * `t3_thread_configure` on a task of the window: `managed`, `approveForUser`, and a run mode that
 * would take a supervised task's requests away from the user, which needs their own word alike.
 * Checks them, and returns what writes them: last, once the rest of the call is through.
 */
export const checkTaskGrant = Effect.fn("fwai.mcp.agentWindowThreads.configure")(function* (
  scope: Scope,
  threads: Threads,
  thread: Pick<OrchestrationV2AppThread, "id" | "lineage" | "originAgentRequestId" | "runtimeMode">,
  input: {
    readonly approveForUser?: boolean | undefined;
    readonly managed?: boolean | undefined;
    readonly runtimeMode?: RuntimeMode | undefined;
  },
) {
  const mode = input.runtimeMode ?? thread.runtimeMode;
  yield* checkApproveForUser(scope, threads, { approveForUser: input.approveForUser }, mode);
  if (input.managed !== undefined) yield* checkManaged(scope, threads, thread.id, input.managed);
  if (
    isSupervisedMode(thread.runtimeMode) &&
    narrowerRuntimeMode(mode, thread.runtimeMode) !== mode &&
    (yield* isCurrentAgentWindow(scope.thread?.threadId))
  ) {
    const word = yield* wordFor(scope, threads, thread.id);
    if (word === "older") return yield* refuse(OLDER_WORD);
    if (word === "none") {
      return yield* refuse(
        "This thread is supervised: only your user may raise its mode. Ask them, and do it in your reply to their answer.",
      );
    }
  }
  if (input.approveForUser !== undefined) {
    const ownTask =
      thread.lineage.parentThreadId === scope.thread?.threadId &&
      thread.lineage.relationshipToParent === "subagent" &&
      threadMarker(thread) === undefined;
    if (!ownTask && !(input.managed ?? (yield* isManagedHere(scope, threads, thread.id)))) {
      return yield* refuse(
        "`approveForUser` is only for a task this window delegated, or a thread it opened and still looks after.",
      );
    }
    if (input.approveForUser && (yield* wordFor(scope, threads, thread.id)) !== "given") {
      return yield* refuse(OLDER_WORD);
    }
  }
  const { managed } = input;
  return Effect.gen(function* () {
    if (managed !== undefined) {
      const agents = yield* Effect.serviceOption(PersonalAgentService.PersonalAgentService);
      if (Option.isSome(agents)) {
        yield* agents.value
          .setManaged(thread.id, managed)
          .pipe(Effect.catch(() => refuse("`managed` could not be saved.")));
      }
    }
    yield* recordApproveForUser(thread.id, input.approveForUser, mode);
  });
});

/**
 * Asked again right before an approval of the window is sent: the user may have taken the thread
 * over, changed its mode or turned the agent off since the call was let through.
 */
export const recheckWindowApproval = Effect.fn("fwai.mcp.agentWindowThreads.recheck")(function* (
  threads: Threads,
  threadId: ThreadId,
  requestId: string,
) {
  const { thread } = yield* McpInvocationContext.McpInvocationContext;
  const agents = yield* Effect.serviceOption(PersonalAgentService.PersonalAgentService);
  if (thread === undefined || Option.isNone(agents)) return;
  if (!(yield* agents.value.isAgentThread(thread.threadId))) return;
  if (!(yield* isCurrentAgentWindow(thread.threadId))) return yield* refuse(AGENT_OFF_REFUSAL);
  const verdict = yield* windowVerdict(
    threads,
    threadId,
    thread.threadId,
    requestId,
    agents.value,
  ).pipe(Effect.orElseSucceed(() => null));
  if (verdict?.kind !== "decide") {
    return yield* refuse(
      "This request is no longer yours to approve: your user took the thread over, or changed how it runs. Nothing was approved. Do not try again.",
    );
  }
});

/** What reading a thread's settings says of it, for the window. */
export const windowSettingsOf = Effect.fn("fwai.mcp.agentWindowThreads.read")(function* (
  scope: Scope,
  threads: Threads,
  threadId: ThreadId,
) {
  const agents = yield* Effect.serviceOption(PersonalAgentService.PersonalAgentService);
  if (Option.isNone(agents) || !(yield* isCurrentAgentWindow(scope.thread?.threadId))) return {};
  const opened = (yield* agents.value.openedThread(threadId)) !== undefined;
  const allowed = yield* threads.getThreadRecords(threadId, []).pipe(
    Effect.flatMap(({ thread }) => agents.value.mayApproveTask(threadId, thread.runtimeMode)),
    Effect.orElseSucceed(() => false),
  );
  return {
    ...(allowed ? { approveForUser: true } : {}),
    ...(opened ? { managed: yield* isManagedHere(scope, threads, threadId) } : {}),
  };
});
