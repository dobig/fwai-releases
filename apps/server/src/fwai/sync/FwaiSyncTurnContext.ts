// fwai: cloud sync before an agent turn. Flushes the desktops holding the turn's folder,
// then tells the agent, briefly and only when there is something to say, what sync brought in
// since its last turn, what conflicts are open and whether the flush could not be confirmed.
import type { FwaiSyncBarrierBinding, RunId, ThreadId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import * as LinkTurnContext from "../../link/LinkTurnContext.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as FwaiSyncBarrier from "./FwaiSyncBarrier.ts";

/** Files listed per turn; the rest are counted. */
export const MAX_LISTED_FILES = 20;
const MAX_LISTED_CONFLICTS = 10;
/** Entries the scan visits before it gives up, so a huge tree costs a bounded amount per turn. */
const MAX_SCANNED_ENTRIES = 20_000;
const MAX_REMEMBERED_THREADS = 2_000;
const ALWAYS_SKIPPED = new Set([".git", ".mutagen"]);

/**
 * Called after the flush and before the turn starts, e.g. a pre-turn snapshot. The
 * default does nothing; a layer replaces it.
 */
export class FwaiSyncTurnHooks extends Context.Reference<{
  readonly beforeAgentTurn: (input: {
    readonly threadId: ThreadId;
    readonly bindings: ReadonlyArray<FwaiSyncBarrierBinding>;
  }) => Effect.Effect<void>;
}>("t3/fwai/sync/FwaiSyncTurnHooks", {
  defaultValue: () => ({ beforeAgentTurn: () => Effect.void }),
}) {}

export interface ChangedFiles {
  /** Newest first, relative to the scanned root, at most MAX_LISTED_FILES. */
  readonly paths: ReadonlyArray<string>;
  readonly total: number;
  /** The scan stopped at MAX_SCANNED_ENTRIES, so `total` is a lower bound. */
  readonly truncated: boolean;
}

/**
 * Files under `root` modified after `since`, skipping ignored names at any depth and symlinks.
 * Mutagen does not carry modification times, so a file it wrote is dated when it landed here.
 */
export const changedFilesSince = Effect.fn("FwaiSyncTurnContext.changedFilesSince")(function* (
  root: string,
  since: DateTime.Utc,
  ignores: ReadonlySet<string>,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const sinceMs = DateTime.toEpochMillis(since);
  const found: Array<{ readonly path: string; readonly mtime: number }> = [];
  let visited = 0;
  let truncated = false;
  const queue = [""];
  while (queue.length > 0) {
    const relative = queue.shift()!;
    const entries = yield* fs
      .readDirectoryEntries(path.join(root, relative))
      .pipe(Effect.orElseSucceed((): ReadonlyArray<FileSystem.DirectoryEntry> => []));
    const files: Array<string> = [];
    for (const entry of entries) {
      if (++visited > MAX_SCANNED_ENTRIES) {
        truncated = true;
        break;
      }
      if (ignores.has(entry.name) || ALWAYS_SKIPPED.has(entry.name)) continue;
      const child = relative === "" ? entry.name : `${relative}/${entry.name}`;
      if (entry.type === "Directory") queue.push(child);
      else if (entry.type === "File") files.push(child);
    }
    const stats = yield* Effect.forEach(
      files,
      (file) =>
        fs.stat(path.join(root, file)).pipe(
          Effect.map((info) => ({ path: file, mtime: Option.getOrUndefined(info.mtime) })),
          Effect.orElseSucceed(() => ({ path: file, mtime: undefined })),
        ),
      { concurrency: 32 },
    );
    for (const stat of stats) {
      if (stat.mtime !== undefined && stat.mtime.getTime() > sinceMs) {
        found.push({ path: stat.path, mtime: stat.mtime.getTime() });
      }
    }
    if (truncated) break;
  }
  found.sort((a, b) => b.mtime - a.mtime || a.path.localeCompare(b.path));
  return {
    paths: found.slice(0, MAX_LISTED_FILES).map((file) => file.path),
    total: found.length,
    truncated,
  } satisfies ChangedFiles;
});

const ago = (from: DateTime.Utc, now: DateTime.Utc) => {
  const minutes = Math.round((DateTime.toEpochMillis(now) - DateTime.toEpochMillis(from)) / 60_000);
  if (minutes < 1) return "less than a minute ago";
  if (minutes < 90) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  return hours < 48 ? `${hours} h ago` : `${Math.round(hours / 24)} days ago`;
};

const outcomeNote = (binding: FwaiSyncBarrierBinding, now: DateTime.Utc) => {
  const lastSeen = DateTime.make(binding.lastSeenAt);
  const seen = Option.isSome(lastSeen) ? ago(DateTime.toUtc(lastSeen.value), now) : "a while ago";
  switch (binding.outcome) {
    case "flushed":
      return null;
    case "offline":
      return `The user's computer is not connected (last seen ${seen}), so edits saved there since then are not here yet.`;
    case "timeout":
      return "The user's computer did not confirm sync in time, so their most recent edits may not be here yet.";
    case "not-connected":
      return "Sync with the user's computer is paused or reconnecting, so their recent edits may not be here yet.";
    case "error":
      return `Sync could not be confirmed (${binding.error ?? "unknown error"}), so the user's recent edits may not be here yet.`;
  }
};

/** What the desktop's safety layer did since the previous turn, in the agent's terms. */
const safetyLines = (binding: FwaiSyncBarrierBinding): Array<string> => {
  const lines: Array<string> = [];
  const events = binding.events ?? [];
  const settled = events.flatMap((event) =>
    event.type === "conflict-resolved" && event.savedAs !== null ? [event] : [],
  );
  if (settled.length > 0) {
    lines.push(
      `- Both sides changed these files; the version here was kept and the user's local version was saved beside it (compare them before relying on either):`,
      ...settled
        .slice(0, MAX_LISTED_CONFLICTS)
        .map((event) => `  - ${event.path} (user's version: ${event.savedAs})`),
      ...(settled.length > MAX_LISTED_CONFLICTS
        ? [`  - …and ${settled.length - MAX_LISTED_CONFLICTS} more`]
        : []),
    );
  }
  for (const event of events) {
    if (event.type === "git-diverged") {
      const branches = event.savedBranches.map((saved) => saved.branch).join(", ");
      lines.push(
        `- Both sides committed in ${event.repo === "" || event.repo === "." || event.repo === "./" ? "this repository" : event.repo}; the history here won${branches === "" ? "" : `, and the user's local commits are on ${branches}`}.`,
      );
    } else if (event.type === "deletions-held") {
      lines.push(
        `- The user deleted ${event.pending.deletions} files on their computer; sync is holding those deletions until they confirm, so the files are still here.`,
      );
    }
  }
  return lines;
};

/** The block the agent sees, or null when there is nothing worth a line. */
export const renderSyncContext = (input: {
  readonly bindings: ReadonlyArray<FwaiSyncBarrierBinding>;
  readonly changed: ReadonlyMap<string, ChangedFiles>;
  readonly now: DateTime.Utc;
}): string | null => {
  const sections: Array<string> = [];
  for (const binding of input.bindings) {
    const lines: Array<string> = [];
    const note = outcomeNote(binding, input.now);
    if (note !== null) lines.push(`- ${note}`);
    const changed = input.changed.get(binding.bindingId);
    if (changed !== undefined && changed.total > 0) {
      const more = changed.total - changed.paths.length;
      lines.push(
        `- Files changed here since your last turn ended (synced from the user's computer, or written by other processes), newest first:`,
        ...changed.paths.map((path) => `  - ${path}`),
        ...(more > 0 || changed.truncated
          ? [`  - …and ${changed.truncated ? "at least " : ""}${more} more`]
          : []),
      );
    }
    if (binding.conflicts.length > 0) {
      lines.push(
        `- Unresolved sync conflicts (both sides changed these; check with the user before editing them):`,
        ...binding.conflicts
          .slice(0, MAX_LISTED_CONFLICTS)
          .map((conflict) => `  - ${conflict.root}`),
        ...(binding.conflicts.length > MAX_LISTED_CONFLICTS
          ? [`  - …and ${binding.conflicts.length - MAX_LISTED_CONFLICTS} more`]
          : []),
      );
    }
    lines.push(...safetyLines(binding));
    if (binding.problems.length > 0) {
      lines.push(
        `- Paths sync cannot carry: ${binding.problems
          .slice(0, MAX_LISTED_CONFLICTS)
          .map((problem) => `${problem.path} (${problem.side}: ${problem.error})`)
          .join("; ")}`,
      );
    }
    if (lines.length > 0) {
      sections.push(
        `Cloud sync keeps ${binding.remotePath} in step with a folder on the user's computer.\n${lines.join("\n")}`,
      );
    }
  }
  return sections.length === 0 ? null : sections.join("\n\n");
};

const scanRoot = (bindingPath: string, cwd: string) =>
  FwaiSyncBarrier.coversPath(bindingPath, cwd) && cwd.length > bindingPath.length
    ? cwd
    : bindingPath;

export const make = Effect.gen(function* () {
  const barrier = yield* FwaiSyncBarrier.FwaiSyncBarrier;
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const services = yield* Effect.context<FileSystem.FileSystem | Path.Path>();
  const hooks = yield* FwaiSyncTurnHooks;
  /** The run each thread's last turn belonged to; a turn in a new run looks back to its end. */
  const lastRuns = new Map<ThreadId, RunId>();

  const previousRunEnd = Effect.fn("FwaiSyncTurnContext.previousRunEnd")(function* (
    threadId: ThreadId,
    runId: RunId,
  ) {
    const previous = lastRuns.get(threadId);
    lastRuns.delete(threadId);
    lastRuns.set(threadId, runId);
    if (lastRuns.size > MAX_REMEMBERED_THREADS) {
      lastRuns.delete(lastRuns.keys().next().value!);
    }
    if (previous === runId) return null;
    if (previous === undefined) {
      // Nothing remembered (first turn since the server started): the thread's last finished run.
      const records = yield* orchestrator
        .getThreadRecords(threadId, ["runs"])
        .pipe(Effect.orElseSucceed(() => null));
      let latest: DateTime.Utc | null = null;
      for (const run of records?.runs ?? []) {
        if (run.id === runId || run.completedAt === null) continue;
        if (
          latest === null ||
          DateTime.toEpochMillis(run.completedAt) > DateTime.toEpochMillis(latest)
        ) {
          latest = run.completedAt;
        }
      }
      return latest;
    }
    const records = yield* orchestrator
      .getThreadRecords(threadId, ["runs"], { runIds: [previous] })
      .pipe(Effect.orElseSucceed(() => null));
    return records?.runs.find((run) => run.id === previous)?.completedAt ?? null;
  });

  const forTurn = Effect.fn("FwaiSyncTurnContext.forTurn")(
    function* (input: LinkTurnContext.TurnContextInput) {
      const cwd = input.cwd;
      if (cwd === null || cwd === undefined) return null;
      const covering = yield* barrier.bindingsFor(cwd);
      if (covering.length === 0) return null;
      const bindings = yield* barrier.flush({ path: cwd });
      yield* hooks.beforeAgentTurn({ threadId: input.threadId, bindings });
      const since =
        input.runId === undefined ? null : yield* previousRunEnd(input.threadId, input.runId);
      const changed = new Map<string, ChangedFiles>();
      if (since !== null) {
        for (const binding of covering) {
          const files = yield* changedFilesSince(
            scanRoot(binding.registration.remotePath, cwd),
            since,
            new Set(binding.registration.ignores),
          ).pipe(Effect.provide(services));
          changed.set(binding.registration.bindingId, files);
        }
      }
      const text = renderSyncContext({ bindings, changed, now: yield* DateTime.now });
      return text === null ? null : { text, commit: Effect.void };
    },
    (effect, input) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Failed to build the cloud sync context for a turn", {
            threadId: input.threadId,
            cause,
          }).pipe(Effect.as(null)),
        ),
      ),
  );

  yield* (yield* LinkTurnContext.LinkTurnContext).contribute({
    key: "fwai_sync",
    tag: "fwai_sync_context",
    provider: { forTurn },
  });
});

/** Registers the cloud sync block with the turn context; needs the barrier and orchestrator. */
export const layer = Layer.effectDiscard(make);
