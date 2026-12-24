// fwai: `run_on_local`. A cloud environment's agent runs a command on the owner's computer: only
// the owner's own turns may, each command is approved unless the thread runs in full access, and
// the card, approval and full log stay here in the cloud. In a folder the computer syncs, the
// command runs between sync barriers that flush only that computer (syncBarrier.ts).
import {
  FWAI_LOCAL_EXEC_APPROVAL_TIMEOUT_MS,
  FWAI_LOCAL_EXEC_LOG_MAX_BYTES,
  FWAI_LOCAL_EXEC_OUTPUT_TAIL_MAX_CHARS,
  FWAI_RUN_ON_LOCAL_DEFAULT_TIMEOUT_MS,
  type FwaiLocalDeviceId,
  type FwaiLocalExecBase,
  type FwaiLocalExecCard,
  type FwaiLocalExecCardEvent,
  type FwaiLocalExecDecideInput,
  type FwaiLocalExecEnvironment,
  type FwaiLocalExecFailure,
  type FwaiLocalExecFailureReason,
  type FwaiLocalExecIdInput,
  type FwaiLocalExecLogChunk,
  type FwaiLocalExecLogReadInput,
  type FwaiLocalExecReport,
  FwaiLocalExecRpcError,
  type FwaiLocalExecSyncWarning,
  type FwaiLocalExecRpcErrorCode,
  FwaiLocalExecutionId,
  FwaiRunOnLocalError,
  type FwaiRunOnLocalInput,
  type FwaiSyncEvent,
  type FwaiRunOnLocalResult,
  linkOriginIsFenced,
  type OrchestrationV2AppThread,
  type OrchestrationV2Run,
  type RuntimeMode,
  type ThreadId,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import * as LinkTurnContext from "../../link/LinkTurnContext.ts";
import type { FwaiCallerRun } from "../../mcp/fwai/callerRun.ts";
import { ModeCleared } from "../../mcp/fwai/modeCleared.ts";
import { narrowerRuntimeMode } from "../../orchestration-v2/fwai/fwaiRuntimePolicy.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as ProjectStore from "../../orchestration-v2/ProjectStore.ts";
import { FwaiSyncBarrier } from "../sync/FwaiSyncBarrier.ts";
import { FWAI_SYNC_WORKSPACE_ROOT_ENV } from "../sync/FwaiSyncSnapshots.ts";
import {
  LocalExecChannel,
  type LocalExecChannelOffline,
  type LocalExecOnlineDevice,
} from "./LocalExecChannel.ts";
import * as Store from "./localExecStore.ts";
import { makeSerialLocks } from "./serialLocks.ts";
import { failureText, renderTurnNote, turnTargetKey, type TurnTarget } from "./localExecText.ts";
import {
  type BarrierPhase,
  flushFailure,
  flushWarnings,
  heldDeletions,
  LOCAL_EXEC_BARRIER_TIMEOUT_MS,
  mergeEvents,
  mergeWarnings,
  rescanFailure,
  stopUnconfirmed,
  withStale,
} from "./syncBarrier.ts";

/** The tail a card carries; the agent gets more, the log has all. */
const CARD_OUTPUT_TAIL_MAX_CHARS = 4_000;
/** Past `timeoutMs`, how long the cloud waits for the computer's own timeout before giving up. */
const EXECUTION_GRACE_MS = 30_000;
/** Cards change at most this often while output streams; every other change is sent at once. */
const OUTPUT_PUBLISH_INTERVAL_MS = 500;
const MAX_REMEMBERED_THREADS = 2_000;
const MAX_LINEAGE_DEPTH = 8;
const ACTIVE_RUN: ReadonlyArray<OrchestrationV2Run["status"]> = [
  "preparing",
  "starting",
  "running",
  "waiting",
];
const ENDED_RUN: ReadonlySet<OrchestrationV2Run["status"]> = new Set([
  "completed",
  "interrupted",
  "failed",
  "cancelled",
  "rolled_back",
]);
const UNFINISHED: ReadonlyArray<FwaiLocalExecCard["status"]> = [
  "awaiting-approval",
  "syncing",
  "running",
];

const NOT_OWNER_MESSAGE =
  "Only the environment owner's own turns, their subagents and scheduled tasks can run commands on the owner's computer.";

/** What `run_on_local` knows of its caller: the MCP request's scope. */
export interface LocalExecCaller {
  readonly thread?: { readonly threadId: ThreadId } | undefined;
  readonly client?: unknown;
  readonly fwaiRun?: FwaiCallerRun | undefined;
  readonly runtimeModeCeiling?: RuntimeMode | undefined;
}

type AbortReason = Extract<
  FwaiLocalExecFailureReason,
  "user-aborted" | "turn-ended" | "environment-restarted"
>;
type ApprovalOutcome =
  | { readonly type: "approved" }
  | { readonly type: "denied" }
  | { readonly type: "expired" }
  | { readonly type: "aborted"; readonly reason: AbortReason };

interface LiveExecution {
  card: FwaiLocalExecCard;
  readonly deviceId: FwaiLocalDeviceId;
  phase: "approval" | "running" | "done";
  readonly approval: Deferred.Deferred<ApprovalOutcome>;
  readonly abort: Deferred.Deferred<AbortReason>;
  lastPublishedAt: number;
}

export interface LocalExecServiceShape {
  /** Runs the command for the caller, or says why not; never fails otherwise. */
  readonly runOnLocal: (
    input: FwaiRunOnLocalInput,
    caller: LocalExecCaller,
  ) => Effect.Effect<FwaiRunOnLocalResult, FwaiRunOnLocalError>;
  readonly listCards: (
    threadId: ThreadId,
  ) => Effect.Effect<ReadonlyArray<FwaiLocalExecCard>, FwaiLocalExecRpcError>;
  readonly subscribeCards: (
    threadId: ThreadId,
  ) => Stream.Stream<FwaiLocalExecCardEvent, FwaiLocalExecRpcError>;
  readonly pendingApprovals: Effect.Effect<ReadonlyArray<FwaiLocalExecCard>, FwaiLocalExecRpcError>;
  readonly readLog: (
    input: FwaiLocalExecLogReadInput,
  ) => Effect.Effect<FwaiLocalExecLogChunk, FwaiLocalExecRpcError>;
  readonly decide: (
    input: FwaiLocalExecDecideInput,
  ) => Effect.Effect<FwaiLocalExecCard, FwaiLocalExecRpcError>;
  readonly abort: (
    input: FwaiLocalExecIdInput,
  ) => Effect.Effect<FwaiLocalExecCard, FwaiLocalExecRpcError>;
  /** The note a turn leads with, when where its commands go changed since the thread was told. */
  readonly forTurn: LinkTurnContext.LinkTurnContextProvider["forTurn"];
}

export class LocalExecService extends Context.Service<LocalExecService, LocalExecServiceShape>()(
  "t3/fwai/localExec/LocalExecService",
) {}

const rpcError = (code: FwaiLocalExecRpcErrorCode, message: string) =>
  new FwaiLocalExecRpcError({ code, message });

const unavailable = (cause: unknown) =>
  Effect.logWarning("local execution store failed", { cause }).pipe(
    Effect.andThen(Effect.fail(rpcError("unavailable", "Local executions could not be read."))),
  );

const narrowest = (modes: ReadonlyArray<RuntimeMode | undefined>) =>
  modes.reduce<RuntimeMode>((current, mode) => narrowerRuntimeMode(current, mode), "full-access");

/**
 * Why the caller may not run commands on the owner's computer, or null when it may: work another
 * account or a group chat started, however indirectly, a fenced linked environment's work, and
 * MCP clients from outside a thread are all refused.
 */
const ownerRefusal = (
  caller: LocalExecCaller,
  run: Pick<OrchestrationV2Run, "actingAccountId" | "originBotDeliveryId"> | undefined,
  thread: Pick<OrchestrationV2AppThread, "linkOrigin"> | undefined,
): string | null => {
  if (caller.thread === undefined || caller.client !== undefined) {
    return `${NOT_OWNER_MESSAGE} This MCP client is not one of those turns.`;
  }
  if (
    caller.fwaiRun?.actingAccountId !== undefined ||
    caller.fwaiRun?.originBotDeliveryId !== undefined ||
    run?.actingAccountId !== undefined ||
    run?.originBotDeliveryId !== undefined
  ) {
    return `${NOT_OWNER_MESSAGE} This turn acts for another account or a group chat.`;
  }
  if (thread?.linkOrigin !== undefined && linkOriginIsFenced(thread.linkOrigin)) {
    return `${NOT_OWNER_MESSAGE} This thread's work came from a linked environment.`;
  }
  return null;
};

/** Whether each command waits for the owner's approval: in every mode but full access. */
const needsApproval = (
  thread: Pick<OrchestrationV2AppThread, "runtimeMode">,
  run: Pick<OrchestrationV2Run, "runtimeModeCeiling"> | undefined,
  caller: LocalExecCaller,
) =>
  narrowest([
    thread.runtimeMode,
    run?.runtimeModeCeiling,
    caller.fwaiRun?.runtimeModeCeiling,
    caller.runtimeModeCeiling,
  ]) !== "full-access";

const trimSlash = (path: string) => (path.length > 1 ? path.replace(/\/+$/, "") : path);

/**
 * Where a relative cwd starts on the computer: the synced folder holding the thread's folder (and
 * the path inside it), or home when none does. A worktree outside the synced folder is unsynced.
 */
const resolveBase = (
  threadCwd: string | null,
  device: LocalExecOnlineDevice,
): { readonly base: FwaiLocalExecBase; readonly localRoot: string | null } => {
  if (threadCwd !== null) {
    const target = trimSlash(threadCwd);
    const folder = device.status.syncedFolders
      .filter((candidate) => {
        const root = trimSlash(candidate.remotePath);
        return target === root || target.startsWith(`${root}/`);
      })
      .toSorted((left, right) => right.remotePath.length - left.remotePath.length)[0];
    if (folder !== undefined) {
      const subPath = target.slice(trimSlash(folder.remotePath).length).replace(/^\/+/, "");
      const separator =
        folder.localPath.includes("\\") && !folder.localPath.includes("/") ? "\\" : "/";
      const localRoot =
        subPath === ""
          ? folder.localPath
          : `${folder.localPath.replace(/[\\/]+$/, "")}${separator}${subPath.split("/").join(separator)}`;
      return { base: { type: "binding", bindingId: folder.bindingId, subPath }, localRoot };
    }
  }
  return { base: { type: "home" }, localRoot: null };
};

/** The last `max` characters of `text`. */
const tail = (text: string, max: number) => (text.length > max ? text.slice(-max) : text);

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export interface LocalExecServiceOptions {
  /** A cloud environment: the only kind that offers `run_on_local` and tells turns about it. */
  readonly cloud: boolean;
  readonly approvalTimeoutMs?: number;
  readonly graceMs?: number;
  readonly logMaxBytes?: number;
  readonly barrierTimeoutMs?: number;
}

export const make = Effect.fn("LocalExecService.make")(function* (
  options: LocalExecServiceOptions,
) {
  const sql = yield* SqlClient.SqlClient;
  const channel = yield* LocalExecChannel;
  const barrier = yield* FwaiSyncBarrier;
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const approvalTimeoutMs = options.approvalTimeoutMs ?? FWAI_LOCAL_EXEC_APPROVAL_TIMEOUT_MS;
  const graceMs = options.graceMs ?? EXECUTION_GRACE_MS;
  const logMaxBytes = options.logMaxBytes ?? FWAI_LOCAL_EXEC_LOG_MAX_BYTES;
  const barrierTimeoutMs = options.barrierTimeoutMs ?? LOCAL_EXEC_BARRIER_TIMEOUT_MS;
  const changes = yield* PubSub.unbounded<FwaiLocalExecCard>();
  const live = new Map<FwaiLocalExecutionId, LiveExecution>();
  /** What each thread was last told about its computer (turnTargetKey). */
  const told = new Map<ThreadId, string>();
  /** One command at a time per computer and synced cloud folder, its sync barriers included. */
  const serial = makeSerialLocks();
  const nowIso = Effect.map(DateTime.now, DateTime.formatIso);

  const publish = Effect.fn("LocalExecService.publish")(function* (card: FwaiLocalExecCard) {
    yield* Store.saveCard(sql, card).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("a local execution card could not be saved", {
          executionId: card.executionId,
          cause,
        }),
      ),
    );
    yield* PubSub.publish(changes, card);
  });

  // Nothing survives a restart: approvals that waited and commands that ran end here.
  const leftOver = yield* Store.cardsWithStatus(sql, UNFINISHED).pipe(
    Effect.orElseSucceed((): ReadonlyArray<FwaiLocalExecCard> => []),
  );
  if (leftOver.length > 0) {
    const at = yield* nowIso;
    for (const card of leftOver) {
      yield* publish({
        ...card,
        status: "failed",
        approval:
          card.approval?.status === "pending"
            ? { ...card.approval, status: "cancelled", decidedAt: at }
            : card.approval,
        failure: {
          code: "aborted",
          reason: "environment-restarted",
          message: "The cloud environment restarted before the command finished.",
        },
        finishedAt: at,
      });
    }
  }

  const readThread = (threadId: ThreadId) =>
    orchestrator.getThreadRecords(threadId, []).pipe(
      Effect.map(({ thread }) => (thread.deletedAt === null ? thread : null)),
      Effect.orElseSucceed(() => null),
    );

  /** The calling run: the thread's active one, else its latest. */
  const callingRun = (threadId: ThreadId) =>
    orchestrator
      .getThreadRecords(threadId, ["runs"], { runStatuses: ACTIVE_RUN, includeLatestRun: true })
      .pipe(
        Effect.map(({ runs }) => {
          const byOrdinal = runs.toSorted((left, right) => right.ordinal - left.ordinal);
          return byOrdinal.find((run) => ACTIVE_RUN.includes(run.status)) ?? byOrdinal[0];
        }),
        Effect.orElseSucceed(() => undefined),
      );

  const runById = (threadId: ThreadId, runId: OrchestrationV2Run["id"]) =>
    orchestrator.getThreadRecords(threadId, ["runs"], { runIds: [runId] }).pipe(
      Effect.map(({ runs }) => runs.find((run) => run.id === runId)),
      Effect.orElseSucceed(() => undefined),
    );

  /**
   * The computer the thread remembers. A subagent has none of its own and uses its parent's,
   * as a delegated child's turn uses its parent turn's computer.
   */
  const rememberedTarget = Effect.fn("LocalExecService.rememberedTarget")(function* (
    thread: OrchestrationV2AppThread,
  ) {
    let current: OrchestrationV2AppThread | null = thread;
    for (let depth = 0; current !== null && depth < MAX_LINEAGE_DEPTH; depth++) {
      if (current.fwaiLocalTarget !== undefined) return current.fwaiLocalTarget ?? undefined;
      const parent: ThreadId | null = current.lineage.parentThreadId;
      if (current.lineage.relationshipToParent !== "subagent" || parent === null) return undefined;
      current = yield* readThread(parent);
    }
    return undefined;
  });

  const threadCwd = (thread: OrchestrationV2AppThread) =>
    thread.worktreePath !== null
      ? Effect.succeed<string | null>(thread.worktreePath)
      : projects.get(thread.projectId).pipe(
          Effect.map((project) => (Option.isSome(project) ? project.value.workspaceRoot : null)),
          Effect.orElseSucceed(() => null),
        );

  // ── Approval ────────────────────────────────────────────────────────────────────────────────

  /** Settles a waiting approval once: the first of decide, abort, expiry and turn end wins. */
  const settleApproval = Effect.fn("LocalExecService.settleApproval")(function* (
    entry: LiveExecution,
    outcome: ApprovalOutcome,
  ) {
    if (entry.phase !== "approval" || entry.card.approval === null) return false;
    entry.phase = outcome.type === "approved" ? "running" : "done";
    const at = yield* nowIso;
    const approvalStatus =
      outcome.type === "aborted"
        ? "cancelled"
        : (outcome.type as "approved" | "denied" | "expired");
    entry.card = {
      ...entry.card,
      approval: { ...entry.card.approval, status: approvalStatus, decidedAt: at },
      status: outcome.type === "approved" ? "running" : "failed",
      ...(outcome.type === "approved" ? {} : { failure: approvalFailure(outcome), finishedAt: at }),
    };
    yield* publish(entry.card);
    yield* Deferred.succeed(entry.approval, outcome);
    return true;
  });

  const approvalFailure = (outcome: ApprovalOutcome): FwaiLocalExecFailure => {
    switch (outcome.type) {
      case "denied":
        return { code: "denied", message: "The user declined to run this command." };
      case "expired":
        return {
          code: "timeout",
          reason: "approval-expired",
          message: `No one approved the command within ${Math.round(approvalTimeoutMs / 60_000)} minutes.`,
        };
      case "aborted":
        return abortFailure(outcome.reason);
      case "approved":
        return { code: "aborted", message: "Unreachable." };
    }
  };

  const abortFailure = (reason: AbortReason): FwaiLocalExecFailure => ({
    code: "aborted",
    reason,
    message:
      reason === "user-aborted"
        ? "The user stopped the command."
        : reason === "turn-ended"
          ? "The turn ended before the command finished."
          : "The cloud environment restarted before the command finished.",
  });

  /** Ends whatever an execution is waiting on, for a reason other than the user's decision. */
  const abortExecution = Effect.fn("LocalExecService.abortExecution")(function* (
    entry: LiveExecution,
    reason: AbortReason,
  ) {
    if (entry.phase === "approval") {
      yield* settleApproval(entry, { type: "aborted", reason });
      return;
    }
    if (entry.phase === "running") yield* Deferred.succeed(entry.abort, reason);
  });

  // ── Execution ───────────────────────────────────────────────────────────────────────────────

  interface Output {
    tail: string;
    cardTail: string;
    truncated: boolean;
    logBytes: number;
    capped: boolean;
  }

  const appendOutput = Effect.fn("LocalExecService.appendOutput")(function* (
    entry: LiveExecution,
    output: Output,
    data: string,
  ) {
    const combined = output.tail + data;
    if (combined.length > FWAI_LOCAL_EXEC_OUTPUT_TAIL_MAX_CHARS) output.truncated = true;
    output.tail = tail(combined, FWAI_LOCAL_EXEC_OUTPUT_TAIL_MAX_CHARS);
    output.cardTail = tail(output.cardTail + data, CARD_OUTPUT_TAIL_MAX_CHARS);
    if (!output.capped) {
      const encoded = encoder.encode(data);
      let length = encoded.length;
      let text = data;
      if (output.logBytes + length > logMaxBytes) {
        const kept = Store.utf8Prefix(encoded.subarray(0, logMaxBytes - output.logBytes));
        length = kept.length;
        text = decoder.decode(kept);
        output.capped = true;
      }
      if (length > 0) {
        yield* Store.appendLog(sql, entry.card.executionId, output.logBytes, text).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("local execution output could not be logged", { cause }),
          ),
        );
        output.logBytes += length;
      }
    }
    entry.card = {
      ...entry.card,
      outputTail: output.cardTail,
      truncated: output.truncated || output.cardTail.length < output.tail.length,
      log: { executionId: entry.card.executionId, bytes: output.logBytes, capped: output.capped },
    };
    const now = yield* Clock.currentTimeMillis;
    if (now - entry.lastPublishedAt >= OUTPUT_PUBLISH_INTERVAL_MS) {
      entry.lastPublishedAt = now;
      yield* publish(entry.card);
    }
  });

  type Finished = Extract<FwaiLocalExecReport, { readonly type: "finished" }>;
  type RunOutcome =
    | {
        readonly type: "finished";
        readonly report: Finished;
        /** The command ran, but its changes did not reach the cloud. */
        readonly afterFailure?: FwaiLocalExecFailure;
      }
    /** The sync before the command failed; it never ran. */
    | { readonly type: "barrier-failed"; readonly failure: FwaiLocalExecFailure }
    | { readonly type: "offline" }
    | {
        readonly type: "aborted";
        readonly reason: AbortReason;
        /** The computer's own report once it stopped the command; absent if it never came. */
        readonly report?: Finished;
      }
    | { readonly type: "timeout" };

  const execute = Effect.fn("LocalExecService.execute")(function* (
    entry: LiveExecution,
    request: Parameters<LocalExecChannel["Service"]["execute"]>[1],
    output: Output,
  ) {
    const consume = Effect.gen(function* () {
      let finished: Finished | undefined;
      yield* channel.execute(entry.deviceId, request).pipe(
        Stream.takeUntil((report) => report.type === "finished"),
        Stream.runForEach((report) => {
          switch (report.type) {
            case "started":
              entry.card = { ...entry.card, resolvedCwd: report.cwd, startedAt: report.startedAt };
              return publish(entry.card);
            case "output":
              return appendOutput(entry, output, report.data);
            case "finished":
              finished = report;
              return Effect.void;
          }
        }),
      );
      return finished === undefined
        ? ({ type: "offline" } as const)
        : ({ type: "finished", report: finished } as const);
    }).pipe(
      Effect.catchTags({
        LocalExecChannelOffline: (_: LocalExecChannelOffline) =>
          Effect.succeed({ type: "offline" } as const),
      }),
    );
    const consuming = yield* consume.pipe(Effect.forkChild);
    const outcome: RunOutcome = yield* Effect.raceFirst(
      Fiber.join(consuming).pipe(
        Effect.timeoutOption(request.timeoutMs + graceMs),
        Effect.map((result) => Option.getOrElse(result, () => ({ type: "timeout" }) as const)),
      ),
      Deferred.await(entry.abort).pipe(
        Effect.map((reason) => ({ type: "aborted", reason }) as const),
      ),
    );
    if (outcome.type === "timeout") {
      yield* channel.cancel(entry.deviceId, request.executionId);
      yield* Fiber.interrupt(consuming);
    }
    if (outcome.type === "aborted") {
      // The computer kills the command and re-reads the folder before it reports: the flush
      // back must wait for that, or it carries a half-stopped command's files.
      yield* channel.cancel(entry.deviceId, request.executionId);
      const stopped = yield* Fiber.join(consuming).pipe(Effect.timeoutOption(graceMs));
      yield* Fiber.interrupt(consuming);
      if (Option.isSome(stopped) && stopped.value.type === "finished") {
        return { ...outcome, report: stopped.value.report };
      }
    }
    return outcome;
  });

  const runOnLocal: LocalExecServiceShape["runOnLocal"] = Effect.fn("LocalExecService.runOnLocal")(
    function* (input, caller) {
      const fail = (
        failure: FwaiLocalExecFailure,
        extra?: Pick<
          FwaiRunOnLocalError,
          "executionId" | "environment" | "output" | "syncWarnings" | "syncEvents"
        >,
      ) =>
        Effect.fail(
          new FwaiRunOnLocalError({
            ...failure,
            ...extra,
            message: failureText({
              failure,
              environment: extra?.environment,
              outputTail: extra?.output?.outputTail,
              syncWarnings: extra?.syncWarnings,
              syncEvents: extra?.syncEvents,
            }),
          }),
        );
      const threadId = caller.thread?.threadId;
      const thread = threadId === undefined ? null : yield* readThread(threadId);
      const run = threadId === undefined ? undefined : yield* callingRun(threadId);
      const refused = ownerRefusal(caller, run, thread ?? undefined);
      if (refused !== null || thread === null) {
        return yield* fail({ code: "not_owner", message: refused ?? NOT_OWNER_MESSAGE });
      }
      if (run === undefined || ENDED_RUN.has(run.status)) {
        return yield* fail(abortFailure("turn-ended"));
      }
      const deviceId = run.localTarget ?? (yield* rememberedTarget(thread));
      if (deviceId === undefined) {
        return yield* fail({
          code: "no_target",
          message:
            "No computer is chosen for this thread. The user picks one in the thread's run environment, or sends the message from their desktop.",
        });
      }
      const device = yield* channel.device(deviceId);
      if (Option.isNone(device)) {
        return yield* fail({
          code: "offline",
          message: "The user's computer is not connected now. Commands are not queued.",
        });
      }
      const { info, status } = device.value;
      if (!status.enabled) {
        return yield* fail({
          code: "disabled_on_device",
          message: `Running commands from cloud environments is turned off on "${info.name}".`,
        });
      }
      const cwd = yield* threadCwd(thread);
      const { base } = resolveBase(cwd, device.value);
      const unsynced = base.type === "home";
      const syncedRoot =
        base.type === "binding"
          ? status.syncedFolders.find((folder) => folder.bindingId === base.bindingId)?.remotePath
          : undefined;
      const executionId = FwaiLocalExecutionId.make(SecureRandom.uuidV4Unsafe());
      const timeoutMs = input.timeoutMs ?? FWAI_RUN_ON_LOCAL_DEFAULT_TIMEOUT_MS;
      // The owner already approved this command on the run mode's card: no second approval.
      const modeConfirmed = Option.match(yield* Effect.serviceOption(ModeCleared), {
        onNone: () => false,
        onSome: (cleared) => cleared.confirmed,
      });
      const asks = !modeConfirmed && needsApproval(thread, run, caller);
      const createdAt = yield* DateTime.now;
      const created = DateTime.formatIso(createdAt);
      const entry: LiveExecution = {
        deviceId,
        phase: asks ? "approval" : "running",
        approval: yield* Deferred.make<ApprovalOutcome>(),
        abort: yield* Deferred.make<AbortReason>(),
        lastPublishedAt: 0,
        card: {
          executionId,
          threadId: thread.id,
          runId: run.id,
          device: {
            deviceId,
            name: info.name,
            ...(info.environmentId === undefined ? {} : { environmentId: info.environmentId }),
          },
          command: input.command,
          cwd: input.cwd ?? null,
          resolvedCwd: null,
          unsynced,
          status: asks ? "awaiting-approval" : "running",
          approval: asks
            ? {
                status: "pending",
                requestedAt: created,
                expiresAt: DateTime.formatIso(
                  DateTime.add(createdAt, { milliseconds: approvalTimeoutMs }),
                ),
                decidedAt: null,
              }
            : null,
          exitCode: null,
          failure: null,
          outputTail: "",
          truncated: false,
          log: null,
          syncWarnings: [],
          createdAt: created,
          startedAt: null,
          finishedAt: null,
          durationMs: null,
        },
      };
      live.set(executionId, entry);
      const environmentFor = (cwd: string): FwaiLocalExecEnvironment => ({
        device: entry.card.device,
        platform: info.platform,
        osVersion: info.osVersion,
        arch: info.arch,
        shell: info.shell,
        cwd,
        unsynced,
      });

      const body = Effect.gen(function* () {
        yield* publish(entry.card);
        if (asks) {
          const outcome = yield* Deferred.await(entry.approval).pipe(
            Effect.timeoutOption(approvalTimeoutMs),
          );
          if (Option.isNone(outcome)) yield* settleApproval(entry, { type: "expired" });
          const settled = yield* Deferred.await(entry.approval);
          if (settled.type !== "approved") {
            return yield* fail(entry.card.failure ?? approvalFailure(settled), { executionId });
          }
        }
        const output: Output = {
          tail: "",
          cardTail: "",
          truncated: false,
          logBytes: 0,
          capped: false,
        };
        const started = yield* Clock.currentTimeMillis;
        const request = {
          executionId,
          threadId: thread.id,
          runId: run.id,
          command: input.command,
          ...(input.cwd === undefined ? {} : { cwd: input.cwd }),
          base,
          timeoutMs,
        };
        let syncWarnings: Array<FwaiLocalExecSyncWarning> = [];
        // Conflicts settled around the command: the agent hears of them in its result.
        let syncEvents: Array<FwaiSyncEvent> = [];
        // The flush after a stopped or timed-out command did not get through either.
        let staleAfterStop: FwaiLocalExecFailure | null = null;
        const setStatus = (status: FwaiLocalExecCard["status"]) =>
          Effect.suspend(() => {
            entry.card = { ...entry.card, status, syncWarnings };
            return publish(entry.card);
          });
        /** Flushes the thread's folder on this computer only; the reason it failed, or null. */
        const flushTarget = Effect.fn("LocalExecService.flushTarget")(function* (
          phase: BarrierPhase,
        ) {
          const bindings = yield* barrier.flush({
            path: cwd ?? syncedRoot!,
            deviceId,
            timeout: Duration.millis(barrierTimeoutMs),
            // After the command, the cloud's writes since it started reacted to a stale copy.
            handoff: phase === "after",
          });
          syncEvents = mergeEvents(syncEvents, bindings);
          syncWarnings = mergeWarnings(syncWarnings, flushWarnings(phase, bindings));
          const held = phase === "after" ? heldDeletions(bindings) : null;
          if (held !== null) {
            syncWarnings = [...syncWarnings, { type: "deletions-held", pending: held }];
            return null;
          }
          return flushFailure(phase, bindings, barrierTimeoutMs);
        });
        // Before: the cloud's changes flushed to the computer, which then re-reads the folder as
        // its baseline. After: the computer re-reads it and judges the command's deletions; held
        // ones stay there, otherwise the cloud flushes the command's changes back.
        const withBarriers = Effect.gen(function* () {
          yield* setStatus("syncing");
          const before = yield* Effect.raceFirst(
            flushTarget("before").pipe(
              Effect.map((failure) => ({ type: "flushed", failure }) as const),
            ),
            Deferred.await(entry.abort).pipe(
              Effect.map((reason) => ({ type: "aborted", reason }) as const),
            ),
          );
          if (before.type === "aborted") return before satisfies RunOutcome;
          if (before.failure !== null) {
            return { type: "barrier-failed", failure: before.failure } satisfies RunOutcome;
          }
          yield* setStatus("running");
          const outcome = yield* execute(entry, request, output);
          if (
            outcome.type === "timeout" ||
            (outcome.type === "aborted" && outcome.report === undefined)
          ) {
            // The computer never said the command stopped: flushing now could carry it mid-run.
            staleAfterStop = stopUnconfirmed();
            return outcome;
          }
          if (outcome.type === "aborted") {
            const ran = outcome.report?.outcome;
            const afterSync = outcome.report?.afterSync;
            // As for a finished command: refused before running, or its re-read failed.
            if (ran?.type === "failed" && ran.code === "sync_barrier_failed") return outcome;
            if (afterSync?.type === "failed") {
              staleAfterStop = rescanFailure("after", afterSync.message);
              return outcome;
            }
            if (afterSync?.type === "checked" && afterSync.hold?.reason === "deletions") {
              syncWarnings = [
                ...syncWarnings,
                { type: "deletions-held", pending: afterSync.hold.pending },
              ];
              return outcome;
            }
            // Whatever the command did before it stopped still goes back, as far as it can.
            staleAfterStop = yield* flushTarget("after");
            return outcome;
          }
          if (outcome.type !== "finished") return outcome;
          const { afterSync, outcome: ran } = outcome.report;
          // The computer refused before running (its own re-read failed): nothing to bring back.
          if (ran.type === "failed" && ran.code === "sync_barrier_failed") return outcome;
          if (afterSync?.type === "failed") {
            return { ...outcome, afterFailure: rescanFailure("after", afterSync.message) };
          }
          // A git hold here or there is waited through by the flush below, within its deadline.
          if (afterSync !== undefined && afterSync.hold?.reason === "deletions") {
            syncWarnings = [
              ...syncWarnings,
              { type: "deletions-held", pending: afterSync.hold.pending },
            ];
            return outcome;
          }
          yield* setStatus("syncing");
          const afterFailure = yield* flushTarget("after");
          return afterFailure === null ? outcome : { ...outcome, afterFailure };
        });
        // Unsynced commands run side by side; on a synced folder they take turns, each with the
        // sync before and after it, so no command sees another's half-synced files.
        let entered = false;
        const section = Effect.suspend(() => {
          entered = true;
          return syncedRoot === undefined ? execute(entry, request, output) : withBarriers;
        });
        const outcome: RunOutcome =
          syncedRoot === undefined
            ? yield* section
            : yield* Effect.raceFirst(
                serial(`${deviceId}\n${syncedRoot}`, section),
                // Stopped while waiting its turn: nothing was sent, so nothing to cancel.
                Deferred.await(entry.abort).pipe(
                  Effect.flatMap((reason): Effect.Effect<RunOutcome> =>
                    entered ? Effect.never : Effect.succeed({ type: "aborted", reason }),
                  ),
                ),
              );
        entry.phase = "done";
        const finishedAt = yield* nowIso;
        const durationMs =
          outcome.type === "finished"
            ? outcome.report.durationMs
            : outcome.type === "barrier-failed"
              ? 0
              : (yield* Clock.currentTimeMillis) - started;
        const log = { executionId, bytes: output.logBytes, capped: output.capped };
        const environment = environmentFor(entry.card.resolvedCwd ?? "~");
        const outputFields = {
          outputTail: output.tail,
          truncated: output.truncated,
          durationMs,
          log,
        };
        const exited =
          outcome.type === "finished" && outcome.report.outcome.type === "exited"
            ? outcome.report.outcome
            : null;
        const failure: FwaiLocalExecFailure | null =
          outcome.type === "barrier-failed"
            ? outcome.failure
            : outcome.type === "finished" && exited !== null && outcome.afterFailure !== undefined
              ? {
                  ...outcome.afterFailure,
                  message: `The command exited with code ${exited.exitCode}. ${outcome.afterFailure.message}`,
                }
              : outcome.type === "offline"
                ? {
                    code: "offline",
                    message:
                      "The user's computer disconnected and did not reconnect before the command finished.",
                  }
                : outcome.type === "aborted"
                  ? withStale(abortFailure(outcome.reason), staleAfterStop)
                  : outcome.type === "timeout"
                    ? withStale(
                        { code: "timeout", message: `The command ran past ${timeoutMs} ms.` },
                        staleAfterStop,
                      )
                    : outcome.report.outcome.type === "failed"
                      ? withStale(
                          {
                            code: outcome.report.outcome.code,
                            ...(outcome.report.outcome.reason === undefined
                              ? {}
                              : { reason: outcome.report.outcome.reason }),
                            message: outcome.report.outcome.message,
                          },
                          outcome.afterFailure ?? null,
                        )
                      : null;
        entry.card = {
          ...entry.card,
          status: failure === null ? "succeeded" : "failed",
          exitCode: exited?.exitCode ?? null,
          failure,
          outputTail: output.cardTail,
          truncated: output.truncated || output.cardTail.length < output.tail.length,
          log,
          syncWarnings,
          finishedAt,
          durationMs,
        };
        yield* publish(entry.card);
        if (failure !== null || exited === null) {
          return yield* fail(failure ?? abortFailure("turn-ended"), {
            executionId,
            environment,
            ...(entry.card.startedAt === null ? {} : { output: outputFields }),
            ...(syncWarnings.length === 0 ? {} : { syncWarnings }),
            ...(syncEvents.length === 0 ? {} : { syncEvents }),
          });
        }
        return {
          executionId,
          environment,
          exitCode: exited.exitCode,
          signal: exited.signal,
          ...outputFields,
          syncWarnings,
          ...(syncEvents.length === 0 ? {} : { syncEvents }),
        } satisfies FwaiRunOnLocalResult;
      });

      return yield* body.pipe(
        // The provider gave up on the call (the turn stopped): end it for the card and the computer.
        Effect.onInterrupt(() =>
          Effect.gen(function* () {
            if (entry.phase === "approval") {
              yield* settleApproval(entry, { type: "aborted", reason: "turn-ended" });
            } else if (entry.phase === "running") {
              entry.phase = "done";
              yield* channel.cancel(deviceId, executionId);
              const at = yield* nowIso;
              entry.card = {
                ...entry.card,
                status: "failed",
                failure: abortFailure("turn-ended"),
                finishedAt: at,
              };
              yield* publish(entry.card);
            }
          }),
        ),
        Effect.ensuring(Effect.sync(() => live.delete(executionId))),
      );
    },
  );

  // A turn that ends takes its approvals and commands with it.
  yield* orchestrator.streamDomainEvents.pipe(
    Stream.runForEach((event) =>
      event.type === "run.updated" && ENDED_RUN.has(event.payload.status)
        ? Effect.forEach(
            [...live.values()].filter((entry) => entry.card.runId === event.payload.id),
            (entry) => abortExecution(entry, "turn-ended"),
            { discard: true },
          )
        : Effect.void,
    ),
    Effect.catchCause((cause) =>
      Effect.logWarning("local execution run watcher stopped", { cause }),
    ),
    Effect.forkScoped,
  );

  // ── Cards ───────────────────────────────────────────────────────────────────────────────────

  const listCards: LocalExecServiceShape["listCards"] = (threadId) =>
    Store.threadCards(sql, threadId).pipe(Effect.catch(unavailable));

  const subscribeCards: LocalExecServiceShape["subscribeCards"] = (threadId) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const subscription = yield* PubSub.subscribe(changes);
        const cards = yield* listCards(threadId);
        return Stream.concat(
          Stream.make({ type: "snapshot", cards } as const),
          Stream.fromSubscription(subscription).pipe(
            Stream.filter((card) => card.threadId === threadId),
            Stream.map((card) => ({ type: "upsert", card }) as const),
          ),
        );
      }),
    );

  const pendingApprovals: LocalExecServiceShape["pendingApprovals"] = Store.cardsWithStatus(sql, [
    "awaiting-approval",
  ]).pipe(Effect.catch(unavailable));

  const findCard = (executionId: FwaiLocalExecutionId) =>
    live.get(executionId) !== undefined
      ? Effect.succeed(live.get(executionId)!.card)
      : Store.getCard(sql, executionId).pipe(
          Effect.catch(unavailable),
          Effect.filterOrFail(
            (card): card is FwaiLocalExecCard => card !== undefined,
            () => rpcError("not_found", "No such local execution."),
          ),
        );

  const readLog: LocalExecServiceShape["readLog"] = Effect.fn("LocalExecService.readLog")(
    function* (input) {
      const card = yield* findCard(input.executionId);
      const offset = input.offset ?? 0;
      const limit = input.limitBytes ?? 256 * 1024;
      const bytes = yield* Store.readLogBytes(sql, input.executionId, offset, limit).pipe(
        Effect.catch(unavailable),
      );
      const whole = Store.utf8Prefix(bytes);
      const nextOffset = offset + whole.length;
      const total = card.log?.bytes ?? 0;
      return {
        executionId: input.executionId,
        offset,
        data: decoder.decode(whole),
        nextOffset,
        complete: card.finishedAt !== null && nextOffset >= total,
        capped: card.log?.capped ?? false,
      };
    },
  );

  const decide: LocalExecServiceShape["decide"] = Effect.fn("LocalExecService.decide")(
    function* (input) {
      const entry = live.get(input.executionId);
      if (entry === undefined) {
        yield* findCard(input.executionId);
        return yield* rpcError(
          "already_decided",
          "This command is no longer waiting for approval.",
        );
      }
      const settled = yield* settleApproval(
        entry,
        input.decision === "approve" ? { type: "approved" } : { type: "denied" },
      );
      if (!settled) {
        return yield* rpcError(
          "already_decided",
          "This command is no longer waiting for approval.",
        );
      }
      return entry.card;
    },
  );

  const abort: LocalExecServiceShape["abort"] = Effect.fn("LocalExecService.abort")(
    function* (input) {
      const entry = live.get(input.executionId);
      if (entry === undefined || entry.phase === "done") {
        yield* findCard(input.executionId);
        return yield* rpcError("not_running", "This command has already finished.");
      }
      yield* abortExecution(entry, "user-aborted");
      return entry.card;
    },
  );

  // ── Turn note ───────────────────────────────────────────────────────────────────────────────

  const turnTarget = Effect.fn("LocalExecService.turnTarget")(function* (
    thread: OrchestrationV2AppThread,
    run: OrchestrationV2Run | undefined,
  ) {
    const deviceId = run?.localTarget ?? (yield* rememberedTarget(thread));
    if (deviceId === undefined) {
      return {
        type: "none",
        anyOnline: (yield* channel.onlineDevices).some((device) => device.status.enabled),
      } satisfies TurnTarget;
    }
    const device = yield* channel.device(deviceId);
    if (Option.isNone(device)) return { type: "offline", deviceId } satisfies TurnTarget;
    return {
      type: "online",
      device: device.value,
      localRoot: resolveBase(yield* threadCwd(thread), device.value).localRoot,
    } satisfies TurnTarget;
  });

  const forTurn: LocalExecServiceShape["forTurn"] = Effect.fn("LocalExecService.forTurn")(
    function* (input) {
      if (!options.cloud) return null;
      const thread = yield* readThread(input.threadId);
      if (thread === null) return null;
      const run =
        input.runId === undefined ? undefined : yield* runById(input.threadId, input.runId);
      // Turns that may not run commands are not told about the owner's computers.
      if (ownerRefusal({ thread: { threadId: thread.id } }, run, thread) !== null) return null;
      const target = yield* turnTarget(thread, run);
      const key = turnTargetKey(target);
      if (!input.fresh && told.get(thread.id) === key) return null;
      return {
        text: renderTurnNote(target),
        commit: Effect.sync(() => {
          told.delete(thread.id);
          told.set(thread.id, key);
          if (told.size > MAX_REMEMBERED_THREADS) told.delete(told.keys().next().value!);
        }),
      };
    },
    (effect, input) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Failed to build the local computer note for a turn", {
            threadId: input.threadId,
            cause,
          }).pipe(Effect.as(null)),
        ),
      ),
  );

  return LocalExecService.of({
    runOnLocal,
    listCards,
    subscribeCards,
    pendingApprovals,
    readLog,
    decide,
    abort,
    forTurn,
  });
});

/** Set in every cloud environment container (infra/cloud-host), and nowhere else. */
export const isCloudEnvironment = Config.option(
  Config.NonEmptyString(FWAI_SYNC_WORKSPACE_ROOT_ENV),
).pipe(Config.map(Option.isSome));

/** The service, with its note in every turn's context. Needs LocalExecChannel. */
export const layer = Layer.effect(
  LocalExecService,
  Effect.gen(function* () {
    const service = yield* make({ cloud: yield* isCloudEnvironment.pipe(Effect.orDie) });
    yield* (yield* LinkTurnContext.LinkTurnContext).contribute({
      key: "fwai_local_exec",
      tag: "fwai_local_computer",
      provider: { forTurn: service.forTurn },
    });
    return service;
  }),
);
