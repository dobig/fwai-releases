// fwai: the sync barriers around a `run_on_local` command on a synced folder, as plain rules:
// why a barrier failed and what the agent is warned about. The cloud flushes the target computer
// before and after; the computer re-reads the folder around the command (localExecAgent.ts).
import type {
  FwaiLocalExecFailure,
  FwaiLocalExecFailureReason,
  FwaiLocalExecSyncWarning,
  FwaiSyncBarrierBinding,
  FwaiSyncEvent,
  FwaiSyncHold,
} from "@t3tools/contracts";

/** Longer than a turn's 5 s: the command waits for it, and a first flush can carry a lot. */
export const LOCAL_EXEC_BARRIER_TIMEOUT_MS = 30_000;

export type BarrierPhase = "before" | "after";

const MAX_LISTED = 200;

/** The reason a hold gives a failed barrier. */
const holdReason = (hold: FwaiSyncHold): FwaiLocalExecFailureReason => {
  switch (hold.reason) {
    case "git-local":
      return "git-local";
    case "git-cloud":
      return "git-cloud";
    case "deletions":
      return "sync-paused";
  }
};

const holdMessage = (hold: FwaiSyncHold) => {
  switch (hold.reason) {
    case "git-local":
      return "a git command is running in the folder on the user's computer, so sync is paused until it ends";
    case "git-cloud":
      return "a git command is running in this cloud environment, so sync is paused until it ends";
    case "deletions":
      return `sync is holding ${hold.pending.deletions} deleted files on the user's computer until the user confirms or restores them`;
  }
};

const phaseText = (phase: BarrierPhase) =>
  phase === "before"
    ? "Cloud changes could not be synced to the user's computer before the command, so it did not run"
    : "The command's changes could not be synced back to this cloud environment, so the folder here is a stale copy (do not rely on it or edit it) until sync catches up";

const failure = (phase: BarrierPhase, reason: FwaiLocalExecFailureReason, detail: string) => ({
  code: "sync_barrier_failed" as const,
  reason,
  message: `${phaseText(phase)}: ${detail}.`,
});

/** Why the barrier's flush of the target computer failed, or null when every binding flushed. */
export const flushFailure = (
  phase: BarrierPhase,
  bindings: ReadonlyArray<FwaiSyncBarrierBinding>,
  timeoutMs: number,
): FwaiLocalExecFailure | null => {
  if (bindings.length === 0) {
    return failure(
      phase,
      "sync-not-connected",
      "the computer's sync of this folder is not connected to this environment",
    );
  }
  for (const binding of bindings) {
    switch (binding.outcome) {
      case "flushed":
        continue;
      case "offline":
        return failure(phase, "sync-not-connected", "the computer's sync is not connected");
      case "timeout":
        return failure(
          phase,
          "barrier-timeout",
          `the computer did not confirm sync within ${Math.round(timeoutMs / 1000)} s`,
        );
      case "error":
        return failure(phase, "barrier-error", binding.error ?? "sync failed");
      case "not-connected":
        if (binding.hold !== undefined && binding.hold !== null) {
          return failure(phase, holdReason(binding.hold), holdMessage(binding.hold));
        }
        return binding.paused === true
          ? failure(phase, "sync-paused", "the user paused sync of this folder")
          : failure(phase, "sync-not-connected", "sync of this folder is reconnecting");
    }
  }
  return null;
};

/** Deletions sync is holding on the computer, as the flush after the command found them. */
export const heldDeletions = (bindings: ReadonlyArray<FwaiSyncBarrierBinding>) => {
  for (const binding of bindings) {
    if (binding.outcome === "not-connected" && binding.hold?.reason === "deletions") {
      return binding.hold.pending;
    }
  }
  return null;
};

/** A hold the computer found re-reading the folder: before the command, nothing runs. */
export const holdFailure = (phase: BarrierPhase, hold: FwaiSyncHold) =>
  failure(phase, holdReason(hold), holdMessage(hold));

/** A stopped command the computer never confirmed: nothing was synced back after it. */
export const stopUnconfirmed = () =>
  failure("after", "barrier-timeout", "the user's computer did not confirm the command stopped");

/** The computer could not re-read the folder around the command. */
export const rescanFailure = (phase: BarrierPhase, message: string) =>
  failure(phase, "barrier-error", `the folder could not be re-read (${message})`);

/** Open conflicts and paths sync cannot carry, as the flush reported them. */
export const flushWarnings = (
  phase: BarrierPhase,
  bindings: ReadonlyArray<FwaiSyncBarrierBinding>,
): Array<FwaiLocalExecSyncWarning> => {
  const conflicts = bindings.flatMap((binding) => binding.conflicts).slice(0, MAX_LISTED);
  const problems = bindings.flatMap((binding) => binding.problems).slice(0, MAX_LISTED);
  return [
    ...(conflicts.length > 0 ? [{ type: "conflicts" as const, phase, conflicts }] : []),
    ...(problems.length > 0 ? [{ type: "problems" as const, problems }] : []),
  ];
};

/** Problems are the session's standing state: the latest flush's list replaces the earlier one. */
export const mergeWarnings = (
  earlier: ReadonlyArray<FwaiLocalExecSyncWarning>,
  later: ReadonlyArray<FwaiLocalExecSyncWarning>,
): Array<FwaiLocalExecSyncWarning> =>
  later.some((warning) => warning.type === "problems")
    ? [...earlier.filter((warning) => warning.type !== "problems"), ...later]
    : [...earlier, ...later];

/** The lines an agent reads about the sync around its command. */
export const warningLines = (warnings: ReadonlyArray<FwaiLocalExecSyncWarning>) =>
  warnings.map((warning) => {
    switch (warning.type) {
      case "conflicts":
        return `Unresolved sync conflicts ${warning.phase} the command (both sides changed these; check with the user before relying on either version): ${warning.conflicts
          .slice(0, 10)
          .map((conflict) => conflict.root)
          .join(
            ", ",
          )}${warning.conflicts.length > 10 ? ` and ${warning.conflicts.length - 10} more` : ""}`;
      case "deletions-held":
        return `The command deleted ${warning.pending.deletions} of ${warning.pending.total} files in the synced folder. Mass-delete protection held those deletions: sync of this folder is paused and nothing was synced back, so the files are still here, until the user confirms or restores them on their computer.`;
      case "problems":
        return `Paths sync cannot carry: ${warning.problems
          .slice(0, 10)
          .map((problem) => `${problem.path} (${problem.side}: ${problem.error})`)
          .join("; ")}`;
    }
  });

/** Safety events the barriers' flushes brought back (conflicts settled), each once, newest last. */
export const mergeEvents = (
  earlier: ReadonlyArray<FwaiSyncEvent>,
  bindings: ReadonlyArray<FwaiSyncBarrierBinding>,
): Array<FwaiSyncEvent> => {
  const seen = new Set(earlier.map((event) => event.id));
  const added = bindings
    .flatMap((binding) => binding.events ?? [])
    .filter((event) => event.type !== "problem" && !seen.has(event.id));
  return [...earlier, ...added].slice(-MAX_LISTED);
};

/** A stopped command's failure, telling the agent when its changes did not reach the cloud. */
export const withStale = (
  failure: FwaiLocalExecFailure,
  stale: FwaiLocalExecFailure | null,
): FwaiLocalExecFailure =>
  stale === null ? failure : { ...failure, message: `${failure.message} ${stale.message}` };
