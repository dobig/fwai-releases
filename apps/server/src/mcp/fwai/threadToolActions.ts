// fwai: the actions and fields fwai adds to upstream's thread tools. Each upstream handler
// routes them here with a marked hook; the access rule each needs is declared here as upstream
// declares its own, and every write goes through the same commands and services the UI uses.
import {
  type CommandId,
  FWAI_PENDING_REQUEST_ACTIONS,
  FWAI_QUEUE_ACTIONS,
  FWAI_THREAD_CONFIGURE_FIELD_NAMES,
  FWAI_THREAD_ORGANIZE_ACTIONS,
  type FwaiPendingApproval,
  type FwaiPendingRequestAction,
  type FwaiQueueAction,
  type FwaiThreadOrganizeAction,
  MessageId,
  type OrchestrationV2Command,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2Run,
  type OrchestrationV2ThreadShell,
  OrchestratorMcpFailure,
  type RunId,
  type ThreadId,
  type ThreadToolOverrides,
} from "@t3tools/contracts";
import {
  latestRootProviderFailure,
  usageLimitBlockedRun,
} from "@t3tools/shared/orchestrationV2ThreadError";
import { LEADING_ORDER_TIER, pinOrderKeyBetween } from "@t3tools/shared/pinOrderKey";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type { Tool, Toolkit } from "effect/ai";

import * as CheckpointDiffQuery from "../../checkpointing/CheckpointDiffQuery.ts";
import { withoutSecrets } from "../../fwai/secretText.ts";
import * as ThreadMessageIntake from "../../orchestration-v2/ThreadMessageIntake.ts";
import { isAgentWindowThreadId } from "../../personalAgent/personalAgentPolicy.ts";
import * as ThreadWorkspaceService from "../../project/ThreadWorkspaceService.ts";
import * as WorktreeSetupTracker from "../../project/WorktreeSetupTracker.ts";
import * as ProviderRegistry from "../../provider/ProviderRegistry.ts";
import {
  providerOptionDescriptors,
  refuseAgentModePick,
  resolveInteractionMode,
  resolveRuntimeMode,
} from "../delegatedTaskModes.ts";
import * as McpToolAccess from "../McpToolAccess.ts";
import {
  dispatchFailure,
  newCommandId,
  readCaller,
  readThread,
  unavailable,
} from "../threadAccess.ts";
import { resolveAttachmentReferences } from "../toolkits/attachment/handlers.ts";
import { checkTaskGrant, recheckWindowApproval, windowSettingsOf } from "./agentWindowThreads.ts";
import { currentCallerRun } from "./callerRun.ts";
import { isCurrentAgentWindow } from "./currentAgentWindow.ts";
import { ThreadToolkit } from "../toolkits/thread/tools.ts";

type ThreadTools = (typeof ThreadToolkit)["tools"];
type Params<Name extends keyof ThreadTools> = Tool.Parameters<ThreadTools[Name]>;
type WithAction<P, A> = Omit<P, "action"> & { readonly action: A };
type Handle<P, A, E, R> = McpToolAccess.Declaration<(params: P) => Effect.Effect<A, E, R>>;

/**
 * One tool, fwai's handler for the calls `isFwai` picks and upstream's for the rest. Each side is
 * typed with only its own actions, so upstream's exhaustive switches stay as they are.
 */
const routed =
  <P, Fwai, Upstream>(isFwai: (params: P) => boolean) =>
  <A, E, R, A2, E2, R2>(fwai: Handle<Fwai, A, E, R>, upstream: Handle<Upstream, A2, E2, R2>) =>
    McpToolAccess.either<P, A, E, R, A2, E2, R2>(
      isFwai,
      fwai as unknown as Handle<P, A, E, R>,
      upstream as unknown as Handle<P, A2, E2, R2>,
    );

const byActions = <P extends { readonly action: string }, F extends P["action"]>(
  actions: ReadonlyArray<F>,
) =>
  routed<P, WithAction<P, F>, WithAction<P, Exclude<P["action"], F>>>((params) =>
    (actions as ReadonlyArray<string>).includes(params.action),
  );

const invalid = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });

/** A field the chosen action needs. */
const required = <A>(value: A | undefined, name: string) =>
  value === undefined
    ? Effect.fail(invalid(`This action needs \`${name}\`.`))
    : Effect.succeed(value);

const iso = (value: DateTime.Utc | null | undefined) =>
  value == null ? null : DateTime.formatIso(value);

