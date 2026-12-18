import * as Schema from "effect/Schema";

import {
  EnvironmentId,
  IsoDateTime,
  NonNegativeInt,
  PositiveInt,
  RunId,
  ThreadId,
  TrimmedNonEmptyString,
} from "../baseSchemas.ts";
import {
  FwaiSyncBindingId,
  FwaiSyncConflict,
  FwaiSyncEvent,
  FwaiSyncHold,
  FwaiSyncPendingDeletions,
  FwaiSyncProblem,
} from "./sync.ts";

/**
 * Local execution: a cloud environment's agent runs a command on the owner's computer through
 * the local fwai server there, over that server's own connection to the environment. The first
 * version runs on macOS only; Windows and Linux values are defined now so later clients decode
 * the same wire.
 */

// Limits and defaults the cloud service and the computer's executor share.

/** `run_on_local` without `timeoutMs`; counted from approval, not from the request. */
export const FWAI_RUN_ON_LOCAL_DEFAULT_TIMEOUT_MS = 120_000;
export const FWAI_RUN_ON_LOCAL_MAX_TIMEOUT_MS = 1_800_000;
/** How long a command waits for the owner's approval; not part of `timeoutMs`. */
export const FWAI_LOCAL_EXEC_APPROVAL_TIMEOUT_MS = 600_000;
/** The output tail an agent gets back. */
export const FWAI_LOCAL_EXEC_OUTPUT_TAIL_MAX_CHARS = 30_000;
/** The full log the cloud keeps per execution; later output is dropped and the log marked. */
export const FWAI_LOCAL_EXEC_LOG_MAX_BYTES = 10 * 1024 * 1024;

const Command = TrimmedNonEmptyString.check(Schema.isMaxLength(65_536));
const PathString = TrimmedNonEmptyString.check(Schema.isMaxLength(4096));

/** A computer's stable id: a UUID its local server generates once and keeps. */
export const FwaiLocalDeviceId = TrimmedNonEmptyString.check(
  Schema.isPattern(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/),
).pipe(Schema.brand("FwaiLocalDeviceId"));
export type FwaiLocalDeviceId = typeof FwaiLocalDeviceId.Type;

export const FwaiLocalExecutionId = TrimmedNonEmptyString.check(Schema.isMaxLength(64)).pipe(
  Schema.brand("FwaiLocalExecutionId"),
);
export type FwaiLocalExecutionId = typeof FwaiLocalExecutionId.Type;

export const FwaiLocalPlatform = Schema.Literals(["macos", "windows", "linux"]);
export type FwaiLocalPlatform = typeof FwaiLocalPlatform.Type;

export const FwaiLocalArch = Schema.Literals(["arm64", "x64"]);
export type FwaiLocalArch = typeof FwaiLocalArch.Type;

/**
 * The shell commands run in. macOS and Linux use the user's login shell; Windows uses
 * `pwsh` (PowerShell 7) when present, else `powershell` (Windows PowerShell 5.1).
 */
export const FwaiLocalShell = Schema.Literals([
  "zsh",
  "bash",
  "fish",
  "sh",
  "pwsh",
  "powershell",
  "other",
]);
export type FwaiLocalShell = typeof FwaiLocalShell.Type;

/** What a computer says about itself; fixed while its local server runs. */
export const FwaiLocalDeviceInfo = Schema.Struct({
  deviceId: FwaiLocalDeviceId,
  /** The name of the computer's fwai local environment, shown wherever the device is. */
  name: TrimmedNonEmptyString.check(Schema.isMaxLength(256)),
  /**
   * The computer's fwai local environment, so a client that knows it shows the name it knows.
   * Older servers omit it.
   */
  environmentId: Schema.optional(EnvironmentId),
  platform: FwaiLocalPlatform,
  /** e.g. `15.2`, `10.0.26100`. */
  osVersion: TrimmedNonEmptyString.check(Schema.isMaxLength(64)),
  arch: FwaiLocalArch,
  shell: FwaiLocalShell,
  /** The fwai version of the local server. */
  appVersion: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(64))),
});
export type FwaiLocalDeviceInfo = typeof FwaiLocalDeviceInfo.Type;

