import {
  activeThreadShares,
  type AuthAccountPrincipal,
  type FwaiLocalDeviceId,
  linkTaskHeader,
  type ThreadShare,
  type OrchestrationV2AppThread,
  type RuntimeMode,
  type OrchestrationV2Command,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2Run,
  type OrchestrationV2ServerCommand,
  type OrchestrationV2ThreadLaunchInput,
  type ThreadId,
} from "@t3tools/contracts";

import { exceededDispatchModeLimit } from "../DispatchModeLimit.ts";
import { isCollaboratorPrincipal } from "../../threadShare/ThreadAccessPolicy.ts";
import { narrowerRuntimeMode } from "./fwaiRuntimePolicy.ts";
import { isActiveRun } from "../CommandPolicy.ts";

type MessageDispatchCommand = Extract<
  OrchestrationV2Command,
  { readonly type: "message.dispatch" }
>;
type MetadataUpdateCommand = Extract<
  OrchestrationV2ServerCommand,
  { readonly type: "thread.metadata.update" }
>;

/** The account and runtime mode ceiling a run acts under, and its group chat delivery. */
export interface RunAccount {
  readonly actingAccountId?: OrchestrationV2Run["actingAccountId"];
  readonly runtimeModeCeiling?: OrchestrationV2Run["runtimeModeCeiling"];
  readonly originBotDeliveryId?: OrchestrationV2Run["originBotDeliveryId"];
  /**
   * Only what `resolveActingAccountId` read for the same thread. A run's own `botDeliveryId` is
   * never copied: a delegated child built from its parent run must not answer the group.
   */
  readonly sameThreadBotDeliveryId?: OrchestrationV2Run["botDeliveryId"];
  /** The computer the run's `run_on_local` commands go to. */
  readonly localTarget?: OrchestrationV2Run["localTarget"];
  /** The owner session whose message started the run; its tools borrow that client. */
  readonly originClientSessionId?: OrchestrationV2Run["originClientSessionId"];
}

/** The collaborator who wrote a message, copied wherever upstream copies `senderThreadId`. */
export const messageFields = (source: {
  readonly authorAccountId?: OrchestrationV2ConversationMessage["authorAccountId"];
}) => (source.authorAccountId === undefined ? {} : { authorAccountId: source.authorAccountId });

export const runFields = (account: RunAccount) => ({
  ...(account.runtimeModeCeiling === undefined
    ? {}
    : { runtimeModeCeiling: account.runtimeModeCeiling }),
  ...(account.actingAccountId === undefined ? {} : { actingAccountId: account.actingAccountId }),
  ...(account.originBotDeliveryId === undefined
    ? {}
    : { originBotDeliveryId: account.originBotDeliveryId }),
  ...(account.sameThreadBotDeliveryId === undefined
    ? {}
    : { botDeliveryId: account.sameThreadBotDeliveryId }),
  ...(account.localTarget === undefined ? {} : { localTarget: account.localTarget }),
  ...(account.originClientSessionId === undefined
    ? {}
    : { originClientSessionId: account.originClientSessionId }),
});

/**
 * A delegated child's first run: its parent run's account, ceiling and group chat delivery, held
 * also to what the delegating MCP request carried (the stricter ceiling). Never the parent's
 * `botDeliveryId`: a child does not answer the group.
 */
export const delegatedRunFields = (
  parentRun: RunAccount,
  command: Pick<
    Extract<OrchestrationV2Command, { readonly type: "delegated_task.request" }>,
    "actingAccountId" | "runtimeModeCeiling" | "originBotDeliveryId"
  >,
) => {
  const ceilings = [parentRun.runtimeModeCeiling, command.runtimeModeCeiling].filter(
    (mode): mode is RuntimeMode => mode !== undefined,
  );
  return runFields({
    actingAccountId: parentRun.actingAccountId ?? command.actingAccountId,
    runtimeModeCeiling:
      ceilings.length === 0 ? undefined : ceilings.reduce((a, b) => narrowerRuntimeMode(a, b)),
    originBotDeliveryId: parentRun.originBotDeliveryId ?? command.originBotDeliveryId,
    localTarget: parentRun.localTarget,
    // The owner's own turn lends its client to the children it delegates; no one else's does.
    originClientSessionId:
      parentRun.actingAccountId === undefined &&
      command.actingAccountId === undefined &&
      parentRun.originBotDeliveryId === undefined &&
      command.originBotDeliveryId === undefined
        ? parentRun.originClientSessionId
        : undefined,
  });
};

