import * as Schema from "effect/Schema";

import {
  EnvironmentId,
  IsoDateTime,
  NonNegativeInt,
  TrimmedNonEmptyString,
} from "../baseSchemas.ts";

/**
 * Cloud sync (dobig/fwai_code#366): the desktop's Mutagen daemon reaches a hosted environment's
 * `mutagen-agent` over this WebSocket instead of ssh. Binary frames carry the agent's stdin and
 * stdout; text frames carry the JSON control messages below. The protocol is written up in
 * `apps/server/src/fwai/sync/README.md`.
 */
export const FWAI_SYNC_AGENT_PATH = "/api/fwai/sync/agent";

/** The only agent subcommand the endpoint runs: the remote end of a sync session. */
export const FwaiSyncAgentCommand = Schema.Literals(["synchronizer"]);
export type FwaiSyncAgentCommand = typeof FwaiSyncAgentCommand.Type;

/** Mutagen's `--log-level` names. */
export const FwaiSyncAgentLogLevel = Schema.Literals([
  "disabled",
  "error",
  "warn",
  "info",
  "debug",
  "trace",
]);
export type FwaiSyncAgentLogLevel = typeof FwaiSyncAgentLogLevel.Type;

export const FwaiSyncAgentQuery = Schema.Struct({
  /** The client's Mutagen version (`mutagen version`); must match the agent's major.minor.patch. */
  mutagenVersion: Schema.String.check(Schema.isPattern(/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/)),
  command: FwaiSyncAgentCommand,
  logLevel: Schema.optional(FwaiSyncAgentLogLevel),
});
export type FwaiSyncAgentQuery = typeof FwaiSyncAgentQuery.Type;

export const FwaiSyncAgentErrorCode = Schema.Literals([
  "invalid_request",
  "version_mismatch",
  "too_many_agents",
  "agent_unavailable",
  "idle_timeout",
  /** A git command is running in a synced repository; retry once it ends. */
  "git_busy",
]);
export type FwaiSyncAgentErrorCode = typeof FwaiSyncAgentErrorCode.Type;

/** WebSocket close code sent with each error; 1000 closes after the agent exited. */
export const FWAI_SYNC_AGENT_CLOSE_CODES = {
  invalid_request: 4400,
  idle_timeout: 4408,
  version_mismatch: 4409,
  too_many_agents: 4429,
  git_busy: 4423,
  agent_unavailable: 4503,
} as const satisfies Record<FwaiSyncAgentErrorCode, number>;

/** Agents one environment session may run at once. */
export const FWAI_SYNC_AGENT_MAX_PER_SESSION = 8;
/** The server pings after this much silence from its side; the client answers with `pong`. */
export const FWAI_SYNC_AGENT_PING_INTERVAL_MS = 10_000;
/** Either side treats this much silence from the other as a dead link. */
export const FWAI_SYNC_AGENT_IDLE_TIMEOUT_MS = 25_000;

export const FwaiSyncAgentServerMessage = Schema.Union([
  Schema.Struct({ type: Schema.Literal("stderr"), data: Schema.String }),
  Schema.Struct({
    type: Schema.Literal("exit"),
    code: Schema.NullOr(Schema.Number),
    signal: Schema.NullOr(Schema.String),
  }),
  Schema.Struct({
    type: Schema.Literal("error"),
    code: FwaiSyncAgentErrorCode,
    message: Schema.String,
  }),
  Schema.Struct({ type: Schema.Literal("ping") }),
]);
export type FwaiSyncAgentServerMessage = typeof FwaiSyncAgentServerMessage.Type;

export const FwaiSyncAgentClientMessage = Schema.Union([
  /** The client's stdin ended; the agent's stdin is closed. */
  Schema.Struct({ type: Schema.Literal("eof") }),
  Schema.Struct({ type: Schema.Literal("pong") }),
]);
export type FwaiSyncAgentClientMessage = typeof FwaiSyncAgentClientMessage.Type;

