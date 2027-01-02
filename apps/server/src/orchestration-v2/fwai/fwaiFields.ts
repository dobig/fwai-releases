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
  type OrchestrationV2ThreadShell,
  type ThreadId,
} from "@t3tools/contracts";

import * as Effect from "effect/Effect";

import { markerFields, threadMarker } from "../../personalAgent/agentWorkMarker.ts";
import { exceededDispatchModeLimit } from "../DispatchModeLimit.ts";
import { isCollaboratorPrincipal } from "../../threadShare/ThreadAccessPolicy.ts";
import { narrowerRuntimeMode } from "./fwaiRuntimePolicy.ts";
import { isActiveRun } from "../CommandPolicy.ts";
import type { ProjectionStoreV2 } from "../ProjectionStore.ts";
import { wakeDeliveryFields } from "./fwaiWakeIdentity.ts";
import { watchWakeClientFields, withWatchClient } from "./watchOriginClient.ts";
import { sourceClientFields } from "./wakeSourceClient.ts";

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
  /** That client is borrowed: a delegated task's or a wake-up's, not its own message's. */
  readonly inheritedOriginClient?: OrchestrationV2Run["inheritedOriginClient"];
  /** A scheduled task or webhook started it, or the run it comes of. */
  readonly unattended?: OrchestrationV2Run["unattended"];
}

const unattendedFields = (unattended: boolean | undefined) =>
  unattended === true ? { unattended: true } : {};

/** Only a run that borrows a client carries the mark. */
const inheritedClientFields = (account: {
  readonly originClientSessionId?: string | undefined;
  readonly inheritedOriginClient?: boolean | undefined;
}) =>
  account.originClientSessionId !== undefined && account.inheritedOriginClient === true
    ? { inheritedOriginClient: true }
    : {};

type Identity = Pick<
  OrchestrationV2Run,
  "actingAccountId" | "runtimeModeCeiling" | "originBotDeliveryId" | "unattended"
>;
type WatchClient = { readonly originClientSessionId?: string | undefined };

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
  ...inheritedClientFields(account),
  ...unattendedFields(account.unattended),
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
    "actingAccountId" | "runtimeModeCeiling" | "originBotDeliveryId" | "unattended"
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
    unattended: parentRun.unattended === true || command.unattended === true,
    // The owner's own turn lends its client to the children it delegates; no one else's does.
    inheritedOriginClient: true,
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
  ...(command.continuationOriginClientSessionId !== undefined &&
  command.continuationInheritedOriginClient === true
    ? { inheritedOriginClient: true }
    : {}),
  ...unattendedFields(command.continuationUnattended),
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
        | "inheritedOriginClient"
        | "unattended"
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
  ...(run?.originClientSessionId !== undefined && run.inheritedOriginClient === true
    ? { continuationInheritedOriginClient: true }
    : {}),
  ...(run?.unattended === true ? { continuationUnattended: true } : {}),
});

/**
 * Who a provider's own wake-up acts as: the group request whose background work runs in the
 * thread (a task's completion names its parent run instead), else the owner client below.
 */
export const wakeFields = (
  request: {
    readonly threadId: ThreadId;
    readonly providerThreadId: OrchestrationV2Run["providerThreadId"];
    readonly delegatedCompletion?: unknown;
  },
  runs: ReadonlyArray<OrchestrationV2Run>,
) =>
  (request.delegatedCompletion === undefined
    ? wakeDeliveryFields(request.threadId, runs)
    : undefined) ?? wakeOriginClientFields(runs, request.providerThreadId);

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
  return {
    // A scheduled run's own wake-up is still unattended.
    ...unattendedFields(source?.unattended),
    ...sourceClientFields(source),
  };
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
      readonly type:
        | "link_task.assign"
        | "link_task.mark-stopped"
        | "delegated_task.worktree-kept"
        | "scheduled_task.empty-run"
        | "agent_window.reply-completed";
    }
  >,
): ThreadId =>
  command.type === "delegated_task.worktree-kept" ||
  command.type === "scheduled_task.empty-run" ||
  command.type === "agent_window.reply-completed"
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
 * nor one acting for another account, and an unattended message never joins an attended run
 * (it would shed the stamp): it queues instead.
 */
export const collaboratorDispatchMode = <
  Mode extends { readonly type: string; readonly targetRunId?: OrchestrationV2Run["id"] },