/** What a client shows of a device it does not hold: its id and name. */
export const FwaiLocalDeviceRef = Schema.Struct({
  deviceId: FwaiLocalDeviceId,
  name: TrimmedNonEmptyString.check(Schema.isMaxLength(256)),
  /** The device's local environment, as in `FwaiLocalDeviceInfo`; older servers omit it. */
  environmentId: Schema.optional(EnvironmentId),
});
export type FwaiLocalDeviceRef = typeof FwaiLocalDeviceRef.Type;

/** A cloud folder this computer keeps in step with a local one (a sync binding). */
export const FwaiLocalSyncedFolder = Schema.Struct({
  bindingId: FwaiSyncBindingId,
  /** Absolute path in the cloud environment, e.g. `/home/me/workspace/app`. */
  remotePath: PathString,
  /** Absolute path on this computer, in its own format. */
  localPath: PathString,
});
export type FwaiLocalSyncedFolder = typeof FwaiLocalSyncedFolder.Type;

/** A computer's state that changes while it is connected; sent whole on each change. */
export const FwaiLocalDeviceStatus = Schema.Struct({
  /** "Allow cloud environments to run commands on this computer"; on by default. */
  enabled: Schema.Boolean,
  syncedFolders: Schema.Array(FwaiLocalSyncedFolder).check(Schema.isMaxLength(64)),
  /** The device's name now, after its local environment was renamed. Older servers omit it. */
  name: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(256))),
});
export type FwaiLocalDeviceStatus = typeof FwaiLocalDeviceStatus.Type;

// The tool.

/**
 * `cwd` is a path relative to the project's local root (the home directory when the computer
 * does not sync the project), `~`-relative, or absolute on that computer. It is not confined to
 * the project.
 */
export const FwaiRunOnLocalInput = Schema.Struct({
  command: Command,
  cwd: Schema.optional(PathString),
  timeoutMs: Schema.optional(
    PositiveInt.check(Schema.isLessThanOrEqualTo(FWAI_RUN_ON_LOCAL_MAX_TIMEOUT_MS)),
  ),
});
export type FwaiRunOnLocalInput = typeof FwaiRunOnLocalInput.Type;

export const FwaiLocalExecErrorCode = Schema.Literals([
  /** The target computer's local server is not connected; nothing is queued. */
  "offline",
  /** The target computer's switch is off. */
  "disabled_on_device",
  /** Neither the turn nor the thread names a computer. */
  "no_target",
  /** The computer's platform or mode (e.g. Windows in WSL only) cannot run commands yet. */
  "unsupported_platform",
  /** A collaborator, a group bot, or work they started asked; only the owner may. */
  "not_owner",
  /** The owner declined the approval. */
  "denied",
  /** The command ran past `timeoutMs`, or the approval was not answered in time. */
  "timeout",
  /** The owner stopped it, or the turn ended. */
  "aborted",
  /** The sync before or after the command did not complete; see `reason`. */
  "sync_barrier_failed",
  /** The computer could not start the command (missing cwd, no shell). */
  "spawn_failed",
]);
export type FwaiLocalExecErrorCode = typeof FwaiLocalExecErrorCode.Type;

/** What lies behind an error code, where one code covers several causes. */
export const FwaiLocalExecFailureReason = Schema.Literals([
  // sync_barrier_failed
  "git-local",
  "git-cloud",
  "sync-paused",
  "sync-not-connected",
  "barrier-timeout",
  "barrier-error",
  // timeout
  "approval-expired",
  // aborted
  "user-aborted",
  "turn-ended",
  "environment-restarted",
  // unsupported_platform
  "wsl-only",
]);
export type FwaiLocalExecFailureReason = typeof FwaiLocalExecFailureReason.Type;