// The desktop's side of cloud sync: a local folder kept in step with a folder in a cloud
// environment by the desktop's Mutagen daemon, over the socket above.

/** Directory names skipped by default, at any depth (Mutagen matches a bare name everywhere). */
export const FWAI_SYNC_DEFAULT_IGNORES: ReadonlyArray<string> = [
  "node_modules",
  ".venv",
  "venv",
  "__pycache__",
  ".pytest_cache",
  ".mypy_cache",
  ".ruff_cache",
  ".tox",
  ".gradle",
  ".next",
  ".nuxt",
  ".turbo",
  ".parcel-cache",
  ".cache",
  "dist",
  "build",
  "out",
  "target",
  "coverage",
  ".DS_Store",
];

export const FwaiSyncBindingId = TrimmedNonEmptyString.check(Schema.isPattern(/^[a-z0-9]{8,32}$/));
export type FwaiSyncBindingId = typeof FwaiSyncBindingId.Type;

const AbsolutePath = TrimmedNonEmptyString.check(Schema.isMaxLength(4096));
const IgnorePattern = TrimmedNonEmptyString.check(Schema.isMaxLength(512));

/** A local folder kept in step with a folder in a cloud environment. Persisted by the desktop. */
export const FwaiSyncBinding = Schema.Struct({
  id: FwaiSyncBindingId,
  localPath: AbsolutePath,
  environmentId: EnvironmentId,
  /** The cloud project the folder belongs to, when one is known (set by the UI). */
  remoteProjectId: Schema.optional(TrimmedNonEmptyString),
  /** Absolute path inside the environment, e.g. `/workspace/my-app`. */
  remotePath: AbsolutePath,
  /** Mutagen ignore patterns; the defaults are written in at creation so they can be edited. */
  ignores: Schema.Array(IgnorePattern),
  /** Upload ceiling for this binding's transport, in bytes per second; null for none. */
  uploadLimitBytesPerSecond: Schema.NullOr(NonNegativeInt),
  paused: Schema.Boolean,
  createdAt: IsoDateTime,
  /** When the first full cycle finished; until then progress counts as the initial upload. */
  initialSyncedAt: Schema.NullOr(IsoDateTime),
  /** Mass-delete protection; the defaults apply when absent. */
  deletionGuard: Schema.optional(Schema.suspend(() => FwaiSyncDeletionGuard)),
});
export type FwaiSyncBinding = typeof FwaiSyncBinding.Type;

export const FwaiSyncBindingCreateInput = Schema.Struct({
  localPath: AbsolutePath,
  environmentId: EnvironmentId,
  remoteProjectId: Schema.optional(TrimmedNonEmptyString),
  remotePath: AbsolutePath,
  /** Replaces the default ignores when given. */
  ignores: Schema.optional(Schema.Array(IgnorePattern)),
  uploadLimitBytesPerSecond: Schema.optional(Schema.NullOr(NonNegativeInt)),
});
export type FwaiSyncBindingCreateInput = typeof FwaiSyncBindingCreateInput.Type;

/**
 * `synced` means watching with nothing Mutagen knows to be pending; `reconnecting` means a side is
 * not connected; `paused` covers the user and guards such as mass-delete protection; `error`
 * carries `lastError`; `unavailable` means this desktop cannot sync at all.
 */
export const FwaiSyncState = Schema.Literals([
  "starting",
  "initial-upload",
  "syncing",
  "synced",
  "reconnecting",
  "paused",
  "error",
  "unavailable",
]);
export type FwaiSyncState = typeof FwaiSyncState.Type;

export const FwaiSyncSide = Schema.Literals(["local", "cloud"]);
export type FwaiSyncSide = typeof FwaiSyncSide.Type;

export const FwaiSyncConflictChange = Schema.Struct({
  path: Schema.String,
  /** Mutagen's entry kind after the change, or null when the change deleted it. */
  kind: Schema.NullOr(Schema.String),
});