const dispatchOn = Effect.fn("fwai.mcp.dispatchThreadCommand")(function* (
  threadId: ThreadId | undefined,
  command: (common: { commandId: CommandId; threadId: ThreadId }) => OrchestrationV2Command,
) {
  const { threads, projection } = yield* readThread(threadId);
  const result = yield* threads
    .dispatch(command({ commandId: yield* newCommandId(), threadId: projection.thread.id }))
    .pipe(Effect.mapError(dispatchFailure));
  return { sequence: result.sequence };
});

type OrganizeParams = Params<"t3_thread_organize">;
type FwaiOrganize = WithAction<OrganizeParams, FwaiThreadOrganizeAction>;

const organizeStatus = Effect.fn("fwai.mcp.organizeStatus")(function* (input: FwaiOrganize) {
  const { projection } = yield* readThread(input.threadId, ["providerSessions"]);
  const { thread } = projection;
  return {
    threadId: thread.id,
    projectId: thread.projectId,
    worktreePath: thread.worktreePath,
    pinned: thread.pinnedAt != null,
    tags: [...(thread.tags ?? [])],
    autoSettle: thread.autoSettleDisabledAt == null,
    settled: thread.settledAt !== null,
    snoozedUntil: iso(thread.snoozedUntil),
    archived: thread.archivedAt !== null,
    lastVisitedAt: iso(thread.lastVisitedAt),
    providerSessions: projection.providerSessions.filter((session) => session.status !== "stopped")
      .length,
  };
});

const IMPLIED_KEY_WIDTH = 10;
const IMPLIED_KEY_MAX_MS = 26 ** IMPLIED_KEY_WIDTH - 1;

/** The Active list's key for a thread nobody arranged, as client-runtime's `activeOrderKeyAt`. */
const impliedActiveOrderKey = (
  shell: Pick<OrchestrationV2ThreadShell, "createdAt" | "unsettledAt">,
) => {
  const anchor = Math.max(
    DateTime.toEpochMillis(shell.createdAt),
    shell.unsettledAt == null ? 0 : DateTime.toEpochMillis(shell.unsettledAt),
  );
  let value = IMPLIED_KEY_MAX_MS - Math.min(Math.max(anchor, 0), IMPLIED_KEY_MAX_MS);
  let digits = "";
  for (let index = 0; index < IMPLIED_KEY_WIDTH; index += 1) {
    digits = String.fromCharCode(97 + (value % 26)) + digits;
    value = Math.floor(value / 26);
  }
  return `${LEADING_ORDER_TIER}${digits}n`;
};

const isSettled = (shell: Pick<OrchestrationV2ThreadShell, "settledOverride" | "settledAt">) =>
  shell.settledOverride === "settled" ||
  (shell.settledOverride !== "active" && shell.settledAt !== null);

/**
 * The order key that puts `threadId` right below `after` and/or right above `before`, among the
 * Pinned list when it is pinned, else the Active list. Groups keep their own place and are not
 * accounted for here.
 */
const reorderKey = Effect.fn("fwai.mcp.reorderKey")(function* (
  input: FwaiOrganize,
  shell: OrchestrationV2ThreadShell,
) {
  if (input.placeBeforeThreadId === undefined && input.placeAfterThreadId === undefined) {
    return yield* invalid("reorder needs `placeBeforeThreadId` or `placeAfterThreadId`.");
  }
  const { threads } = yield* readCaller();
  const index = yield* threads.listActiveShellIndex().pipe(Effect.mapError(unavailable));
  const pinned = shell.pinnedAt != null;
  const nowMs = yield* Clock.currentTimeMillis;
  const keys = new Map<string, string>();
  for (const entry of index) {
    if (entry.id === shell.id || (entry.pinnedAt != null) !== pinned) continue;
    if (pinned) {
      if (entry.pinOrderKey != null) keys.set(entry.id, entry.pinOrderKey);
      continue;
    }
    if (entry.lineage.relationshipToParent === "subagent" || isSettled(entry)) continue;
    if (entry.snoozedUntil != null && DateTime.toEpochMillis(entry.snoozedUntil) > nowMs) continue;
    const neighbor = yield* threads.getThreadShell(entry.id).pipe(Effect.mapError(unavailable));
    if (neighbor === null || neighbor.archivedAt !== null) continue;
    keys.set(entry.id, neighbor.activeOrderKey ?? impliedActiveOrderKey(neighbor));
  }
  const list = pinned ? "Pinned" : "Active";
  const keyOf = (threadId: ThreadId | undefined) =>
    threadId === undefined ? undefined : (keys.get(threadId) ?? null);
  const before = keyOf(input.placeBeforeThreadId);
  const after = keyOf(input.placeAfterThreadId);
  if (before === null || after === null) {
    return yield* invalid(`The thread to place it next to is not in its list (${list}).`);
  }
  const sorted = [...keys.values()].toSorted();
  const lower = after ?? sorted.findLast((key) => before !== undefined && key < before) ?? null;
  const upper = before ?? sorted.find((key) => after !== undefined && key > after) ?? null;
  const key = pinOrderKeyBetween(lower, upper);
  if (key === null) {
    return yield* invalid("These threads are not next to each other in that order.");
  }
  return { pinned, key };
});