export const FwaiLocalExecFailure = Schema.Struct({
  code: FwaiLocalExecErrorCode,
  reason: Schema.optional(FwaiLocalExecFailureReason),
  message: Schema.String,
});
export type FwaiLocalExecFailure = typeof FwaiLocalExecFailure.Type;

/**
 * The environment line an agent's result starts with, e.g.
 * `[macOS 15.2 arm64 · zsh · cwd=packages/web]`, or with `unsynced` when the computer does not
 * sync the thread's folder (cloud files are not there, relative paths start at home).
 */
export const FwaiLocalExecEnvironment = Schema.Struct({
  device: FwaiLocalDeviceRef,
  platform: FwaiLocalPlatform,
  osVersion: Schema.String,
  arch: FwaiLocalArch,
  shell: FwaiLocalShell,
  /** The directory the command ran in, absolute on the computer. */
  cwd: Schema.String,
  unsynced: Schema.Boolean,
});
export type FwaiLocalExecEnvironment = typeof FwaiLocalExecEnvironment.Type;

/** Where the full output lives: in the cloud, readable after the computer goes away. */
export const FwaiLocalExecLogRef = Schema.Struct({
  executionId: FwaiLocalExecutionId,
  bytes: NonNegativeInt,
  /** The log reached `FWAI_LOCAL_EXEC_LOG_MAX_BYTES` and later output was dropped. */
  capped: Schema.Boolean,
});
export type FwaiLocalExecLogRef = typeof FwaiLocalExecLogRef.Type;

/** What the sync around a command reported; the agent is told, nothing is forced. */
export const FwaiLocalExecSyncWarning = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("conflicts"),
    phase: Schema.Literals(["before", "after"]),
    conflicts: Schema.Array(FwaiSyncConflict).check(Schema.isMaxLength(200)),
  }),
  /** The command deleted more than the guard allows; sync is paused until the owner decides. */
  Schema.Struct({ type: Schema.Literal("deletions-held"), pending: FwaiSyncPendingDeletions }),
  Schema.Struct({
    type: Schema.Literal("problems"),
    problems: Schema.Array(FwaiSyncProblem).check(Schema.isMaxLength(200)),
  }),
]);
export type FwaiLocalExecSyncWarning = typeof FwaiLocalExecSyncWarning.Type;

const SyncEventFields = {
  /** Conflicts sync settled around the command, newest last. */
  syncEvents: Schema.optional(Schema.Array(FwaiSyncEvent).check(Schema.isMaxLength(200))),
} as const;

const OutputFields = {
  /** The last `FWAI_LOCAL_EXEC_OUTPUT_TAIL_MAX_CHARS` of stdout and stderr, interleaved. */
  outputTail: Schema.String,
  truncated: Schema.Boolean,
  durationMs: NonNegativeInt,
  log: FwaiLocalExecLogRef,
} as const;

/** A command that ran to its exit, whatever its exit code. */
export const FwaiRunOnLocalResult = Schema.Struct({
  executionId: FwaiLocalExecutionId,
  environment: FwaiLocalExecEnvironment,
  exitCode: Schema.Int,
  /** The signal that ended it on macOS or Linux, e.g. `SIGSEGV`. */
  signal: Schema.NullOr(Schema.String),
  ...OutputFields,
  syncWarnings: Schema.Array(FwaiLocalExecSyncWarning),
  ...SyncEventFields,
});
export type FwaiRunOnLocalResult = typeof FwaiRunOnLocalResult.Type;

/** A command that did not run, or did not run to its exit; `output` once it had started. */
export class FwaiRunOnLocalError extends Schema.TaggedError<FwaiRunOnLocalError>()(
  "FwaiRunOnLocalError",
  {
    ...FwaiLocalExecFailure.fields,
    executionId: Schema.optional(FwaiLocalExecutionId),
    environment: Schema.optional(FwaiLocalExecEnvironment),
    output: Schema.optional(Schema.Struct(OutputFields)),
    syncWarnings: Schema.optional(Schema.Array(FwaiLocalExecSyncWarning)),
    ...SyncEventFields,
  },
) {}