/** Both sides changed `root` since the last sync; two-way-safe keeps both and waits. */
export const FwaiSyncConflict = Schema.Struct({
  root: Schema.String,
  localChanges: Schema.Array(FwaiSyncConflictChange),
  cloudChanges: Schema.Array(FwaiSyncConflictChange),
});
export type FwaiSyncConflict = typeof FwaiSyncConflict.Type;

/** A path one side could not scan or write, e.g. a case clash or an absolute symlink. */
export const FwaiSyncProblem = Schema.Struct({
  side: FwaiSyncSide,
  path: Schema.String,
  /** Mutagen's own text. */
  error: Schema.String,
  /** What went wrong, for the UI's wording. */
  kind: Schema.optional(Schema.suspend(() => FwaiSyncProblemKind)),
  /** A readable sentence; `error` stays for diagnostics. */
  message: Schema.optional(Schema.String),
});
export type FwaiSyncProblem = typeof FwaiSyncProblem.Type;

export const FwaiSyncInitialUpload = Schema.Struct({
  receivedFiles: NonNegativeInt,
  expectedFiles: NonNegativeInt,
  receivedBytes: NonNegativeInt,
  /** The local tree's total file size; an upper bound, as unchanged files are not sent. */
  totalBytes: Schema.NullOr(NonNegativeInt),
});
export type FwaiSyncInitialUpload = typeof FwaiSyncInitialUpload.Type;

export const FwaiSyncBindingStatus = Schema.Struct({
  bindingId: FwaiSyncBindingId,
  state: FwaiSyncState,
  /** Mutagen's own status string (`watching`, `staging-beta`, …), for diagnostics. */
  engineStatus: Schema.NullOr(Schema.String),
  localConnected: Schema.Boolean,
  cloudConnected: Schema.Boolean,
  /**
   * Files Mutagen is staging in the current cycle, or 0 when watching. Null when unknown: local
   * edits not yet scanned are not counted, so this is never a live "unsynced" count.
   */
  pendingFiles: Schema.NullOr(NonNegativeInt),
  initialUpload: Schema.NullOr(FwaiSyncInitialUpload),
  conflicts: Schema.Array(FwaiSyncConflict),
  problems: Schema.Array(FwaiSyncProblem),
  lastError: Schema.NullOr(Schema.String),
  successfulCycles: NonNegativeInt,
  updatedAt: IsoDateTime,
  /** Why sync is held without the user pausing it; absent or null when it is not. */
  hold: Schema.optional(Schema.NullOr(Schema.suspend(() => FwaiSyncHold))),
});
export type FwaiSyncBindingStatus = typeof FwaiSyncBindingStatus.Type;

export const FwaiSyncBindingView = Schema.Struct({
  binding: FwaiSyncBinding,
  status: FwaiSyncBindingStatus,
});
export type FwaiSyncBindingView = typeof FwaiSyncBindingView.Type;

export const FwaiSyncFlushResult = Schema.Struct({
  bindingId: FwaiSyncBindingId,
  /** False when the session was not connected, so nothing could be flushed. */
  flushed: Schema.Boolean,
  status: FwaiSyncBindingStatus,
  /** Safety events since this binding's previous flush, for the agent's turn. */
  events: Schema.optional(Schema.Array(Schema.suspend(() => FwaiSyncEvent))),
});
export type FwaiSyncFlushResult = typeof FwaiSyncFlushResult.Type;

export const FwaiSyncBindingIdInput = Schema.Struct({ bindingId: FwaiSyncBindingId });

export const FwaiSyncUploadLimitInput = Schema.Struct({
  bindingId: FwaiSyncBindingId,
  bytesPerSecond: Schema.NullOr(NonNegativeInt),
});

export interface FwaiSyncAgentAccessRequest {
  readonly requestId: string;
  readonly environmentId: EnvironmentId;
}

export const FwaiSyncAgentAccessResolutionInput = Schema.Struct({
  requestId: Schema.String,
  /** The environment's sync agent WebSocket URL with a ticket, or null when unreachable. */
  url: Schema.NullOr(Schema.String),
});