>(
  dispatchMode: Mode,
  runs: ReadonlyArray<OrchestrationV2Run>,
  account: RunAccount,
): Mode | { readonly type: "queue_after_active" } => {
  const { actingAccountId, runtimeModeCeiling: runCeiling, originBotDeliveryId } = account;
  if (
    (runCeiling === undefined &&
      actingAccountId === undefined &&
      originBotDeliveryId === undefined &&
      account.unattended !== true) ||
    (dispatchMode.type !== "steer_active" && dispatchMode.type !== "restart_active")
  ) {
    return dispatchMode;
  }
  const target = runs.find((candidate) => candidate.id === dispatchMode.targetRunId);
  if (
    (account.unattended === true && target?.unattended !== true) ||
    (actingAccountId !== undefined && target?.actingAccountId !== actingAccountId) ||
    // A group chat request's message joins only that request's own run.
    (originBotDeliveryId !== undefined && target?.originBotDeliveryId !== originBotDeliveryId) ||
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
) => {
  const target = runs.find((run) => run.id === targetRunId);
  if (
    queuedRun.actingAccountId !== undefined &&
    target?.actingAccountId !== queuedRun.actingAccountId
  )
    return "A message can steer only a run acting for the same account.";
  if (target?.originBotDeliveryId !== queuedRun.originBotDeliveryId)
    return "A message can steer only a run of the same group chat request.";
  if (queuedRun.unattended === true && target?.unattended !== true)
    return "An unattended run cannot steer an attended run.";
  return undefined;
};

/**
 * Who a run acts as: its account, ceiling and group chat request, and whether nobody is there.
 * Never `botDeliveryId`.
 */
export const runIdentityFields = (run: Identity | undefined) => ({
  ...(run?.actingAccountId === undefined ? {} : { actingAccountId: run.actingAccountId }),
  ...(run?.runtimeModeCeiling === undefined ? {} : { runtimeModeCeiling: run.runtimeModeCeiling }),
  ...(run?.originBotDeliveryId === undefined
    ? {}
    : { originBotDeliveryId: run.originBotDeliveryId }),
  ...unattendedFields(run?.unattended),
});

/**
 * Who a server's wake that comes of `source` acts as (its account, ceiling, group chat request and
 * whether nobody is there) and the owner client it borrows. Without a source: as before, no client.
 */
export const wakeSourceFields = (source: OrchestrationV2Run | undefined) => ({
  ...runIdentityFields(source),
  ...sourceClientFields(source),
});

/**
 * A steer's follow-up run continues the steered run in the same thread: it keeps its account,
 * ceiling, group chat request and the delivery it answers.
 */
export const steerFollowUpRunFields = (
  run: Identity & Pick<OrchestrationV2Run, "botDeliveryId">,
) => ({
  ...runIdentityFields(run),
  ...(run.botDeliveryId === undefined ? {} : { botDeliveryId: run.botDeliveryId }),
});

/**
 * Identities held together: the first account and group chat request named, the narrowest ceiling.
 * What runs for several of them never runs broader than any.
 */
export const narrowedIdentity = (identities: ReadonlyArray<Identity | undefined>) => {
  const ceilings = identities.flatMap((identity) =>
    identity?.runtimeModeCeiling === undefined ? [] : [identity.runtimeModeCeiling],
  );
  return runIdentityFields({
    actingAccountId: identities.find((identity) => identity?.actingAccountId !== undefined)
      ?.actingAccountId,
    originBotDeliveryId: identities.find((identity) => identity?.originBotDeliveryId !== undefined)
      ?.originBotDeliveryId,
    runtimeModeCeiling:
      ceilings.length === 0 ? undefined : ceilings.reduce((a, b) => narrowerRuntimeMode(a, b)),
    unattended: identities.some((identity) => identity?.unattended === true),
  });
};

const sameIdentity = (left: Identity, right: Identity) =>
  left.actingAccountId === right.actingAccountId &&
  left.runtimeModeCeiling === right.runtimeModeCeiling &&
  left.originBotDeliveryId === right.originBotDeliveryId &&
  (left.unattended === true) === (right.unattended === true);

/**
 * Who a pull request watch's wakes act as: a start from a run that acts for an account or a group
 * chat request names it (the server stamps it, clients cannot); anything else keeps the watch's.
 * A sync replaces what the watch read, never who it is for.
 */
export const watchOf = <W extends Identity & WatchClient>(
  watch: W | undefined,
  command: { readonly type: string } & Identity & WatchClient,
  existing: (Identity & WatchClient) | undefined,
): W | undefined => {
  if (watch === undefined) return undefined;
  const named = Object.keys(runIdentityFields(command)).length > 0;
  const source = command.type === "thread.pull-request.watch" && named ? command : existing;
  if (source === undefined || sameIdentity(watch, source)) {
    return withWatchClient(watch, command, existing);
  }
  const {
    actingAccountId: _account,
    runtimeModeCeiling: _ceiling,
    originBotDeliveryId: _delivery,
    unattended: _unattended,
    ...rest
  } = watch;
  return withWatchClient({ ...rest, ...runIdentityFields(source) } as W, command, existing);
};

/** Who a wake of these pull request watches acts as, and the owner client it borrows. */
export const watchWakeFields = (
  watches: ReadonlyArray<(Identity & WatchClient & { readonly startedAt: string }) | undefined>,
) => ({ ...narrowedIdentity(watches), ...watchWakeClientFields(watches) });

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
    "initialMessage" | "originAgentRequestId"
  >,
) => ({
  ...markerFields(command.originAgentRequestId),
  ...(command.initialMessage?.scheduledTaskId === undefined
    ? {}
    : { fwaiScheduledTaskId: command.initialMessage.scheduledTaskId }),
  ...(command.initialMessage?.localTarget === undefined
    ? {}
    : { fwaiLocalTarget: command.initialMessage.localTarget }),
  // A group chat request's work created it: the request may clean it up.
  ...(command.initialMessage?.originBotDeliveryId === undefined
    ? {}
    : { originBotDeliveryId: command.initialMessage.originBotDeliveryId }),
});