// The channel: the local server opens `fwai.localExec.serve` on its cloud environment, receives
// requests and cancellations on it, and answers with `fwai.localExec.report`. State changes go
// up through `fwai.localExec.updateStatus` so a running command never sees the stream drop.

export const FwaiLocalExecServeInput = Schema.Struct({
  device: FwaiLocalDeviceInfo,
  status: FwaiLocalDeviceStatus,
  /**
   * Executions still running here from an earlier link (re-attached by id), so the cloud keeps
   * waiting for them. A computer that sends it keeps its commands running for a grace period
   * after a drop; one that leaves it out ended them, and the cloud fails them at once.
   */
  executions: Schema.optional(Schema.Array(FwaiLocalExecutionId)),
});
export type FwaiLocalExecServeInput = typeof FwaiLocalExecServeInput.Type;

/** Where a command's relative `cwd` starts: a synced folder (and a path in it), or home. */
export const FwaiLocalExecBase = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("binding"),
    bindingId: FwaiSyncBindingId,
    /** `/`-separated path inside the folder, "" for its root: the thread's cwd there. */
    subPath: Schema.String.check(Schema.isMaxLength(4096)),
  }),
  Schema.Struct({ type: Schema.Literal("home") }),
]);
export type FwaiLocalExecBase = typeof FwaiLocalExecBase.Type;

export const FwaiLocalExecRequest = Schema.Struct({
  executionId: FwaiLocalExecutionId,
  threadId: ThreadId,
  runId: RunId,
  command: Command,
  /** As the agent gave it; resolved on the computer against `base`. */
  cwd: Schema.optional(PathString),
  base: FwaiLocalExecBase,
  /** Resolved: the agent's, or the default. */
  timeoutMs: PositiveInt.check(Schema.isLessThanOrEqualTo(FWAI_RUN_ON_LOCAL_MAX_TIMEOUT_MS)),
});
export type FwaiLocalExecRequest = typeof FwaiLocalExecRequest.Type;

/** What the cloud pushes down `fwai.localExec.serve`. */
export const FwaiLocalExecServerMessage = Schema.Union([
  Schema.Struct({ type: Schema.Literal("execute"), request: FwaiLocalExecRequest }),
  /** Kill the command's whole process tree; the computer still reports `finished`. */
  Schema.Struct({ type: Schema.Literal("cancel"), executionId: FwaiLocalExecutionId }),
]);
export type FwaiLocalExecServerMessage = typeof FwaiLocalExecServerMessage.Type;

export const FwaiLocalExecOutputStream = Schema.Literals(["stdout", "stderr"]);
export type FwaiLocalExecOutputStream = typeof FwaiLocalExecOutputStream.Type;

/** Failures the computer itself reports; the others are the cloud's to decide. */
export const FwaiLocalExecDeviceErrorCode = Schema.Literals([
  "disabled_on_device",
  "unsupported_platform",
  "not_owner",
  "timeout",
  "aborted",
  "spawn_failed",
  /** Re-reading the synced folder before the command failed, or sync was held; nothing ran. */
  "sync_barrier_failed",
]);
export type FwaiLocalExecDeviceErrorCode = typeof FwaiLocalExecDeviceErrorCode.Type;