/**
 * The desktop bridge for cloud sync. Statuses push on every change; `flush` forces a cycle on
 * both sides and waits for it, which an agent turn uses as a barrier.
 */
export interface FwaiSyncDesktopBridge {
  /**
   * The local fwai server runs sync (`fwai.localSync.*`) and this bridge only picks folders;
   * absent on desktops from before the move.
   */
  readonly runsInServer?: () => boolean;
  readonly listBindings: () => Promise<ReadonlyArray<FwaiSyncBindingView>>;
  readonly createBinding: (input: FwaiSyncBindingCreateInput) => Promise<FwaiSyncBindingView>;
  readonly pauseBinding: (bindingId: string) => Promise<void>;
  readonly resumeBinding: (bindingId: string) => Promise<void>;
  /** Stops syncing and forgets the binding; neither folder is touched. */
  readonly removeBinding: (bindingId: string) => Promise<void>;
  readonly flush: (bindingId: string) => Promise<FwaiSyncFlushResult>;
  readonly setUploadLimit: (bindingId: string, bytesPerSecond: number | null) => Promise<void>;
  readonly onStatus: (listener: (status: FwaiSyncBindingStatus) => void) => () => void;
  /** Fires after a binding is created, changed or removed. */
  readonly onBindingsChanged: (listener: () => void) => () => void;
  /** Main asks for an environment's sync agent URL once per connection Mutagen opens. */
  readonly onAgentAccessRequest: (
    listener: (request: FwaiSyncAgentAccessRequest) => void,
  ) => () => void;
  readonly resolveAgentAccess: (requestId: string, url: string | null) => Promise<void>;
  /** Lets held deletions reach the cloud and resumes sync. */
  readonly confirmDeletions: (bindingId: string) => Promise<void>;
  /** Brings the held deletions back from the cloud and resumes sync. */
  readonly discardDeletions: (bindingId: string) => Promise<void>;
  readonly setDeletionGuard: (
    bindingId: string,
    guard: FwaiSyncDeletionGuard | null,
  ) => Promise<void>;
  /** Recent safety events, newest last; all bindings when `bindingId` is omitted. */
  readonly listEvents: (bindingId?: string) => Promise<ReadonlyArray<FwaiSyncEvent>>;
  readonly onEvent: (listener: (event: FwaiSyncEvent) => void) => () => void;
}

// The cloud side of a binding: the desktop registers its bindings with the environment
// so a turn there can ask it to flush first, and know a folder is synced while it is offline.

/** What the environment keeps of a desktop's binding. */
export const FwaiSyncBindingRegistration = Schema.Struct({
  bindingId: FwaiSyncBindingId,
  remotePath: AbsolutePath,
  remoteProjectId: Schema.optional(TrimmedNonEmptyString),
  ignores: Schema.Array(IgnorePattern).check(Schema.isMaxLength(256)),
});
export type FwaiSyncBindingRegistration = typeof FwaiSyncBindingRegistration.Type;

/** A local fwai server's stable computer id (`FwaiLocalDeviceId`), repeated here to avoid a cycle. */
const SyncDeviceId = TrimmedNonEmptyString.check(
  Schema.isPattern(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/),
);

/**
 * Opens a desktop's flush channel. `bindings` is every binding this desktop holds for the
 * environment. With `deviceId` (a local fwai server) they replace what that computer registered
 * before, whatever its session; without it (the desktop window), what the same session did.
 */
export const FwaiSyncServeInput = Schema.Struct({
  bindings: Schema.Array(FwaiSyncBindingRegistration).check(Schema.isMaxLength(64)),
  deviceId: Schema.optional(SyncDeviceId),
});
export type FwaiSyncServeInput = typeof FwaiSyncServeInput.Type;