const organizeWrite = Effect.fn("fwai.mcp.organizeWrite")(function* (input: FwaiOrganize) {
  const { threads, projection } = yield* readThread(input.threadId, ["providerSessions"]);
  const threadId = projection.thread.id;
  const send = Effect.fn("fwai.mcp.organizeDispatch")(function* (
    command: (commandId: CommandId) => OrchestrationV2Command,
  ) {
    const result = yield* threads
      .dispatch(command(yield* newCommandId()))
      .pipe(Effect.mapError(dispatchFailure));
    return { sequence: result.sequence };
  });
  switch (input.action) {
    case "tag":
    case "untag": {
      const tag = yield* required(input.tag, "tag");
      return yield* send((commandId) => ({
        type: "thread.tag.set",
        commandId,
        threadId,
        tag,
        tagged: input.action === "tag",
      }));
    }
    case "enable_auto_settle":
    case "disable_auto_settle":
      return yield* send((commandId) => ({
        type: "thread.auto-settle.set",
        commandId,
        threadId,
        enabled: input.action === "enable_auto_settle",
      }));
    case "mark_read":
      return yield* send((commandId) => ({
        type: "thread.visit",
        commandId,
        threadId,
        visitedAt: DateTime.formatIso(DateTime.nowUnsafe()),
      }));
    case "reorder": {
      const shell = yield* threads.getThreadShell(threadId).pipe(Effect.mapError(unavailable));
      if (shell === null) return yield* unavailable();
      const { pinned, key } = yield* reorderKey(input, shell);
      return yield* send((commandId) => ({
        type: pinned ? "thread.pin.reorder" : "thread.active.reorder",
        commandId,
        threadId,
        orderKey: key,
      }));
    }
    case "move_workspace": {
      const target = yield* required(input.workspace, "workspace");
      const workspaces = yield* Effect.serviceOption(ThreadWorkspaceService.ThreadWorkspaceService);
      if (Option.isNone(workspaces)) return yield* unavailable();
      return yield* workspaces.value
        .moveWorkspace({ threadId, target })
        .pipe(Effect.mapError((error) => invalid(error.message)));
    }
    case "delete":
      return yield* send((commandId) => ({ type: "thread.delete", commandId, threadId }));
    case "stop_session": {
      let stoppedSessions = 0;
      for (const session of projection.providerSessions) {
        if (session.status === "stopped") continue;
        yield* send((commandId) => ({
          type: "provider-session.detach",
          commandId,
          threadId,
          providerSessionId: session.id,
          reason: "client-requested",
        }));
        stoppedSessions += 1;
      }
      return { stoppedSessions };
    }
    case "status":
      return yield* organizeStatus(input);
  }
});

const organizeActions = McpToolAccess.either(
  (input: FwaiOrganize) => input.action === "status",
  McpToolAccess.reads(organizeStatus),
  McpToolAccess.writesThreads(
    (input: FwaiOrganize) => [input.threadId, input.placeBeforeThreadId, input.placeAfterThreadId],
    organizeWrite,
  ),
);

/** `t3_thread_organize`: fwai's actions here, upstream's in `upstream`. */
const organize = <A, E, R>(
  upstream: Handle<
    WithAction<OrganizeParams, Exclude<OrganizeParams["action"], FwaiThreadOrganizeAction>>,
    A,
    E,
    R
  >,
) =>
  byActions<OrganizeParams, FwaiThreadOrganizeAction>(FWAI_THREAD_ORGANIZE_ACTIONS)(
    organizeActions,
    upstream,
  );

type ConfigureParams = Params<"t3_thread_configure">;

/** Whether the call changes something fwai's fields set. */
export const configuresMore = (input: ConfigureParams) =>
  FWAI_THREAD_CONFIGURE_FIELD_NAMES.some((name) => input[name] !== undefined);