/** What the computer sends back for an execution, in order; `seq` counts per execution. */
export const FwaiLocalExecReport = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("started"),
    executionId: FwaiLocalExecutionId,
    /** The resolved directory, absolute on the computer. */
    cwd: Schema.String,
    startedAt: IsoDateTime,
  }),
  /** Output, batched about every 100 ms. */
  Schema.Struct({
    type: Schema.Literal("output"),
    executionId: FwaiLocalExecutionId,
    seq: NonNegativeInt,
    stream: FwaiLocalExecOutputStream,
    data: Schema.String.check(Schema.isMaxLength(262_144)),
  }),
  Schema.Struct({
    type: Schema.Literal("finished"),
    executionId: FwaiLocalExecutionId,
    outcome: Schema.Union([
      Schema.Struct({
        type: Schema.Literal("exited"),
        exitCode: Schema.Int,
        signal: Schema.NullOr(Schema.String),
      }),
      Schema.Struct({
        type: Schema.Literal("failed"),
        code: FwaiLocalExecDeviceErrorCode,
        reason: Schema.optional(FwaiLocalExecFailureReason),
        message: Schema.String,
      }),
    ]),
    durationMs: NonNegativeInt,
    /**
     * On a synced folder, once the command ran: the folder re-read and its deletions judged by
     * mass-delete protection, and the hold that left, before the cloud flushes it back.
     */
    afterSync: Schema.optional(
      Schema.Union([
        Schema.Struct({ type: Schema.Literal("checked"), hold: Schema.NullOr(FwaiSyncHold) }),
        Schema.Struct({ type: Schema.Literal("failed"), message: Schema.String }),
      ]),
    ),
  }),
]);
export type FwaiLocalExecReport = typeof FwaiLocalExecReport.Type;

// Cards and approvals: fwai's own records, kept in the cloud, not upstream's approval or turn
// item shapes. A card follows one execution from the request to its end.

export const FwaiLocalExecStatus = Schema.Literals([
  "awaiting-approval",
  /** The sync before or after the command. */
  "syncing",
  "running",
  "succeeded",
  "failed",
]);
export type FwaiLocalExecStatus = typeof FwaiLocalExecStatus.Type;

export const FwaiLocalExecApprovalStatus = Schema.Literals([
  "pending",
  "approved",
  "denied",
  "expired",
  /** The turn ended or the environment restarted while it waited. */
  "cancelled",
]);
export type FwaiLocalExecApprovalStatus = typeof FwaiLocalExecApprovalStatus.Type;

/** Present on a card whose thread's mode asks before each command (all but full-access). */
export const FwaiLocalExecApproval = Schema.Struct({
  status: FwaiLocalExecApprovalStatus,
  requestedAt: IsoDateTime,
  /** `requestedAt` plus `FWAI_LOCAL_EXEC_APPROVAL_TIMEOUT_MS`. */
  expiresAt: IsoDateTime,
  decidedAt: Schema.NullOr(IsoDateTime),
});
export type FwaiLocalExecApproval = typeof FwaiLocalExecApproval.Type;

export const FwaiLocalExecCard = Schema.Struct({
  executionId: FwaiLocalExecutionId,
  threadId: ThreadId,
  runId: RunId,
  device: FwaiLocalDeviceRef,
  command: Command,
  /** As the agent gave it. */
  cwd: Schema.NullOr(PathString),
  /** The directory it ran in, once the computer reported it. */
  resolvedCwd: Schema.NullOr(Schema.String),
  /** The computer does not sync this thread's folder; the approval says so. */
  unsynced: Schema.Boolean,
  status: FwaiLocalExecStatus,
  approval: Schema.NullOr(FwaiLocalExecApproval),
  exitCode: Schema.NullOr(Schema.Int),
  failure: Schema.NullOr(FwaiLocalExecFailure),
  outputTail: Schema.String,
  truncated: Schema.Boolean,
  log: Schema.NullOr(FwaiLocalExecLogRef),
  syncWarnings: Schema.Array(FwaiLocalExecSyncWarning),
  createdAt: IsoDateTime,
  startedAt: Schema.NullOr(IsoDateTime),
  finishedAt: Schema.NullOr(IsoDateTime),
  durationMs: Schema.NullOr(NonNegativeInt),
});
export type FwaiLocalExecCard = typeof FwaiLocalExecCard.Type;

export const FwaiLocalExecThreadInput = Schema.Struct({ threadId: ThreadId });
export type FwaiLocalExecThreadInput = typeof FwaiLocalExecThreadInput.Type;

export const FwaiLocalExecIdInput = Schema.Struct({ executionId: FwaiLocalExecutionId });
export type FwaiLocalExecIdInput = typeof FwaiLocalExecIdInput.Type;