/** The environment asks the desktop to flush a binding; answered with `fwai.sync.reportFlush`. */
export const FwaiSyncFlushRequest = Schema.Struct({
  requestId: TrimmedNonEmptyString,
  bindingId: FwaiSyncBindingId,
  /**
   * How long the environment waits for the answer. The computer waits through reconnects and
   * git holds and settles conflicts within it; absent from older environments (5 s then).
   */
  timeoutMs: Schema.optional(NonNegativeInt),
  /**
   * The flush after a `run_on_local` command: conflicts are settled with this computer's
   * version, as everything the cloud wrote since the command started reacted to a stale copy.
   */
  handoff: Schema.optional(Schema.Boolean),
});
export type FwaiSyncFlushRequest = typeof FwaiSyncFlushRequest.Type;

export const FwaiSyncFlushReport = Schema.Struct({
  requestId: TrimmedNonEmptyString,
  /** As in `FwaiSyncFlushResult`: false when the session was not connected. */
  flushed: Schema.Boolean,
  conflicts: Schema.Array(FwaiSyncConflict).check(Schema.isMaxLength(200)),
  problems: Schema.Array(FwaiSyncProblem).check(Schema.isMaxLength(200)),
  /** Set when the desktop could not flush at all (no such binding, sync not running). */
  error: Schema.NullOr(Schema.String),
  /** Conflicts settled, git divergence kept, deletions held since the previous flush. */
  events: Schema.optional(
    Schema.Array(Schema.suspend(() => FwaiSyncEvent)).check(Schema.isMaxLength(200)),
  ),
  /** Why sync is held (git, held deletions), when it is; explains `flushed: false`. */
  hold: Schema.optional(Schema.NullOr(Schema.suspend(() => FwaiSyncHold))),
  /** The user paused the binding; explains `flushed: false`. */
  paused: Schema.optional(Schema.Boolean),
});
export type FwaiSyncFlushReport = typeof FwaiSyncFlushReport.Type;

/**
 * How a binding's flush before a turn went. `flushed`: the desktop confirmed a full cycle.
 * `not-connected`: the desktop answered but its session was not connected or paused. `offline`:
 * no desktop holding the binding is connected. `timeout`: it did not answer in time.
 */
export const FwaiSyncBarrierOutcome = Schema.Literals([
  "flushed",
  "not-connected",
  "offline",
  "timeout",
  "error",
]);
export type FwaiSyncBarrierOutcome = typeof FwaiSyncBarrierOutcome.Type;

export const FwaiSyncBarrierBinding = Schema.Struct({
  bindingId: FwaiSyncBindingId,
  remotePath: AbsolutePath,
  outcome: FwaiSyncBarrierOutcome,
  conflicts: Schema.Array(FwaiSyncConflict),
  problems: Schema.Array(FwaiSyncProblem),
  /** When a desktop holding the binding was last connected. */
  lastSeenAt: IsoDateTime,
  error: Schema.NullOr(Schema.String),
  events: Schema.optional(Schema.Array(Schema.suspend(() => FwaiSyncEvent))),
  /** As the desktop reported it, when it answered. */
  hold: Schema.optional(Schema.NullOr(Schema.suspend(() => FwaiSyncHold))),
  paused: Schema.optional(Schema.Boolean),
});
export type FwaiSyncBarrierBinding = typeof FwaiSyncBarrierBinding.Type;

/**
 * What an environment knows of a binding a desktop registered, for clients without the desktop
 * bridge (web, mobile, another desktop): read-only, never live.
 */
export const FwaiSyncBindingSummary = Schema.Struct({
  bindingId: FwaiSyncBindingId,
  remotePath: AbsolutePath,
  remoteProjectId: Schema.optional(TrimmedNonEmptyString),
  /** The computer holding it, when a local fwai server registered it. */
  deviceId: Schema.optional(SyncDeviceId),
  /** A desktop holding the binding has its flush channel open now. */
  online: Schema.Boolean,
  /** When a desktop holding the binding was last connected; now while one is. */
  lastSeenAt: IsoDateTime,
  /** The last flush a turn asked for since the environment started; null when none has. */
  lastFlush: Schema.NullOr(
    Schema.Struct({
      outcome: FwaiSyncBarrierOutcome,
      at: IsoDateTime,
      conflicts: NonNegativeInt,
    }),
  ),
});
export type FwaiSyncBindingSummary = typeof FwaiSyncBindingSummary.Type;

