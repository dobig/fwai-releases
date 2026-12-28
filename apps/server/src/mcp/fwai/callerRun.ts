// fwai: what an MCP request knows about the run that made it. Read once per request in
// McpHttpServer's auth, before any tool is listed or called, so a collaborator run's runtime mode
// ceiling and the group chat allowlist hold for every tool, upstream's included.
import {
  linkOriginIsFenced,
  OrchestratorMcpFailure,
  type OrchestrationV2Run,
  OrchestrationV2ThreadShell,
  ProjectId,
  type ProviderInteractionMode,
  RuntimeMode,
  ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

import { isScheduledFreshRun } from "../../orchestration-v2/contextBoundary.ts";
import { narrowerRuntimeMode } from "../../orchestration-v2/fwai/fwaiRuntimePolicy.ts";
import { sourceClientFields } from "../../orchestration-v2/fwai/wakeSourceClient.ts";
import { markerFields, threadMarker } from "../../personalAgent/agentWorkMarker.ts";
import { cancelledBeforeStart } from "../../orchestration-v2/RestartBackgroundNote.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import { McpInvocationContext, type McpInvocationScope } from "../McpInvocationContext.ts";

/** The thread a group chat caller works in, for the argument checks of the allowlist. */
export interface GroupChatThread {
  readonly threadId: ThreadId;
  /** Null when the runs could not be read: nothing naming a project is allowed then. */
  readonly projectId: ProjectId | null;
  readonly worktreePath: string | null;
  /** The thread's mode under the delivery's ceiling: what the caller may do without asking. */
  readonly runtimeMode: RuntimeMode;
}

export interface FwaiCallerRun {
  /**
   * Set for every run a group chat started, its continuations and delegated descendants, and for
   * any caller whose credential or conversation a group run reached (R87).
   */
  readonly originBotDeliveryId?: string | undefined;
  /** Set only when the calling run is the bound thread's own run for that delivery. */
  readonly botDeliveryId?: string | undefined;
  /** Set whenever `originBotDeliveryId` is. */
  readonly groupChat?: GroupChatThread | undefined;
  readonly runtimeModeCeiling?: RuntimeMode | undefined;
  /**
   * The account the calling run acts for, also while it waits or its background work calls;
   * absent for the owner's own runs.
   */
  readonly actingAccountId?: string | undefined;
  /** The owner session whose message started the calling run itself; its tools borrow that client. */
  readonly originClientSessionId?: string | undefined;
  /** That client is borrowed: a delegated task's or a wake-up's, not the calling run's own message's. */
  readonly inheritedOriginClient?: true | undefined;
  /** The calling run comes of a scheduled task or webhook: nobody is there to answer a card. */
  readonly unattended?: true | undefined;
  /** The calling run's id: the thread's active run, else its latest. */
  readonly runId?: string | undefined;
  /** The colleague's request the calling thread works for (`agentWorkMarker.ts`), by its work key. */
  readonly originAgentRequestId?: string | undefined;
  /** The calling thread was started by a link paired below full access, which fences it. */
  readonly fencedLink?: true | undefined;
  /**
   * The calling thread's modes, its runtime mode under `runtimeModeCeiling`, as the request read
   * them; absent when its runs could not be read.
   */
  readonly modes?:
    | {
        readonly runtimeMode: RuntimeMode;
        readonly interactionMode: ProviderInteractionMode;
      }
    | undefined;
}

/** Stands in for an account when the calling run cannot be read: never the owner. */
export const UNREADABLE_ACCOUNT = "fwai:unreadable-caller";

/**
 * When the runs cannot be read the caller gets the least: no approvals skipped, not the owner,
 * and a group chat's allowlist.
 */
const unreadable = (threadId: ThreadId): FwaiCallerRun => ({
  originBotDeliveryId: "unknown",
  runtimeModeCeiling: "approval-required",
  actingAccountId: UNREADABLE_ACCOUNT,
  groupChat: { threadId, projectId: null, worktreePath: null, runtimeMode: "approval-required" },
});

const ACTIVE: ReadonlyArray<OrchestrationV2Run["status"]> = [
  "preparing",
  "starting",
  "running",
  "waiting",
];

/** What the MCP auth middleware reads a call's run from; built once with the server. */
export interface CallerLookup {
  readonly projections: Option.Option<ProjectionStore.ProjectionStoreV2["Service"]>;
  readonly sql: Option.Option<SqlClient.SqlClient>;
}

export const callerLookup = Effect.gen(function* () {
  return {
    projections: yield* Effect.serviceOption(ProjectionStore.ProjectionStoreV2),
    sql: yield* Effect.serviceOption(SqlClient.SqlClient),
  } satisfies CallerLookup;
});

type RunAccount = Pick<OrchestrationV2Run, "actingAccountId" | "runtimeModeCeiling">;
type RunIdentity = RunAccount & Pick<OrchestrationV2Run, "originBotDeliveryId" | "unattended">;
type SessionRun = RunAccount & Pick<OrchestrationV2Run, "originBotDeliveryId">;

const hasAccount = (run: SessionRun) =>
  run.actingAccountId !== undefined ||
  run.runtimeModeCeiling !== undefined ||
  run.originBotDeliveryId !== undefined;

/**
 * Runs with an account, ceiling or group chat delivery this request may carry: those under its credential (a thread's
 * runs share one; a run that ended after it was issued can have left a native subagent calling),
 * those in the conversation the credential's runs continue (since the /clear before the first of
 * them, as a provider switch hands it over), and those in their provider threads. Newest first.
 */
const sessionRuns = Effect.fn("callerRun.sessionRuns")(function* (
  lookup: CallerLookup,
  threadId: ThreadId,
  issuedAt: number,
  providerThreadIds: ReadonlyArray<string>,
) {
  const since = DateTime.formatIso(DateTime.makeUnsafe(issuedAt));
  if (Option.isSome(lookup.sql)) {
    const sql = lookup.sql.value;
    const pinned = providerThreadIds.length === 0 ? [""] : providerThreadIds;
    // A boundary as contextBoundary.ts draws one: a started /clear run, not a fresh-session schedule.
    const rows = yield* sql<{
      readonly account: string | null;
      readonly ceiling: RuntimeMode | null;
      readonly origin: string | null;
    }>`
      WITH credential_runs AS (
        SELECT ordinal, provider_thread_id
        FROM orchestration_v2_projection_runs
        WHERE thread_id = ${threadId}
          AND json_extract(payload_json, '$.startedAt') IS NOT NULL
          AND (completed_at IS NULL OR completed_at >= ${since})
      ),
      boundaries AS (
        SELECT run.ordinal
        FROM orchestration_v2_projection_runs run
        WHERE run.thread_id = ${threadId}
          AND json_extract(run.payload_json, '$.freshContext') = 1
          AND run.status NOT IN ('queued', 'rolled_back')
          AND NOT (run.status = 'cancelled'
            AND json_extract(run.payload_json, '$.startedAt') IS NULL
            AND json_extract(run.payload_json, '$.restartContinuationOfRunId') IS NULL)
          AND (
            SELECT json_extract(item.payload_json, '$.scheduledTaskId') IS NULL
            FROM orchestration_v2_projection_turn_items item
            WHERE item.run_id = run.run_id AND item.type = 'user_message'
            ORDER BY item.ordinal
            LIMIT 1
          ) = 1
      ),
      effective_boundary AS (
        SELECT COALESCE(
          CASE WHEN EXISTS (SELECT 1 FROM credential_runs)
            THEN (SELECT MAX(ordinal) FROM boundaries
              WHERE ordinal <= (SELECT MIN(ordinal) FROM credential_runs))
            ELSE (SELECT MAX(ordinal) FROM boundaries)
          END,
          0
        ) AS ordinal
      )
      SELECT json_extract(payload_json, '$.actingAccountId') AS account,
        json_extract(payload_json, '$.runtimeModeCeiling') AS ceiling,
        json_extract(payload_json, '$.originBotDeliveryId') AS origin
      FROM orchestration_v2_projection_runs
      WHERE (
          (thread_id = ${threadId} AND (
            completed_at IS NULL OR completed_at >= ${since}
            OR (status <> 'rolled_back' AND ordinal >= (SELECT ordinal FROM effective_boundary))
          ))
          OR provider_thread_id IN (
            SELECT provider_thread_id FROM credential_runs WHERE provider_thread_id IS NOT NULL
          )
          OR provider_thread_id IN ${sql.in(pinned)}
        )
        AND json_extract(payload_json, '$.startedAt') IS NOT NULL
        AND (json_extract(payload_json, '$.actingAccountId') IS NOT NULL
          OR json_extract(payload_json, '$.runtimeModeCeiling') IS NOT NULL
          OR json_extract(payload_json, '$.originBotDeliveryId') IS NOT NULL)
      ORDER BY ordinal DESC
    `;
    return rows.map((row): SessionRun => ({
      ...(row.account === null ? {} : { actingAccountId: row.account }),
      ...(row.ceiling === null ? {} : { runtimeModeCeiling: row.ceiling }),
      ...(row.origin === null ? {} : { originBotDeliveryId: row.origin }),
    }));
  }
  if (Option.isNone(lookup.projections)) return [] as ReadonlyArray<SessionRun>;
  const records = yield* lookup.projections.value.getThreadRecords(threadId, ["runs", "turnItems"]);
  const started = records.runs.filter((run) => run.startedAt !== null);
  const underCredential = started.filter(
    (run) => run.completedAt === null || DateTime.toEpochMillis(run.completedAt) >= issuedAt,
  );
  const boundaries = records.runs
    .filter(
      (run) =>
        run.freshContext === true &&
        run.status !== "queued" &&
        run.status !== "rolled_back" &&
        !cancelledBeforeStart(run) &&
        !isScheduledFreshRun(run, records.turnItems),
    )
    .map((run) => run.ordinal);
  const firstUnderCredential = Math.min(...underCredential.map((run) => run.ordinal));
  const boundary = Math.max(
    0,
    ...boundaries.filter(
      (ordinal) => underCredential.length === 0 || ordinal <= firstUnderCredential,
    ),
  );
  const pinned = new Set([
    ...providerThreadIds,
    ...underCredential.flatMap((run) =>
      run.providerThreadId === null ? [] : [run.providerThreadId],
    ),
  ]);
  return started
    .filter(
      (run) =>
        hasAccount(run) &&
        (underCredential.includes(run) ||
          (run.status !== "rolled_back" && run.ordinal >= boundary) ||
          (run.providerThreadId !== null && pinned.has(run.providerThreadId))),
    )
    .toSorted((left, right) => right.ordinal - left.ordinal);
});

const narrowest = (modes: ReadonlyArray<RuntimeMode | undefined>) =>
  modes.reduce<RuntimeMode | undefined>(
    (current, mode) =>
      mode === undefined
        ? current
        : current === undefined
          ? mode
          : narrowerRuntimeMode(current, mode),
    undefined,
  );

/**
 * The calling run is the thread's active one, else its latest (its background work may still call).
 * Runs this credential may carry hold it too: the narrowest ceiling, their account if it has none,
 * and a group run among them makes it a group chat caller, as the group's text stays in context.
 */
export const callerRunFields = (
  lookup: CallerLookup,
  scope: Pick<McpInvocationScope, "thread" | "issuedAt">,
): Effect.Effect<{ readonly fwaiRun?: FwaiCallerRun }> => {
  const thread = scope.thread;
  const projections = lookup.projections;
  if (thread === undefined || Option.isNone(projections)) return Effect.succeed({});
  return Effect.gen(function* () {
    const records = yield* projections.value.getThreadRecords(thread.threadId, ["runs"], {
      runStatuses: ACTIVE,
      includeLatestRun: true,
    });
    const byOrdinalDesc = records.runs.toSorted((left, right) => right.ordinal - left.ordinal);
    const calling = byOrdinalDesc.find((run) => ACTIVE.includes(run.status)) ?? byOrdinalDesc[0];
    const carried = yield* sessionRuns(
      lookup,
      thread.threadId,
      scope.issuedAt,
      [records.thread.activeProviderThreadId, calling?.providerThreadId ?? null].filter(
        (id): id is NonNullable<typeof id> => id !== null,
      ),
    );
    // A group run of this thread running now. One only queued behind the owner's turn is not:
    // the owner's run holds the thread until it ends.
    const groupRun =
      (calling?.originBotDeliveryId === undefined ? undefined : calling) ??
      byOrdinalDesc.find(
        (run) => ACTIVE.includes(run.status) && run.originBotDeliveryId !== undefined,
      );
    const originBotDeliveryId =
      groupRun?.originBotDeliveryId ??
      carried.find((run) => run.originBotDeliveryId !== undefined)?.originBotDeliveryId;
    const runtimeModeCeiling = narrowest([
      calling?.runtimeModeCeiling,
      groupRun?.runtimeModeCeiling,
      ...carried.map((run) => run.runtimeModeCeiling),
    ]);
    const actingAccountId =
      groupRun?.actingAccountId ??
      calling?.actingAccountId ??
      carried.find((run) => run.actingAccountId)?.actingAccountId;
    // Only the calling run's own client: never one a carried run or a group run named.
    // A queued run that never started is no caller: its client is not lent to anyone.
    const originClientSessionId =
      actingAccountId === undefined && originBotDeliveryId === undefined && calling?.startedAt
        ? calling.originClientSessionId
        : undefined;
    const fields: FwaiCallerRun = {
      modes: {
        runtimeMode: narrowerRuntimeMode(records.thread.runtimeMode, runtimeModeCeiling),
        interactionMode: records.thread.interactionMode,
      },
      ...(calling === undefined ? {} : { runId: calling.id }),
      ...markerFields(
        threadMarker({
          id: thread.threadId,
          originAgentRequestId: records.thread.originAgentRequestId,
        }),
      ),
      ...(records.thread.linkOrigin !== undefined && linkOriginIsFenced(records.thread.linkOrigin)
        ? { fencedLink: true }
        : {}),
      ...(calling?.unattended === true ? { unattended: true } : {}),
      ...(runtimeModeCeiling === undefined ? {} : { runtimeModeCeiling }),
      ...(actingAccountId === undefined ? {} : { actingAccountId }),
      ...(originClientSessionId === undefined ? {} : { originClientSessionId }),
      ...(originClientSessionId !== undefined && calling?.inheritedOriginClient === true
        ? { inheritedOriginClient: true }
        : {}),
      ...(originBotDeliveryId === undefined
        ? {}
        : {
            originBotDeliveryId,
            // Only the delivery's own run in its bound thread answers the group.
            ...(groupRun !== undefined &&
            groupRun === calling &&
            calling.botDeliveryId !== undefined
              ? { botDeliveryId: calling.botDeliveryId }
              : {}),
            groupChat: {
              threadId: thread.threadId,
              projectId: records.thread.projectId,
              worktreePath: records.thread.worktreePath,
              runtimeMode: narrowerRuntimeMode(records.thread.runtimeMode, runtimeModeCeiling),
            },
          }),
    };
    return { fwaiRun: fields };
  }).pipe(
    Effect.orElseSucceed(() => ({ fwaiRun: unreadable(thread.threadId) })),
    Effect.catchDefect((defect) =>
      Effect.logWarning("Could not read the calling run", { defect }).pipe(
        Effect.as({ fwaiRun: unreadable(thread.threadId) }),
      ),
    ),
  );
};

export const isGroupChatCaller = (scope: Pick<McpInvocationScope, "fwaiRun"> | undefined) =>
  scope?.fwaiRun?.originBotDeliveryId !== undefined;

/** Set around a group chat run's call its bot's owner approved by confirm card (groupChatGate.ts). */
export class GroupOwnerApproved extends Context.Reference<boolean>(
  "t3/mcp/fwai/GroupOwnerApproved",
  { defaultValue: () => false },
) {}

/**
 * The vault is the owner's: their own runs, or a call of another run they approved, list its names
 * and use an entry with no card of its own.
 */
export const mayUseVault = Effect.fnUntraced(function* (
  run: Pick<OrchestrationV2Run, "actingAccountId">,
) {
  return run.actingAccountId === undefined || (yield* GroupOwnerApproved);
});

/** The account a vault use is recorded for: none for the owner's own runs. */
export const vaultUseAccount = (run: Pick<OrchestrationV2Run, "actingAccountId">) =>
  run.actingAccountId === undefined ? {} : { accountId: run.actingAccountId };

export const GROUP_SECRET_CARD_REFUSAL =
  "A run started from a group chat can use only a secret your owner saved in the vault, named exactly with `name`; it cannot ask for a new one. Tell the group in one line that your owner needs to save it in the vault first.";

/**
 * A group run's approved `request_secret` that names no entry it may use: no card, which nobody
 * would be told to answer, goes out.
 */
export const refuseGroupSecretCard = Effect.fnUntraced(function* (namedEntry: unknown) {
  if (namedEntry !== undefined || !(yield* GroupOwnerApproved)) return;
  return yield* new OrchestratorMcpFailure({
    code: "invalid_request",
    message: GROUP_SECRET_CARD_REFUSAL,
  });
});

/**
 * The account and ceiling work started for a caller acts under: its active run's, held to what
 * `/mcp` auth read for the request.
 */
export const callerRunAccount = (
  activeRun: RunAccount | undefined,
  scope: Pick<McpInvocationScope, "fwaiRun">,
): { readonly actingAccountId?: string; readonly runtimeModeCeiling?: RuntimeMode } => {
  const runtimeModeCeiling = narrowest([
    activeRun?.runtimeModeCeiling,
    scope.fwaiRun?.runtimeModeCeiling,
  ]);
  const actingAccountId = activeRun?.actingAccountId ?? scope.fwaiRun?.actingAccountId;
  return {
    ...(runtimeModeCeiling === undefined ? {} : { runtimeModeCeiling }),
    ...(actingAccountId === undefined ? {} : { actingAccountId }),
  };
};

/**
 * Who a run a caller starts acts as: `callerRunAccount` and the group chat delivery it is held to.
 * Every entry point that starts a run spreads this, so a run a group chat reached never starts one
 * as the owner. Never `botDeliveryId`: only the delivery's own run answers the group.
 */
export const callerRunIdentity = (
  activeRun: RunIdentity | undefined,
  scope: Pick<McpInvocationScope, "fwaiRun">,
): {
  readonly actingAccountId?: string;
  readonly runtimeModeCeiling?: RuntimeMode;
  readonly originBotDeliveryId?: string;
  readonly unattended?: true;
} => {
  const originBotDeliveryId = activeRun?.originBotDeliveryId ?? scope.fwaiRun?.originBotDeliveryId;
  const unattended = activeRun?.unattended === true || scope.fwaiRun?.unattended === true;
  return {
    ...callerRunAccount(activeRun, scope),
    ...(originBotDeliveryId === undefined ? {} : { originBotDeliveryId }),
    ...(unattended ? { unattended } : {}),
  };
};

/**
 * What a worktree handoff's continuation keeps: `callerRunAccount`, the group chat delivery the
 * caller is held to, and the delivery the active run answers when it is the group's own.
 */
export const callerHandoffRun = (
  activeRun:
    | (RunIdentity &
        Pick<
          OrchestrationV2Run,
          "botDeliveryId" | "localTarget" | "originClientSessionId" | "inheritedOriginClient"
        >)
    | undefined,
  scope: Pick<McpInvocationScope, "fwaiRun">,
) => {
  const identity = callerRunIdentity(activeRun, scope);
  // The continuation answers the client of the turn that asked, an owner turn's only, and keeps
  // its mark when that client was borrowed.
  const owner =
    identity.actingAccountId === undefined && identity.originBotDeliveryId === undefined;
  const clientRun = activeRun?.originClientSessionId !== undefined ? activeRun : scope.fwaiRun;
  const originClientSessionId = owner ? clientRun?.originClientSessionId : undefined;
  return {
    ...identity,
    ...(activeRun?.botDeliveryId === undefined ? {} : { botDeliveryId: activeRun.botDeliveryId }),
    ...(activeRun?.localTarget === undefined ? {} : { localTarget: activeRun.localTarget }),
    ...(originClientSessionId === undefined ? {} : { originClientSessionId }),
    ...(originClientSessionId !== undefined && clientRun?.inheritedOriginClient === true
      ? { inheritedOriginClient: true as const }
      : {}),
  };
};

/** `callerRunIdentity` for a caller whose thread's runs were read. */
export const callerRunOf = (
  parent: { readonly runs?: ReadonlyArray<OrchestrationV2Run> } | undefined,
  scope: Pick<McpInvocationScope, "fwaiRun">,
) =>
  callerRunIdentity(
    parent?.runs?.find((run) => ACTIVE.includes(run.status)),
    scope,
  );

/** `callerRunIdentity` for the MCP request being handled, if any. */
export const currentCallerRun = Effect.serviceOption(McpInvocationContext).pipe(
  Effect.map((scope) => (Option.isNone(scope) ? {} : callerRunIdentity(undefined, scope.value))),
);

/**
 * `currentCallerRun` for a pull request watch the caller starts on `threadId`, with the owner
 * client its wakes borrow: the calling turn's, when it is the owner's own and watches from that
 * thread (another thread's work never borrows this one's client).
 */
export const currentCallerWatch = (threadId: string) =>
  Effect.serviceOption(McpInvocationContext).pipe(
    Effect.map((scope) => {
      if (Option.isNone(scope)) return {};
      const identity = callerRunIdentity(undefined, scope.value);
      const client = scope.value.fwaiRun?.originClientSessionId;
      return client === undefined ||
        scope.value.thread?.threadId !== threadId ||
        identity.actingAccountId !== undefined ||
        identity.originBotDeliveryId !== undefined ||
        identity.unattended === true
        ? identity
        : { ...identity, originClientSessionId: client };
    }),
  );

/**
 * Who a wake the caller's work sends back to `threadId` later acts as: `callerRunIdentity`, and the
 * owner client the calling run lends it when it is the owner's own and that is its own thread.
 */
export const callerWakeFields = (
  scope: Pick<McpInvocationScope, "fwaiRun" | "thread">,
  threadId: string,
) => {
  const identity = callerRunIdentity(undefined, scope);
  return scope.thread?.threadId === threadId
    ? {
        ...identity,
        ...sourceClientFields({
          ...identity,
          originClientSessionId: scope.fwaiRun?.originClientSessionId,
        }),
      }
    : identity;
};

/** The group chat request a thread the caller forks belongs to: the caller's, if any. */
export const currentCallerDelivery = currentCallerRun.pipe(
  Effect.map(({ originBotDeliveryId }) =>
    originBotDeliveryId === undefined ? {} : { originBotDeliveryId },
  ),
);

/** The colleague's request a thread the caller starts belongs to: the caller's own, if any. */
export const callerMarker = (scope: Pick<McpInvocationScope, "fwaiRun">) =>
  markerFields(scope.fwaiRun?.originAgentRequestId);

export const currentCallerMarker = Effect.serviceOption(McpInvocationContext).pipe(
  Effect.map((scope) => (Option.isNone(scope) ? {} : callerMarker(scope.value))),
);

/** A mode held to the calling run's ceiling. */
export const modeUnderRun = (mode: RuntimeMode, scope: Pick<McpInvocationScope, "fwaiRun">) =>
  narrowerRuntimeMode(mode, scope.fwaiRun?.runtimeModeCeiling);

/** A view of the calling thread whose mode is held to the calling run's ceiling. */
export const underRunCeiling = <
  P extends { readonly thread: { readonly runtimeMode: RuntimeMode } },
>(
  parent: P,
  scope: Pick<McpInvocationScope, "fwaiRun">,
): P => ({
  ...parent,
  thread: {
    ...parent.thread,
    runtimeMode: narrowerRuntimeMode(parent.thread.runtimeMode, scope.fwaiRun?.runtimeModeCeiling),
  },
});

/** threadAccess's caller limits, under the calling run's ceiling. */
export const callerRunLimits = (
  scope: Pick<McpInvocationScope, "fwaiRun">,
  caller: Pick<OrchestrationV2ThreadShell, "runtimeMode" | "interactionMode">,
) => ({
  runtimeMode: narrowerRuntimeMode(caller.runtimeMode, scope.fwaiRun?.runtimeModeCeiling),
  interactionMode: caller.interactionMode,
});