/** What fwai adds to a thread's configuration read. */
export const configurationOf = Effect.fn("fwai.mcp.configurationOf")(function* (thread: {
  readonly id: ThreadId;
  readonly toolOverrides?: ThreadToolOverrides | undefined;
  readonly fwaiGatewayProjectId?: string | null | undefined;
  readonly limitRecovery?: OrchestrationV2ThreadShell["limitRecovery"];
}) {
  const { scope, threads } = yield* readCaller();
  return {
    ...(thread.toolOverrides === undefined ? {} : { toolOverrides: thread.toolOverrides }),
    gatewayProjectId: thread.fwaiGatewayProjectId ?? null,
    limitRecovery: thread.limitRecovery ?? null,
    ...(yield* windowSettingsOf(scope, threads, thread.id)),
  };
});

const switched = (
  current: Readonly<Record<string, boolean>> | undefined,
  changes: Readonly<Record<string, boolean | null>> | undefined,
) => {
  if (changes === undefined) return current;
  const next: Record<string, boolean> = { ...current };
  for (const [name, value] of Object.entries(changes)) {
    if (value === null) delete next[name];
    else next[name] = value;
  }
  return Object.keys(next).length === 0 ? undefined : next;
};

/**
 * fwai's configure fields, inside upstream's `writesThread` for the call: modes no broader than
 * the caller's, tool switches, the Gateway project, and usage-limit recovery. Everything is
 * checked first; `settings` then writes them, and `grant`, last, what the agent's window records.
 */
export const configure = Effect.fn("fwai.mcp.configureThread")(function* (input: ConfigureParams) {
  if (!configuresMore(input))
    return { settings: Effect.succeed({ sequence: 0 }), grant: Effect.void };
  const { threads, projection, limits, scope } = yield* readThread(input.threadId);
  const { thread } = projection;
  const grant = yield* checkTaskGrant(scope, threads, thread, input);
  if (input.runtimeMode !== undefined && isAgentWindowThreadId(thread.id)) {
    return yield* invalid(
      "fwai Bot's window always runs in full access, or the highest mode an administrator allows here; its `runtimeMode` cannot be changed.",
    );
  }
  const common = { threadId: thread.id };
  const commands: Array<OrchestrationV2Command> = [];
  if (input.runtimeMode !== undefined && input.runtimeMode !== thread.runtimeMode) {
    commands.push({
      ...common,
      type: "thread.runtime-mode.set",
      commandId: yield* newCommandId(),
      runtimeMode: yield* resolveRuntimeMode(limits.runtimeMode, input.runtimeMode),
    });
  }
  if (input.interactionMode !== undefined && input.interactionMode !== thread.interactionMode) {
    commands.push({
      ...common,
      type: "thread.interaction-mode.set",
      commandId: yield* newCommandId(),
      interactionMode: yield* resolveInteractionMode(limits.interactionMode, input.interactionMode),
    });
  }
  if (input.toolSwitches !== undefined) {
    const mcpServers = switched(thread.toolOverrides?.mcpServers, input.toolSwitches.mcpServers);
    const skills = switched(thread.toolOverrides?.skills, input.toolSwitches.skills);
    commands.push({
      ...common,
      type: "thread.tool-overrides.set",
      commandId: yield* newCommandId(),
      toolOverrides: {
        ...(mcpServers === undefined ? {} : { mcpServers }),
        ...(skills === undefined ? {} : { skills }),
      },
    });
  }
  if (input.gatewayProjectId !== undefined || input.limitRecovery !== undefined) {
    const limitRecovery =
      input.limitRecovery === undefined || input.limitRecovery === null
        ? input.limitRecovery
        : yield* limitRecoveryUpdate(thread.id, input.limitRecovery);
    commands.push({
      ...common,
      type: "thread.metadata.update",
      commandId: yield* newCommandId(),
      ...(input.gatewayProjectId === undefined
        ? {}
        : { fwaiGatewayProjectId: input.gatewayProjectId }),
      ...(limitRecovery === undefined ? {} : { limitRecovery }),
    });
  }
  const settings = Effect.gen(function* () {
    let sequence = 0;
    for (const command of commands) {
      ({ sequence } = yield* threads.dispatch(command).pipe(Effect.mapError(dispatchFailure)));
    }
    return { sequence };
  });
  return { settings, grant };
});