export const FwaiSyncListBindingsInput = Schema.Struct({});

export class FwaiSyncRpcError extends Schema.TaggedError<FwaiSyncRpcError>()("FwaiSyncRpcError", {
  message: Schema.String,
}) {}

// Sync safety: conflicts settle with the cloud's version, mass deletions wait
// for the user, git's own clashes keep the cloud's history, and unsyncable paths read as problems.

/**
 * Hold deletions back when one batch removes more than `maxCount` files, or at least `minCount`
 * files that are more than `maxFraction` of the folder. `.git` and ignored paths are not counted.
 */
export const FwaiSyncDeletionGuard = Schema.Struct({
  maxCount: NonNegativeInt,
  maxFraction: Schema.Number.check(Schema.isBetween({ minimum: 0, maximum: 1 })),
  minCount: NonNegativeInt,
});
export type FwaiSyncDeletionGuard = typeof FwaiSyncDeletionGuard.Type;

export const FWAI_SYNC_DEFAULT_DELETION_GUARD: FwaiSyncDeletionGuard = {
  maxCount: 200,
  maxFraction: 0.25,
  minCount: 20,
};

export const FwaiSyncDeletionGuardInput = Schema.Struct({
  bindingId: FwaiSyncBindingId,
  /** null goes back to the defaults. */
  guard: Schema.NullOr(FwaiSyncDeletionGuard),
});

export const FwaiSyncProblemKind = Schema.Literals([
  /** Two cloud names differ only in case; this computer's folder can hold one of them. */
  "case-conflict",
  /** A symlink pointing at an absolute path; it means nothing on the other machine. */
  "absolute-symlink",
  "permission-denied",
  "other",
]);
export type FwaiSyncProblemKind = typeof FwaiSyncProblemKind.Type;

/** A batch of local deletions waiting for the user before it reaches the cloud. */
export const FwaiSyncPendingDeletions = Schema.Struct({
  deletions: NonNegativeInt,
  /** Files the folder held before the batch, for the ratio. */
  total: NonNegativeInt,
  /** Up to 20 of the deleted paths, relative to the folder. */
  sample: Schema.Array(Schema.String),
  since: IsoDateTime,
});
export type FwaiSyncPendingDeletions = typeof FwaiSyncPendingDeletions.Type;

export const FwaiSyncHold = Schema.Union([
  Schema.Struct({ reason: Schema.Literal("deletions"), pending: FwaiSyncPendingDeletions }),
  /** A git command holds a lock in the local repository. */
  Schema.Struct({ reason: Schema.Literal("git-local"), repo: Schema.String }),
  /** A git command runs in the cloud; the environment turns sync away until it ends. */
  Schema.Struct({ reason: Schema.Literal("git-cloud") }),
]);
export type FwaiSyncHold = typeof FwaiSyncHold.Type;

const EventBase = {
  id: TrimmedNonEmptyString,
  bindingId: FwaiSyncBindingId,
  at: IsoDateTime,
};

/**
 * Where the losing version of a settled conflict is kept, outside the synced folder: on this
 * computer (`local`) or in the environment's state directory (`cloud`). Deleted after 7 days.
 */
export const FwaiSyncConflictCopy = Schema.Struct({
  side: FwaiSyncSide,
  id: TrimmedNonEmptyString.check(Schema.isMaxLength(128)),
});
export type FwaiSyncConflictCopy = typeof FwaiSyncConflictCopy.Type;