/** The thread's cards at subscription time, then each card as it changes. */
export const FwaiLocalExecCardEvent = Schema.Union([
  Schema.Struct({ type: Schema.Literal("snapshot"), cards: Schema.Array(FwaiLocalExecCard) }),
  Schema.Struct({ type: Schema.Literal("upsert"), card: FwaiLocalExecCard }),
]);
export type FwaiLocalExecCardEvent = typeof FwaiLocalExecCardEvent.Type;

export const FwaiLocalExecDecideInput = Schema.Struct({
  executionId: FwaiLocalExecutionId,
  decision: Schema.Literals(["approve", "deny"]),
});
export type FwaiLocalExecDecideInput = typeof FwaiLocalExecDecideInput.Type;

export const FwaiLocalExecLogReadInput = Schema.Struct({
  executionId: FwaiLocalExecutionId,
  /** Byte offset; 0 when absent. */
  offset: Schema.optional(NonNegativeInt),
  limitBytes: Schema.optional(PositiveInt.check(Schema.isLessThanOrEqualTo(1024 * 1024))),
});
export type FwaiLocalExecLogReadInput = typeof FwaiLocalExecLogReadInput.Type;

export const FwaiLocalExecLogChunk = Schema.Struct({
  executionId: FwaiLocalExecutionId,
  offset: NonNegativeInt,
  data: Schema.String,
  nextOffset: NonNegativeInt,
  /** The execution has finished and nothing lies past `nextOffset`. */
  complete: Schema.Boolean,
  capped: Schema.Boolean,
});
export type FwaiLocalExecLogChunk = typeof FwaiLocalExecLogChunk.Type;

// Devices the cloud knows: online now, or seen before (kept, so "none online" differs from
// "never installed" and a thread's remembered computer keeps its name).

export const FwaiKnownLocalDevice = Schema.Struct({
  ...FwaiLocalDeviceInfo.fields,
  online: Schema.Boolean,
  /** As last reported. */
  status: FwaiLocalDeviceStatus,
  firstSeenAt: IsoDateTime,
  /** Now while online. */
  lastSeenAt: IsoDateTime,
});
export type FwaiKnownLocalDevice = typeof FwaiKnownLocalDevice.Type;

export const FwaiLocalDevicesSnapshot = Schema.Struct({
  devices: Schema.Array(FwaiKnownLocalDevice),
  /**
   * The environment is a cloud environment, whose turns run local commands on these computers;
   * clients show where they run only there. Older servers omit it.
   */
  cloud: Schema.optional(Schema.Boolean),
});
export type FwaiLocalDevicesSnapshot = typeof FwaiLocalDevicesSnapshot.Type;

// The local server's own view, for the desktop UI on the same computer.

export const FwaiLocalCloudConnectionStatus = Schema.Literals([
  "connected",
  "connecting",
  "disconnected",
]);
export type FwaiLocalCloudConnectionStatus = typeof FwaiLocalCloudConnectionStatus.Type;

/** Why the local server is not connected to its cloud environment. */
export const FwaiLocalCloudDisconnectReason = Schema.Literals([
  "gateway-routing-off",
  "signed-out",
  "no-cloud-environment",
  "awaiting-device-approval",
  "network",
  "error",
]);
export type FwaiLocalCloudDisconnectReason = typeof FwaiLocalCloudDisconnectReason.Type;

export const FwaiLocalCloudConnection = Schema.Struct({
  status: FwaiLocalCloudConnectionStatus,
  environmentId: Schema.NullOr(EnvironmentId),
  reason: Schema.NullOr(FwaiLocalCloudDisconnectReason),
  message: Schema.NullOr(Schema.String),
  since: IsoDateTime,
});
export type FwaiLocalCloudConnection = typeof FwaiLocalCloudConnection.Type;