/** The run a usage limit stopped and its reset, as the recovery banner sends them. */
const limitRecoveryUpdate = Effect.fn("fwai.mcp.limitRecoveryUpdate")(function* (
  threadId: ThreadId,
  change: { readonly autoResume?: boolean | undefined; readonly snooze?: boolean | undefined },
) {
  if (change.autoResume === undefined && change.snooze === undefined) {
    return yield* invalid("`limitRecovery` needs `autoResume` or `snooze`.");
  }
  const { projection } = yield* readThread(threadId, ["runs", "turnItems"], {
    turnItemTypes: ["error"],
  });
  const run = usageLimitBlockedRun(projection.runs, projection.turnItems, null);
  const resetAt = latestRootProviderFailure(run, projection.turnItems)?.resetAt;
  if (run === null || resetAt == null) {
    return yield* invalid("This thread is not stopped by a usage limit with a known reset time.");
  }
  return {
    runId: run.id,
    resetAt,
    ...(change.autoResume === undefined ? {} : { autoResume: change.autoResume }),
    ...(change.snooze === undefined ? {} : { snooze: change.snooze }),
  };
});

type QueueParams = Params<"t3_queue">;
type FwaiQueue = WithAction<QueueParams, FwaiQueueAction | "edit">;

/** What a queued entry shows beyond its text; callers may hold rows read without these fields. */
export const queueEntryDetails = (
  run: Partial<Pick<OrchestrationV2Run, "modelSelection">>,
  message: Partial<Pick<OrchestrationV2ConversationMessage, "attachments">>,
) => ({
  ...(message.attachments === undefined || message.attachments.length === 0
    ? {}
    : { attachmentNames: message.attachments.map((attachment) => attachment.name) }),
  ...(run.modelSelection === undefined ? {} : { model: run.modelSelection.model }),
});

/** The agent's pick of provider options must stay within its own mode, as in configure. */
const checkModelPick = Effect.fn("fwai.mcp.checkModelPick")(function* (
  modelSelection: NonNullable<QueueParams["modelSelection"]>,
  held: OrchestrationV2Run["modelSelection"] | undefined,
) {
  const registry = yield* Effect.serviceOption(ProviderRegistry.ProviderRegistry);
  if (Option.isNone(registry)) return yield* unavailable();
  const providers = yield* registry.value.getProviders;
  const provider = providers.find((entry) => entry.instanceId === modelSelection.instanceId);
  if (provider === undefined) {
    return yield* invalid(`Provider ${modelSelection.instanceId} is not available here.`);
  }
  yield* refuseAgentModePick({
    callerRuntimeMode: (yield* readCaller()).limits.runtimeMode,
    picked: modelSelection.options,
    descriptors: providerOptionDescriptors(provider),
    held: held?.instanceId === modelSelection.instanceId ? held.options : undefined,
  });
});

const editQueued = Effect.fn("fwai.mcp.editQueued")(function* (input: FwaiQueue, runId: RunId) {
  const { projection } = yield* readThread(input.threadId, ["runs", "messages"]);
  const run = projection.runs.find((entry) => entry.id === runId && entry.status === "queued");
  const message = projection.messages.find((entry) => entry.id === run?.userMessageId);
  if (run === undefined || message === undefined) {
    return yield* invalid("The queued message was not found.");
  }
  if (input.modelSelection !== undefined) {
    yield* checkModelPick(input.modelSelection, run.modelSelection);
  }
  const attachments =
    input.attachments === undefined
      ? undefined
      : yield* resolveAttachmentReferences(
          input.attachments,
          projection.messages.flatMap((entry) => entry.attachments),
        );
  const result = yield* ThreadMessageIntake.dispatchCommand(
    {
      type: "queued-run.edit",
      commandId: yield* newCommandId(),
      threadId: projection.thread.id,
      runId,
      text: input.text ?? message.text,
      ...(attachments === undefined ? {} : { attachments }),
      ...(input.modelSelection === undefined ? {} : { modelSelection: input.modelSelection }),
    },
    { managesProviders: false },
  ).pipe(
    Effect.mapError((error) =>
      error._tag === "AttachmentClaimError"
        ? new OrchestratorMcpFailure({ code: "orchestration_error", message: error.message })
        : error._tag === "EnvironmentAuthorizationError"
          ? invalid("A queued message cannot be edited into a provider sign-out.")
          : dispatchFailure(error),
    ),
  );
  return { sequence: result.sequence };
});