/** Optional on `conflict-resolved`, so clients and environments not yet updated still decode it. */
const ConflictOutcomeFields = {
  /** Whose version stayed; absent from older computers, where it was always the cloud's. */
  winner: Schema.optional(FwaiSyncSide),
  /** The losing version, kept outside the folder; `savedAs` is null then. */
  copy: Schema.optional(FwaiSyncConflictCopy),
  /** When the user put the kept copy back in place. */
  restoredAt: Schema.optional(IsoDateTime),
  /** A SQLite database: its journal files went with it, and the app using it should be checked. */
  database: Schema.optional(Schema.Boolean),
};

export const FwaiSyncEvent = Schema.Union([
  /** Both sides changed `path`; the cloud's version stays and the local one was kept as `savedAs`. */
  Schema.Struct({
    ...EventBase,
    type: Schema.Literal("conflict-resolved"),
    path: Schema.String,
    /** Relative path of a copy kept inside the folder (older computers), or null. */
    savedAs: Schema.NullOr(Schema.String),
    device: Schema.String,
    ...ConflictOutcomeFields,
  }),
  /**
   * Both sides committed in `repo` (relative path, "" for the folder itself); the cloud's refs
   * won and each local branch tip that lost is kept as a `fwai-conflict/*` branch.
   */
  Schema.Struct({
    ...EventBase,
    type: Schema.Literal("git-diverged"),
    repo: Schema.String,
    savedBranches: Schema.Array(Schema.Struct({ branch: Schema.String, commit: Schema.String })),
    /** The `.git` paths that clashed. */
    paths: Schema.Array(Schema.String),
    /** Whose history stayed; absent from older computers, where it was always the cloud's. */
    winner: Schema.optional(FwaiSyncSide),
  }),
  Schema.Struct({
    ...EventBase,
    type: Schema.Literal("deletions-held"),
    pending: FwaiSyncPendingDeletions,
  }),
  Schema.Struct({
    ...EventBase,
    type: Schema.Literal("deletions-confirmed"),
    deletions: NonNegativeInt,
  }),
  Schema.Struct({
    ...EventBase,
    type: Schema.Literal("deletions-discarded"),
    deletions: NonNegativeInt,
  }),
  /** A path that does not sync; the rest of the folder does. */
  Schema.Struct({
    ...EventBase,
    type: Schema.Literal("problem"),
    side: FwaiSyncSide,
    path: Schema.String,
    kind: FwaiSyncProblemKind,
    message: Schema.String,
  }),
]);
export type FwaiSyncEvent = typeof FwaiSyncEvent.Type;

export const FwaiSyncListEventsInput = Schema.Struct({
  bindingId: Schema.optional(FwaiSyncBindingId),
});

// Settling a conflict without a missing-file window: the local server reads the cloud's version of
// conflicting files and writes the winner over the loser (temp file and rename) on either side,
// over its link (`fwai.sync.settle`, owner only). Paths are relative to the binding's folder.

/** Files past this size settle the old way (the cloud's version, the local one moved aside). */
export const FWAI_SYNC_SETTLE_MAX_FILE_BYTES = 32 * 1024 * 1024;

const RelativeSyncPath = TrimmedNonEmptyString.check(Schema.isMaxLength(4096));
/** Mutagen's digest (SHA-1, hex) of a file's bytes. */
const SyncDigest = Schema.String.check(Schema.isPattern(/^[0-9a-f]{40}$/));

/** How the side that loses keeps its version. */
export const FwaiSyncLoserHandling = Schema.Literals([
  /** Copied outside the folder, listed in the event with a restore. */
  "copy",
  /** Rebuilt by its tool (FETCH_HEAD, reflogs): dropped. */
  "drop",
  /** A git ref: its commit is kept as a `fwai-conflict/*` branch unless the winner contains it. */
  "git-ref",
  /** A git index: its staged tree is kept as a `fwai-conflict/*` branch. */
  "git-index",
]);
export type FwaiSyncLoserHandling = typeof FwaiSyncLoserHandling.Type;