/** A worktree handoff's queued continuation acts for the account that asked for it. */
export const continuationFields = (command: MetadataUpdateCommand) => ({
  ...(command.continuationActingAccountId === undefined
    ? {}
    : { actingAccountId: command.continuationActingAccountId }),
  ...(command.continuationOriginBotDeliveryId === undefined
    ? {}
    : { originBotDeliveryId: command.continuationOriginBotDeliveryId }),
  ...(command.continuationBotDeliveryId === undefined
    ? {}
    : { botDeliveryId: command.continuationBotDeliveryId }),
  ...(command.continuationRuntimeModeCeiling === undefined
    ? {}
    : { runtimeModeCeiling: command.continuationRuntimeModeCeiling }),
  ...(command.continuationLocalTarget === undefined
    ? {}
    : { localTarget: command.continuationLocalTarget }),
  ...(command.continuationOriginClientSessionId === undefined
    ? {}
    : { originClientSessionId: command.continuationOriginClientSessionId }),
});

/** What a worktree handoff's continuation keeps of the run that asked for it. */
export const handoffContinuationFields = (
  run:
    | Pick<
        OrchestrationV2Run,
        | "actingAccountId"
        | "originBotDeliveryId"
        | "botDeliveryId"
        | "runtimeModeCeiling"
        | "localTarget"
        | "originClientSessionId"
      >
    | undefined,
) => ({
  ...(run?.runtimeModeCeiling === undefined
    ? {}
    : { continuationRuntimeModeCeiling: run.runtimeModeCeiling }),
  ...(run?.actingAccountId === undefined
    ? {}
    : { continuationActingAccountId: run.actingAccountId }),
  ...(run?.originBotDeliveryId === undefined
    ? {}
    : { continuationOriginBotDeliveryId: run.originBotDeliveryId }),
  ...(run?.botDeliveryId === undefined ? {} : { continuationBotDeliveryId: run.botDeliveryId }),
  ...(run?.localTarget === undefined ? {} : { continuationLocalTarget: run.localTarget }),
  ...(run?.originClientSessionId === undefined
    ? {}
    : { continuationOriginClientSessionId: run.originClientSessionId }),
});

/**
 * A provider's own wake-up (its background work finished) answers the client of the owner turn
 * that started that work: the latest started run on the same provider thread. A scheduled,
 * webhook, group or colleague run lends none.
 */
export const wakeOriginClientFields = (
  runs: ReadonlyArray<OrchestrationV2Run>,
  providerThreadId: OrchestrationV2Run["providerThreadId"],
) => {
  const source = runs
    .filter((run) => run.providerThreadId === providerThreadId && run.startedAt !== null)
    .reduce<OrchestrationV2Run | undefined>(
      (latest, run) => (latest === undefined || run.ordinal > latest.ordinal ? run : latest),
      undefined,
    );
  return source?.originClientSessionId === undefined ||
    source.actingAccountId !== undefined ||
    source.originBotDeliveryId !== undefined
    ? {}
    : { originClientSessionId: source.originClientSessionId };
};

export const metadataFields = (command: MetadataUpdateCommand) => ({
  ...(command.fwaiGatewayProjectId === undefined
    ? {}
    : { fwaiGatewayProjectId: command.fwaiGatewayProjectId }),
  ...(command.fwaiGroupBot === undefined ? {} : { fwaiGroupBot: command.fwaiGroupBot }),
  ...(command.fwaiLocalTarget === undefined ? {} : { fwaiLocalTarget: command.fwaiLocalTarget }),
});