const queueWrite = Effect.fn("fwai.mcp.queueWrite")(function* (input: FwaiQueue) {
  if (input.action === "resume") {
    return yield* dispatchOn(input.threadId, (common) => ({ ...common, type: "queue.resume" }));
  }
  if (input.action === "cancel_setup") {
    const { projection } = yield* readThread(input.threadId);
    const tracker = yield* Effect.serviceOption(WorktreeSetupTracker.WorktreeSetupTracker);
    if (Option.isNone(tracker)) return yield* unavailable();
    return { cancelled: yield* tracker.value.cancel(projection.thread.id) };
  }
  const runId = yield* required(input.queuedRunId, "queuedRunId");
  switch (input.action) {
    case "start_now":
      return yield* dispatchOn(input.threadId, (common) => ({
        ...common,
        type: "queued-run.start",
        runId,
      }));
    case "retry_prepare":
      return yield* dispatchOn(input.threadId, (common) => ({
        ...common,
        type: "prepared-run.retry",
        runId,
      }));
    case "edit":
      return yield* editQueued(input, runId);
  }
});

/** `t3_queue`: fwai's actions, and an edit that changes attachments or the model, go here. */
const queue = <A, E, R>(
  upstream: Handle<
    WithAction<QueueParams, Exclude<QueueParams["action"], FwaiQueueAction>>,
    A,
    E,
    R
  >,
) =>
  routed<
    QueueParams,
    FwaiQueue,
    WithAction<QueueParams, Exclude<QueueParams["action"], FwaiQueueAction>>
  >(
    (input) =>
      (FWAI_QUEUE_ACTIONS as ReadonlyArray<string>).includes(input.action) ||
      (input.action === "edit" &&
        (input.attachments !== undefined || input.modelSelection !== undefined)),
  )(
    McpToolAccess.writesThreads((input: FwaiQueue) => [input.threadId], queueWrite),
    upstream,
  );

type PendingParams = Params<"t3_pending_request">;
type FwaiPending = WithAction<PendingParams, FwaiPendingRequestAction>;

export const APPROVAL_KINDS: ReadonlySet<string> = new Set([
  "command",
  "file-read",
  "file-change",
  "mcp-elicitation",
  "permission",
]);

/** Pending approvals in the thread, for `list`. */
export const pendingApprovals = Effect.fn("fwai.mcp.pendingApprovals")(function* (
  threadId: ThreadId | undefined,
) {
  const { scope, projection } = yield* readThread(threadId, ["runtimeRequests", "turnItems"], {
    turnItemTypes: ["approval_request"],
  });
  // The window tells its user what waits, in a conversation that is kept; the card has it whole.
  const told = (yield* isCurrentAgentWindow(scope.thread?.threadId))
    ? withoutSecrets
    : (text: string) => text;
  const approvals: Array<FwaiPendingApproval> = [];
  for (const request of projection.runtimeRequests) {
    if (request.status !== "pending" || !APPROVAL_KINDS.has(request.kind)) continue;
    const item = projection.turnItems.find(
      (entry) => entry.type === "approval_request" && entry.requestId === request.id,
    );
    approvals.push({
      requestId: request.id,
      kind: request.kind as FwaiPendingApproval["kind"],
      ...(item?.type === "approval_request" && item.prompt !== undefined
        ? { prompt: told(item.prompt) }
        : {}),
      ...(item?.type === "approval_request" && item.reason !== undefined
        ? { reason: told(item.reason) }
        : {}),
    });
  }
  return { approvals };
});

export const pendingWrite = Effect.fn("fwai.mcp.pendingWrite")(function* (input: FwaiPending) {
  const requestId = yield* required(input.requestId, "requestId");
  const { threads, projection } = yield* readThread(input.threadId, ["runtimeRequests"]);
  const request = projection.runtimeRequests.find((entry) => entry.id === requestId);
  if (request === undefined || request.status !== "pending") {
    return yield* invalid("The pending request was not found.");
  }
  const common = { commandId: yield* newCommandId(), threadId: projection.thread.id, requestId };
  if (input.action === "dismiss") {
    if (request.kind !== "user_input")
      return yield* invalid("dismiss closes a question; deny an approval.");
    const result = yield* threads
      .dispatch({ ...common, type: "thread.user-input.dismiss" })
      .pipe(Effect.mapError(dispatchFailure));
    return { sequence: result.sequence };
  }
  if (!APPROVAL_KINDS.has(request.kind)) {
    return yield* invalid("approve and deny answer an approval; answer a question with respond.");
  }
  const feedback = input.action === "deny" ? input.feedback?.trim() || undefined : undefined;
  const capability = request.responseCapability;
  const withDecision = capability.type === "live" && capability.supportsFeedback === true;
  const caller = yield* currentCallerRun;
  if (input.action === "approve") {
    yield* recheckWindowApproval(threads, projection.thread.id, requestId);
  }
  const result = yield* threads
    .dispatch({
      ...common,
      type: "runtime-request.respond",
      decision:
        input.action === "deny" ? "decline" : input.forSession ? "acceptForSession" : "accept",
      ...(feedback !== undefined && withDecision ? { feedback } : {}),
      createdBy: "agent",
      creationSource: "mcp",
      ...caller,
    })
    .pipe(Effect.mapError(dispatchFailure));
  if (feedback === undefined || withDecision) return { sequence: result.sequence };
  const sent = yield* sendFeedback(
    projection.thread,
    feedback,
    projection.runtimeRequests.some(
      (entry) => entry.id !== requestId && entry.status === "pending",
    ),
  );
  return {
    sequence: result.sequence,
    ...(sent
      ? {}
      : {
          feedbackNotSent:
            "The request was denied, but the feedback did not reach the thread. Send it with t3_thread_send.",
        }),
  };
});