export const FwaiSyncSettleWrite = Schema.Struct({
  path: RelativeSyncPath,
  /** The digest the cloud's file must still have (Mutagen's view), or null for no file. */
  expectedDigest: Schema.NullOr(SyncDigest),
  /** The winner's bytes, base64; null deletes the cloud's file. */
  content: Schema.NullOr(Schema.String),
  executable: Schema.optional(Schema.Boolean),
  loser: FwaiSyncLoserHandling,
  /** The computer's name for copy and branch names. */
  device: Schema.String.check(Schema.isMaxLength(64)),
  /**
   * Writes sharing this key (the database's path) settle together: all are refused unless every
   * one is current, and their losers are kept as one copy, so a restore brings them back together.
   */
  copyGroup: Schema.optional(RelativeSyncPath),
  /** Removes the folder at `path` with what is in it: a git rebase or sequencer state folder. */
  removeTree: Schema.optional(Schema.Boolean),
});
export type FwaiSyncSettleWrite = typeof FwaiSyncSettleWrite.Type;

export const FwaiSyncSettleInput = Schema.Union([
  Schema.Struct({
    op: Schema.Literal("read"),
    bindingId: FwaiSyncBindingId,
    paths: Schema.Array(RelativeSyncPath).check(Schema.isMaxLength(200)),
  }),
  Schema.Struct({
    op: Schema.Literal("apply"),
    bindingId: FwaiSyncBindingId,
    writes: Schema.Array(FwaiSyncSettleWrite).check(Schema.isMaxLength(200)),
  }),
  /** One copy the environment kept, to put back on the computer. */
  Schema.Struct({
    op: Schema.Literal("readCopy"),
    bindingId: FwaiSyncBindingId,
    copyId: TrimmedNonEmptyString.check(Schema.isMaxLength(128)),
  }),
]);
export type FwaiSyncSettleInput = typeof FwaiSyncSettleInput.Type;

export const FwaiSyncSettleFile = Schema.Struct({
  path: RelativeSyncPath,
  /** Null: no regular file there. */
  digest: Schema.NullOr(SyncDigest),
  /** Base64; null when absent or past `FWAI_SYNC_SETTLE_MAX_FILE_BYTES`. */
  content: Schema.NullOr(Schema.String),
  executable: Schema.optional(Schema.Boolean),
  /** What is at `path` when it is not a regular file; absent: a file or nothing. */
  kind: Schema.optional(Schema.Literals(["directory", "other"])),
});
export type FwaiSyncSettleFile = typeof FwaiSyncSettleFile.Type;

export const FwaiSyncSettleApplied = Schema.Struct({
  path: RelativeSyncPath,
  applied: Schema.Boolean,
  /** Why it was refused: the file changed since, or git objects it needs are not there yet. */
  refused: Schema.optional(Schema.String),
  copy: Schema.optional(FwaiSyncConflictCopy),
  savedBranches: Schema.optional(
    Schema.Array(Schema.Struct({ branch: Schema.String, commit: Schema.String })),
  ),
});
export type FwaiSyncSettleApplied = typeof FwaiSyncSettleApplied.Type;

export const FwaiSyncSettleResult = Schema.Union([
  Schema.Struct({ op: Schema.Literal("read"), files: Schema.Array(FwaiSyncSettleFile) }),
  Schema.Struct({ op: Schema.Literal("apply"), results: Schema.Array(FwaiSyncSettleApplied) }),
  Schema.Struct({
    op: Schema.Literal("readCopy"),
    /** The first file; `files` lists all of them. */
    path: RelativeSyncPath,
    content: Schema.String,
    executable: Schema.optional(Schema.Boolean),
    /** Every file kept together; `content` null for one the loser did not have. */
    files: Schema.optional(
      Schema.Array(
        Schema.Struct({
          path: RelativeSyncPath,
          content: Schema.NullOr(Schema.String),
          executable: Schema.optional(Schema.Boolean),
        }),
      ).check(Schema.isMaxLength(8)),
    ),
  }),
]);
export type FwaiSyncSettleResult = typeof FwaiSyncSettleResult.Type;