/** Codex sends the quota project as a header fixed at launch, so a change restarts its session. */
export const quotaProjectChanged = (
  command: OrchestrationV2ServerCommand,
  thread: Pick<OrchestrationV2AppThread, "fwaiGatewayProjectId">,
) =>
  command.type === "thread.metadata.update" &&
  command.fwaiGatewayProjectId !== undefined &&
  command.fwaiGatewayProjectId !== (thread.fwaiGatewayProjectId ?? null);

/** The stop note of a metadata update that changed only the quota project. */
export const metadataUpdateNote = (command: MetadataUpdateCommand) =>
  command.worktreePath === undefined ? "Quota project changed." : undefined;

export const commandThreadId = (
  command: Extract<
    OrchestrationV2ServerCommand,
    {
      readonly type: "link_task.assign" | "link_task.mark-stopped" | "delegated_task.worktree-kept";
    }
  >,
): ThreadId =>
  command.type === "delegated_task.worktree-kept"
    ? command.threadId
    : command.type === "link_task.mark-stopped"
      ? command.requesterThreadId
      : command.remote === "requester"
        ? command.assignee.threadId
        : command.requester.threadId;

/** A run the thread queues for itself also continues the link task of the run that sent it. */
export const continuedRunFields = (
  command: MessageDispatchCommand,
  runs: ReadonlyArray<OrchestrationV2Run>,
) => {
  const linkTask = runs.find((run) =>
    command.restartContinuationOfRunId === undefined
      ? command.senderThreadId === command.threadId && isActiveRun(run)
      : run.id === command.restartContinuationOfRunId,
  )?.linkTask;
  return linkTask === undefined ? {} : { linkTask };
};

/**
 * A collaborator's message never joins a run that may act without the owner's approval (#20),
 * nor one acting for another account: it queues instead.
 */
export const collaboratorDispatchMode = <
  Mode extends { readonly type: string; readonly targetRunId?: OrchestrationV2Run["id"] },
>(
  dispatchMode: Mode,
  runs: ReadonlyArray<OrchestrationV2Run>,
  account: RunAccount,
): Mode | { readonly type: "queue_after_active" } => {
  const { actingAccountId, runtimeModeCeiling: runCeiling } = account;
  if (
    (runCeiling === undefined && actingAccountId === undefined) ||
    (dispatchMode.type !== "steer_active" && dispatchMode.type !== "restart_active")
  ) {
    return dispatchMode;
  }
  const target = runs.find((candidate) => candidate.id === dispatchMode.targetRunId);
  if (
    (actingAccountId !== undefined && target?.actingAccountId !== actingAccountId) ||
    (runCeiling !== undefined &&
      (dispatchMode.type === "restart_active" ||
        target?.runtimeModeCeiling === undefined ||
        exceededDispatchModeLimit(
          { runtimeMode: runCeiling, interactionMode: "default" },
          { runtimeMode: target.runtimeModeCeiling, interactionMode: "default" },
        ) !== undefined))
  ) {
    return { type: "queue_after_active" };
  }
  return dispatchMode;
};

/** Why a queued message may not steer the target run, if it may not. */
export const steerRefusal = (
  queuedRun: OrchestrationV2Run,
  targetRunId: OrchestrationV2Run["id"],
  runs: ReadonlyArray<OrchestrationV2Run>,
) =>
  queuedRun.actingAccountId !== undefined &&
  runs.find((run) => run.id === targetRunId)?.actingAccountId !== queuedRun.actingAccountId
    ? "A message can steer only a run acting for the same account."
    : undefined;

/** A link task its requester stopped reports that instead of the assignee's last output. */
export const linkStoppedResult = (task: {
  readonly link?: { readonly stoppedBy?: string | undefined } | undefined;
}) =>
  task.link?.stoppedBy === undefined
    ? undefined
    : { text: `Stopped by ${task.link.stoppedBy}.`, turnItemId: null };