/**
 * Feedback for a provider that takes none with its answer: a message to the thread, as the
 * caller's. It joins the running turn, unless another request still holds that turn or the
 * provider refuses it; then it waits for the next one. The denial stands either way.
 */
const sendFeedback = Effect.fn("fwai.mcp.sendDenyFeedback")(
  function* (
    thread: Pick<OrchestrationV2ThreadShell, "id" | "projectId">,
    feedback: string,
    held: boolean,
  ) {
    const { scope, threads } = yield* readCaller();
    const caller = yield* currentCallerRun;
    const send = Effect.fnUntraced(function* (mode: "auto" | "queue") {
      const commandId = yield* newCommandId();
      return yield* threads.sendToThread({
        projectId: thread.projectId,
        threadId: thread.id,
        commandId,
        messageId: MessageId.make(`message:${commandId}`),
        text: feedback,
        attachments: [],
        mode,
        ...(scope.thread === undefined ? {} : { senderThreadId: scope.thread.threadId }),
        createdBy: "agent",
        creationSource: "mcp",
        ...caller,
      });
    });
    return yield* (
      held ? send("queue") : send("auto").pipe(Effect.catch(() => send("queue")))
    ).pipe(
      Effect.as(true),
      Effect.catchCause((cause) =>
        Effect.logWarning("feedback on a denied request was not sent", {
          threadId: thread.id,
          cause,
        }).pipe(Effect.as(false)),
      ),
    );
  },
  Effect.orElseSucceed(() => false),
);

/** `t3_pending_request`: approve, deny and dismiss go here. */
const pendingRequest = <A, E, R>(
  upstream: Handle<
    WithAction<PendingParams, Exclude<PendingParams["action"], FwaiPendingRequestAction>>,
    A,
    E,
    R
  >,
) =>
  byActions<PendingParams, FwaiPendingRequestAction>(FWAI_PENDING_REQUEST_ACTIONS)(
    McpToolAccess.writesThreads((input: FwaiPending) => [input.threadId], pendingWrite),
    upstream,
  );

const SNIPPET_CHARS = 160;

const snippetAround = (text: string, query: string) => {
  const at = text.toLowerCase().indexOf(query.toLowerCase());
  if (at < 0) return undefined;
  const start = Math.max(0, at - SNIPPET_CHARS / 2);
  const end = Math.min(text.length, at + query.length + SNIPPET_CHARS / 2);
  return `${start > 0 ? "…" : ""}${text.slice(start, end)}${end < text.length ? "…" : ""}`;
};

/** `t3_thread_search` with `threadId`: the thread's own find, as the thread's search bar runs it. */
export const searchInThread = Effect.fn("fwai.mcp.searchInThread")(function* (input: {
  readonly threadId?: ThreadId | undefined;
  readonly query: string;
}) {
  const threadId = yield* required(input.threadId, "threadId");
  const { query } = input;
  const { threads, projection, scope } = yield* readThread(threadId);
  const found = yield* threads
    .searchThread({ threadId: projection.thread.id, query })
    .pipe(Effect.mapError(unavailable));
  const entries =
    found.navigation ??
    (found.match === null
      ? []
      : [{ entryId: found.match.entryId, runId: found.match.runId, count: 1 }]);
  const messages = yield* threads
    .getMessagesById(
      projection.thread.id,
      entries.map((entry) => MessageId.make(entry.entryId)),
    )
    .pipe(Effect.orElseSucceed(() => new Map<MessageId, OrchestrationV2ConversationMessage>()));
  return {
    currentThreadId: scope.thread?.threadId ?? null,
    matches: [],
    inThread: {
      threadId: projection.thread.id,
      totalMatches: found.totalMatches,
      matches: entries.map((entry) => {
        const text = messages.get(MessageId.make(entry.entryId))?.text;
        const snippet = text === undefined ? undefined : snippetAround(text, query);
        return {
          entryId: entry.entryId,
          runId: entry.runId,
          count: entry.count,
          ...(snippet === undefined ? {} : { snippet }),
        };
      }),
    },
  };
});