export const FwaiLocalDeviceState = Schema.Struct({
  device: FwaiLocalDeviceInfo,
  status: FwaiLocalDeviceStatus,
  connection: FwaiLocalCloudConnection,
  /**
   * The local server's DPoP key thumbprint (RFC 7638), so this desktop's UI approves exactly
   * that pending device in the cloud environment and no other.
   */
  proofKeyThumbprint: Schema.NullOr(TrimmedNonEmptyString),
  /** Executions running now, for the desktop's "running" notice. */
  runningExecutions: NonNegativeInt,
});
export type FwaiLocalDeviceState = typeof FwaiLocalDeviceState.Type;

export const FwaiLocalDeviceSetEnabledInput = Schema.Struct({ enabled: Schema.Boolean });
export type FwaiLocalDeviceSetEnabledInput = typeof FwaiLocalDeviceSetEnabledInput.Type;

/** One line of the local audit log; written by the computer, never by the cloud. */
export const FwaiLocalExecAuditEntry = Schema.Struct({
  at: IsoDateTime,
  executionId: FwaiLocalExecutionId,
  /** The cloud environment that sent the command. */
  environmentId: EnvironmentId,
  threadId: ThreadId,
  command: Schema.String,
  cwd: Schema.String,
  exitCode: Schema.NullOr(Schema.Int),
  failure: Schema.NullOr(FwaiLocalExecDeviceErrorCode),
  durationMs: Schema.NullOr(NonNegativeInt),
});
export type FwaiLocalExecAuditEntry = typeof FwaiLocalExecAuditEntry.Type;

export const FwaiLocalExecAuditListInput = Schema.Struct({
  limit: Schema.optional(PositiveInt.check(Schema.isLessThanOrEqualTo(1000))),
  /** Entries before this time, for paging back. */
  before: Schema.optional(IsoDateTime),
});
export type FwaiLocalExecAuditListInput = typeof FwaiLocalExecAuditListInput.Type;

export const FwaiLocalExecAuditListResult = Schema.Struct({
  /** Newest first. */
  entries: Schema.Array(FwaiLocalExecAuditEntry),
  /** The log file, for "Open log file". */
  path: Schema.String,
});
export type FwaiLocalExecAuditListResult = typeof FwaiLocalExecAuditListResult.Type;

export const FwaiLocalExecRpcErrorCode = Schema.Literals([
  "not_found",
  "not_owner",
  /** The approval was already answered, expired or cancelled. */
  "already_decided",
  "not_running",
  "unavailable",
]);
export type FwaiLocalExecRpcErrorCode = typeof FwaiLocalExecRpcErrorCode.Type;

export class FwaiLocalExecRpcError extends Schema.TaggedError<FwaiLocalExecRpcError>()(
  "FwaiLocalExecRpcError",
  { code: FwaiLocalExecRpcErrorCode, message: Schema.String },
) {}

// Fields fwai adds to upstream's orchestration structures, one spread each
// (`./orchestrationV2.ts`).

/** A run's computer: where its `run_on_local` commands go. Delegated children inherit it. */
export const FwaiLocalExecRunFields = {
  localTarget: Schema.optional(FwaiLocalDeviceId),
} as const;

/** The computer a thread remembers for turns no one sent from a desktop (null: none). */
export const FwaiLocalExecAppThreadFields = {
  fwaiLocalTarget: Schema.optional(Schema.NullOr(FwaiLocalDeviceId)),
} as const;

/** The computer the message's turn runs commands on: the sending desktop, or the one picked. */
export const FwaiLocalExecMessageDispatchFields = {
  localTarget: Schema.optional(FwaiLocalDeviceId),
} as const;

export const FwaiLocalExecThreadMetadataUpdateFields = {
  /** Set (id) or forget (null) the computer the thread remembers. */
  fwaiLocalTarget: Schema.optional(Schema.NullOr(FwaiLocalDeviceId)),
  /** Set by the server only: the computer the `continuation` message's run keeps. */
  continuationLocalTarget: Schema.optional(FwaiLocalDeviceId),
} as const;