/** A linked thread's task names its sender (#21). */
export const withLinkTaskHeader = (run: Pick<OrchestrationV2Run, "linkTask">, text: string) =>
  run.linkTask === undefined ? text : `${linkTaskHeader(run.linkTask.sender)}\n\n${text}`;

/**
 * A thread a scheduled task's run opens keeps the task's id, so lists keep it in Automations; one
 * whose first message named a computer remembers it, as a later message's pick is remembered.
 */
export const createdThreadFields = (
  command: Pick<
    Extract<OrchestrationV2Command, { readonly type: "thread.create" }>,
    "initialMessage"
  >,
) => ({
  ...(command.initialMessage?.scheduledTaskId === undefined
    ? {}
    : { fwaiScheduledTaskId: command.initialMessage.scheduledTaskId }),
  ...(command.initialMessage?.localTarget === undefined
    ? {}
    : { fwaiLocalTarget: command.initialMessage.localTarget }),
});

/** A client's launch: the computer its first message names, for that run and the thread. */
export const launchLocalTargetFields = (
  input: Pick<OrchestrationV2ThreadLaunchInput, "initialMessage">,
) =>
  input.initialMessage?.localTarget === undefined
    ? {}
    : { localTarget: input.initialMessage.localTarget };

/**
 * A client's launch: its first message's computer, and the owner session it came from for client
 * actions (never a collaborator's).
 */
export const launchFields = (
  input: Pick<OrchestrationV2ThreadLaunchInput, "initialMessage">,
  session: { readonly sessionId: string; readonly principal?: AuthAccountPrincipal | undefined },
) => ({
  ...launchLocalTargetFields(input),
  ...(input.initialMessage === undefined || isCollaboratorPrincipal(session.principal)
    ? {}
    : { originClientSessionId: session.sessionId }),
});

/** A launch into an existing empty thread remembers its first message's computer there too. */
export const rememberedLocalTargetFields = (input: {
  readonly localTarget?: FwaiLocalDeviceId | undefined;
}) => (input.localTarget === undefined ? {} : { fwaiLocalTarget: input.localTarget });

/** What fwai adds to a thread shell: share counts, the task that opened it, its group AI. */
export const threadShellFields = (
  thread: Pick<OrchestrationV2AppThread, "shares" | "fwaiScheduledTaskId" | "fwaiGroupBot">,
) => ({
  ...shareCountFields(thread.shares),
  ...(thread.fwaiScheduledTaskId === undefined
    ? {}
    : { fwaiScheduledTaskId: thread.fwaiScheduledTaskId }),
  ...(thread.fwaiGroupBot === undefined ? {} : { fwaiGroupBot: thread.fwaiGroupBot }),
});

/** A thread shell's share counts (#20). */
export const shareCountFields = (shares: ReadonlyArray<ThreadShare> | undefined) => ({
  shareCount: shares?.length ?? 0,
  proposedShareCount: shares?.filter((share) => share.status === "proposed").length ?? 0,
});

export const activeShareFields = (shares: ReadonlyArray<ThreadShare> | undefined) => ({
  activeShareCount: activeThreadShares(shares).length,
});

/** The account a run acts for, without its ceiling. */
export const actingAccountFields = (run: Pick<OrchestrationV2Run, "actingAccountId">) =>
  run.actingAccountId === undefined ? {} : { actingAccountId: run.actingAccountId };

/** An administrator's mode limit, no broader than the run's ceiling, for what runs on its behalf. */
export const maxModeUnderRun = (
  maxRuntimeMode: RuntimeMode | undefined,
  run: Pick<OrchestrationV2Run, "runtimeModeCeiling"> | undefined,
): RuntimeMode | undefined =>
  run?.runtimeModeCeiling === undefined
    ? maxRuntimeMode
    : narrowerRuntimeMode(maxRuntimeMode ?? "full-access", run.runtimeModeCeiling);