const FINISHED_RUN = new Set(["completed", "interrupted", "cancelled"]);

/** `t3_thread_read` with view `diff`: one run's file changes, or the whole thread's. */
export const readDiff = Effect.fn("fwai.mcp.readDiff")(function* (input: {
  readonly threadId: ThreadId;
  readonly runId?: RunId | undefined;
}) {
  const { threads, projection } = yield* readThread(input.threadId);
  const threadId = projection.thread.id;
  const query = yield* Effect.serviceOption(CheckpointDiffQuery.CheckpointDiffQuery);
  if (Option.isNone(query)) return yield* unavailable();
  const context = yield* threads.getCheckpointContext(threadId).pipe(Effect.mapError(unavailable));
  const finished = new Set(
    context.runs.filter((run) => FINISHED_RUN.has(run.status)).map((run) => run.id),
  );
  const turns = context.checkpoints
    .filter(
      (checkpoint) =>
        (checkpoint.status === "ready" || checkpoint.status === "missing") &&
        checkpoint.appRunOrdinal !== null &&
        checkpoint.runId !== null &&
        finished.has(checkpoint.runId),
    )
    .map((checkpoint) => ({ runId: checkpoint.runId, turn: checkpoint.appRunOrdinal ?? 0 }));
  const failed = (error: { readonly message: string }) =>
    new OrchestratorMcpFailure({ code: "orchestration_error", message: error.message });
  if (input.runId === undefined) {
    const toTurnCount = turns.reduce((max, entry) => Math.max(max, entry.turn), 0);
    const diff = yield* query.value
      .getFullThreadDiff({ threadId, toTurnCount })
      .pipe(Effect.mapError(failed));
    return { ...diff, view: "diff" as const, runId: null };
  }
  const turn = turns.find((entry) => entry.runId === input.runId)?.turn;
  if (turn === undefined) {
    return yield* invalid(
      "That run has no checkpoint: it has not finished, or the thread records no file changes.",
    );
  }
  const fromTurnCount = turns.reduce(
    (max, entry) => (entry.turn < turn ? Math.max(max, entry.turn) : max),
    0,
  );
  const diff = yield* query.value
    .getTurnDiff({ threadId, fromTurnCount, toTurnCount: turn })
    .pipe(Effect.mapError(failed));
  return { ...diff, view: "diff" as const, runId: input.runId };
});

type HandlerOf<Name extends keyof ThreadTools> = Toolkit.HandlersFrom<ThreadTools>[Name];
type NarrowedHandler<Name extends keyof ThreadTools, P> =
  HandlerOf<Name> extends (params: never, context: never) => infer Out ? (params: P) => Out : never;

/** Upstream's thread handlers, each extended tool typed with only upstream's own actions. */
export type UpstreamHandlers = Omit<
  McpToolAccess.Handlers<ThreadTools>,
  "t3_thread_organize" | "t3_queue" | "t3_pending_request"
> & {
  readonly t3_thread_organize: McpToolAccess.Declaration<
    NarrowedHandler<
      "t3_thread_organize",
      WithAction<OrganizeParams, Exclude<OrganizeParams["action"], FwaiThreadOrganizeAction>>
    >
  >;
  readonly t3_queue: McpToolAccess.Declaration<
    NarrowedHandler<
      "t3_queue",
      WithAction<QueueParams, Exclude<QueueParams["action"], FwaiQueueAction>>
    >
  >;
  readonly t3_pending_request: McpToolAccess.Declaration<
    NarrowedHandler<
      "t3_pending_request",
      WithAction<PendingParams, Exclude<PendingParams["action"], FwaiPendingRequestAction>>
    >
  >;
};

/** The thread toolkit's handlers: upstream's, with fwai's actions routed in. */
export const layer = (handlers: UpstreamHandlers) =>
  McpToolAccess.toLayer(ThreadToolkit, {
    ...handlers,
    t3_thread_organize: organize(handlers.t3_thread_organize),
    t3_queue: queue(handlers.t3_queue),
    t3_pending_request: pendingRequest(handlers.t3_pending_request),
  });

export const _forTests = { impliedActiveOrderKey };