/**
 * A fork belongs to the group chat request whose work forked it, never to its source's; one of a
 * colleague's work thread stays that request's, whoever forks it.
 */
export const forkedThread = (
  thread: OrchestrationV2AppThread,
  command: Pick<
    Extract<OrchestrationV2Command, { readonly type: "thread.fork" }>,
    "originBotDeliveryId" | "sourceThreadId"
  >,
): OrchestrationV2AppThread => {
  const { originBotDeliveryId: _source, ...copied } = thread;
  const rest = {
    ...copied,
    ...markerFields(
      threadMarker({
        id: command.sourceThreadId,
        originAgentRequestId: thread.originAgentRequestId,
      }),
    ),
  };
  return command.originBotDeliveryId === undefined
    ? rest
    : { ...rest, originBotDeliveryId: command.originBotDeliveryId };
};

/**
 * A delegated child belongs to the request its first run comes of, never by inheritance from its
 * parent thread: set to that request, or cleared.
 */
export const delegatedThreadFields = (
  childRun: Pick<OrchestrationV2Run, "originBotDeliveryId">,
  parentThread: Pick<OrchestrationV2AppThread, "id" | "originAgentRequestId">,
) => ({
  originBotDeliveryId: childRun.originBotDeliveryId,
  // A colleague's request goes on into every task its work starts.
  ...markerFields(threadMarker(parentThread)),
});

/**
 * A provider's own subagent thread, as it is first stored: a colleague's request goes on into it,
 * also from a work thread older than the stored marker, which has the key in its id only.
 */
export const startedByParent = Effect.fn("fwai.startedByParent")(function* (
  projections: Pick<ProjectionStoreV2["Service"], "findThread">,
  thread: OrchestrationV2AppThread,
) {
  const { parentThreadId } = thread.lineage;
  if (parentThreadId === null) return thread;
  const parent = yield* projections.findThread(parentThreadId);
  return parent === null ? thread : { ...thread, ...markerFields(threadMarker(parent)) };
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
  thread: Pick<
    OrchestrationV2AppThread,
    "id" | "originAgentRequestId" | "shares" | "fwaiScheduledTaskId" | "fwaiGroupBot"
  >,
  pending: OrchestrationV2ThreadShell["pendingRuntimeRequest"],
) => ({
  ...(pending !== null && threadMarker(thread) !== undefined
    ? { pendingRuntimeRequest: { ...pending, agentWorkRequest: true } }
    : {}),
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

/** The fwai fields a `secret_request.record` command carries onto its card. */
export const secretRequestFields = (
  command: Pick<
    Extract<OrchestrationV2ServerCommand, { readonly type: "secret_request.record" }>,
    "vault" | "site" | "expired"
  >,
) => ({
  ...(command.expired === undefined ? {} : { expired: command.expired }),
  ...(command.vault === undefined ? {} : { vault: command.vault }),
  ...(command.site === undefined ? {} : { site: command.site }),
});
