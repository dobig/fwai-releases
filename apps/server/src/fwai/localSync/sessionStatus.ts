import type {
  FwaiSyncBindingStatus,
  FwaiSyncConflict,
  FwaiSyncProblem,
  FwaiSyncState,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";

// The slice of `mutagen sync list|monitor --template '{{json .}}'` (Mutagen 0.18) we read. The
// session is created with the local folder as alpha and the cloud as beta.

const Problem = Schema.Struct({ path: Schema.optional(Schema.String), error: Schema.String });
const Entry = Schema.Struct({
  kind: Schema.optional(Schema.String),
  /** SHA-1 of a file's bytes, hex. */
  digest: Schema.optional(Schema.String),
  executable: Schema.optional(Schema.Boolean),
});
const Change = Schema.Struct({
  path: Schema.String,
  /** The ancestor: what both sides last agreed on. */
  old: Schema.optional(Schema.NullOr(Entry)),
  new: Schema.optional(Schema.NullOr(Entry)),
});

const Endpoint = Schema.Struct({
  connected: Schema.optional(Schema.Boolean),
  scanned: Schema.optional(Schema.Boolean),
  files: Schema.optional(Schema.Number),
  totalFileSize: Schema.optional(Schema.Number),
  scanProblems: Schema.optional(Schema.Array(Problem)),
  transitionProblems: Schema.optional(Schema.Array(Problem)),
  stagingProgress: Schema.optional(
    Schema.Struct({
      receivedFiles: Schema.optional(Schema.Number),
      expectedFiles: Schema.optional(Schema.Number),
      totalReceivedSize: Schema.optional(Schema.Number),
    }),
  ),
});

export const MutagenSession = Schema.Struct({
  identifier: Schema.String,
  name: Schema.optional(Schema.String),
  labels: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  status: Schema.String,
  paused: Schema.optional(Schema.Boolean),
  lastError: Schema.optional(Schema.String),
  successfulCycles: Schema.optional(Schema.Number),
  alpha: Endpoint,
  beta: Endpoint,
  conflicts: Schema.optional(
    Schema.Array(
      Schema.Struct({
        root: Schema.String,
        alphaChanges: Schema.optional(Schema.Array(Change)),
        betaChanges: Schema.optional(Schema.Array(Change)),
      }),
    ),
  ),
});
export type MutagenSession = typeof MutagenSession.Type;

export const MutagenSessionList = Schema.Array(MutagenSession);
export const decodeMutagenSessionList = Schema.decodeUnknownSync(
  Schema.fromJsonString(MutagenSessionList),
);

const SYNCING_STATUSES = new Set([
  "scanning",
  "waiting-for-rescan",
  "reconciling",
  "staging-alpha",
  "staging-beta",
  "transitioning",
  "saving",
]);

const HALTED_MESSAGES: Record<string, string> = {
  "halted-on-root-emptied": "Sync stopped: one side's folder was emptied.",
  "halted-on-root-deletion": "Sync stopped: one side's folder was deleted.",
  "halted-on-root-type-change": "Sync stopped: one side's folder was replaced by a file.",
};

const count = (value: number | undefined) =>
  value === undefined || !Number.isFinite(value) ? 0 : Math.max(0, Math.trunc(value));

const problems = (
  side: FwaiSyncProblem["side"],
  endpoint: typeof Endpoint.Type,
): Array<FwaiSyncProblem> =>
  [...(endpoint.scanProblems ?? []), ...(endpoint.transitionProblems ?? [])].map((problem) => ({
    side,
    path: problem.path ?? "",
    error: problem.error,
  }));

const conflicts = (session: MutagenSession): Array<FwaiSyncConflict> =>
  (session.conflicts ?? []).map((conflict) => ({
    root: conflict.root,
    localChanges: (conflict.alphaChanges ?? []).map((change) => ({
      path: change.path,
      kind: change.new?.kind ?? null,
    })),
    cloudChanges: (conflict.betaChanges ?? []).map((change) => ({
      path: change.path,
      kind: change.new?.kind ?? null,
    })),
  }));

export interface ProjectInput {
  readonly bindingId: string;
  /** Mutagen's session, or null when none exists (yet). */
  readonly session: MutagenSession | null;
  readonly bindingPaused: boolean;
  readonly initialSyncDone: boolean;
  /** The manager's own error (create failed, daemon down); wins over Mutagen's. */
  readonly managerError: string | null;
  readonly now: string;
}

/** Projects a Mutagen session onto the status the UI and agents read. */
export const projectStatus = (input: ProjectInput): FwaiSyncBindingStatus => {
  const { session } = input;
  const base = {
    bindingId: input.bindingId,
    updatedAt: input.now,
  };
  if (session === null) {
    const state: FwaiSyncState = input.bindingPaused
      ? "paused"
      : input.managerError === null
        ? "starting"
        : "error";
    return {
      ...base,
      state,
      engineStatus: null,
      localConnected: false,
      cloudConnected: false,
      pendingFiles: null,
      initialUpload: null,
      conflicts: [],
      problems: [],
      lastError: input.managerError,
      successfulCycles: 0,
    };
  }
  const localConnected = session.alpha.connected === true;
  const cloudConnected = session.beta.connected === true;
  const staging = session.status === "staging-beta" ? session.beta.stagingProgress : undefined;
  const halted = HALTED_MESSAGES[session.status];
  const state: FwaiSyncState =
    session.paused === true || input.bindingPaused
      ? "paused"
      : halted !== undefined
        ? "error"
        : !localConnected || !cloudConnected || session.status.startsWith("connecting")
          ? "reconnecting"
          : session.status === "watching"
            ? "synced"
            : !input.initialSyncDone && SYNCING_STATUSES.has(session.status)
              ? "initial-upload"
              : SYNCING_STATUSES.has(session.status)
                ? "syncing"
                : "reconnecting";
  const pendingFiles =
    staging !== undefined
      ? Math.max(0, count(staging.expectedFiles) - count(staging.receivedFiles))
      : session.status === "staging-alpha"
        ? count(session.alpha.stagingProgress?.expectedFiles) -
          count(session.alpha.stagingProgress?.receivedFiles)
        : state === "synced"
          ? 0
          : null;
  return {
    ...base,
    state,
    engineStatus: session.status,
    localConnected,
    cloudConnected,
    pendingFiles: pendingFiles === null ? null : Math.max(0, pendingFiles),
    initialUpload:
      state === "initial-upload"
        ? {
            receivedFiles: count(staging?.receivedFiles),
            expectedFiles: count(staging?.expectedFiles),
            receivedBytes: count(staging?.totalReceivedSize),
            totalBytes:
              session.alpha.totalFileSize === undefined ? null : count(session.alpha.totalFileSize),
          }
        : null,
    conflicts: conflicts(session),
    problems: [...problems("local", session.alpha), ...problems("cloud", session.beta)],
    lastError: input.managerError ?? halted ?? session.lastError ?? null,
    successfulCycles: count(session.successfulCycles),
  };
};

/** True once a session has completed a cycle with both sides connected. */
export const completedFirstCycle = (session: MutagenSession) =>
  session.status === "watching" &&
  count(session.successfulCycles) > 0 &&
  session.alpha.connected === true &&
  session.beta.connected === true;
