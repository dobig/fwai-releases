// oxlint-disable effecttsgo/global-timers, effecttsgo/global-date -- A plain state machine driven by watcher and Mutagen callbacks, tested with fake timers.
import type {
  FwaiSyncBinding,
  FwaiSyncEvent,
  FwaiSyncHold,
  FwaiSyncPendingDeletions,
  FwaiSyncProblem,
} from "@t3tools/contracts";

import { gitRepoOf, type ResolvedConflict, resolveConflicts } from "./conflictResolver.ts";
import { LocalTree, makeIgnoreMatcher, type TreeChange } from "./localTree.ts";
import type { LocalWatcher, LocalWatcherOptions } from "./localWatcher.ts";
import { exceedsDeletionGuard, describeProblem } from "./safetyRules.ts";
import { type MutagenSession, projectStatus } from "./sessionStatus.ts";

// The session does not watch the local folder: local changes reach Mutagen only through
// `trigger`, after this layer checked a batch's deletions against the guard. That is the only
// point where a mass deletion can still be held back before it reaches the cloud.

/** What the safety layer needs from the manager. */
export interface SafetyControls {
  readonly binding: () => FwaiSyncBinding;
  /** The safety layer wants the session paused or not; the manager applies it with the user's pause. */
  readonly pauseChanged: () => void;
  /** Asks Mutagen for a cycle without waiting for it. */
  readonly trigger: () => void;
  /** Forgets the session's history so the next cycle merges both folders afresh. */
  readonly reset: () => Promise<void>;
  readonly emitEvent: (event: SafetyEventInput) => void;
  /** Status fields changed (hold, problems). */
  readonly statusChanged: () => void;
  readonly log: (message: string, fields?: Record<string, unknown>) => void;
}

type DistributiveOmit<T, K extends keyof never> = T extends unknown ? Omit<T, K> : never;
export type SafetyEventInput = DistributiveOmit<FwaiSyncEvent, "id" | "bindingId" | "at">;

export interface SafetyDeps {
  readonly watch: (options: LocalWatcherOptions) => LocalWatcher;
  readonly resolve: typeof resolveConflicts;
  readonly device: string;
  readonly now?: () => Date;
  /** The file list saved when the app last quit, to judge deletions made while it was closed. */
  readonly savedTree: ReadonlyArray<string> | null;
}

/** A git command holding its lock longer than this pauses sync instead of only deferring cycles. */
const GIT_PAUSE_AFTER_MS = 2_000;
/** Deletions within this window add up against the guard, so a slow `rm` is caught too. */
const DELETION_WINDOW_MS = 60_000;
/**
 * Deletions seen while Mutagen writes here, or this soon after, are its own, from the cloud. Kept
 * short: a user deletion inside it is not counted, while a late watcher event only costs a hold.
 */
const TRANSITION_GRACE_MS = 300;
/** The tail of a batch the user just confirmed (a long `rm` still running) goes through too. */
const CONFIRM_GRACE_MS = 2_000;
const CONFLICT_RETRY_LIMIT = 3;
const CONFLICT_RETRY_WINDOW_MS = 10 * 60_000;
const SAMPLE_SIZE = 20;
// `sync monitor` reports only the latest state, so a quick cycle often shows `reconciling` and then
// `watching`, never `transitioning`: reconciling is the last state seen before Mutagen writes here.
const LOCAL_WRITE_STATUSES = new Set(["reconciling", "transitioning", "saving", "staging-alpha"]);
/** A cycle we asked for that has not shown up by then is no longer expected. */
const OWN_CYCLE_TIMEOUT_MS = 30_000;

const problemKey = (problem: FwaiSyncProblem) => `${problem.side}\u0000${problem.path}`;

export class BindingSafety {
  private readonly tree: LocalTree;
  private watcher: LocalWatcher | null = null;
  private pending: FwaiSyncPendingDeletions | null = null;
  private heldPaths: Array<string> = [];
  private gitHold = false;
  private gitTimer: ReturnType<typeof setTimeout> | null = null;
  private owedTrigger = false;
  private recentDeletions: Array<{ at: number; count: number }> = [];
  private localWritesUntil = 0;
  private cyclesSeen: number | null = null;
  /** Cycles up to this count after a trigger are ours: they carry local changes up, not the cloud's down. */
  private ownCycle: { after: number; at: number } | null = null;
  private confirmedUntil = 0;
  private readonly expectedDeletions = new Set<string>();
  private readonly conflictAttempts = new Map<string, { count: number; firstAt: number }>();
  private resolvedAtCycle = new Map<string, number>();
  private problemKeys = new Set<string>();
  private closed = false;
  private readonly now: () => Date;
  private readonly controls: SafetyControls;
  private readonly deps: SafetyDeps;

  constructor(controls: SafetyControls, deps: SafetyDeps) {
    this.controls = controls;
    this.deps = deps;
    this.now = deps.now ?? (() => new Date());
    const binding = controls.binding();
    this.tree = new LocalTree(binding.localPath, makeIgnoreMatcher(binding.ignores));
  }

  /**
   * Reads the folder and starts watching. With a list saved at quit, deletions made while the app
   * was closed are judged first: over the guard, they wait for the user like any other batch.
   */
  start(): void {
    const binding = this.controls.binding();
    if (this.deps.savedTree !== null) {
      this.tree.replace(new Set(this.deps.savedTree));
      const change = this.tree.rescan();
      if (change.deleted.length > 0) this.judge(change, change.deleted, false);
    } else {
      this.tree.rescan();
    }
    try {
      this.watcher = this.deps.watch({
        root: binding.localPath,
        onBatch: (paths) => this.onBatch(paths),
        onGitBusy: (busy) => this.onGitBusy(busy),
        onError: (error) => this.onWatcherError(error),
      });
    } catch (error) {
      this.onWatcherError(error instanceof Error ? error : new Error(String(error)));
    }
  }

  close(): void {
    this.closed = true;
    this.watcher?.close();
    this.watcher = null;
    if (this.gitTimer !== null) clearTimeout(this.gitTimer);
    this.gitTimer = null;
  }

  /** The files as last seen, saved at quit for the next start's check. */
  treeSnapshot(): ReadonlyArray<string> {
    return this.tree.snapshot();
  }

  wantsPause(): boolean {
    return this.pending !== null || this.gitHold;
  }

  hold(): FwaiSyncHold | null {
    if (this.pending !== null) return { reason: "deletions", pending: this.pending };
    if (this.gitHold) return { reason: "git-local", repo: "" };
    return null;
  }

  /** Lets the held deletions through to the cloud. */
  confirmDeletions(): void {
    if (this.pending === null) return;
    const deletions = this.pending.deletions;
    this.pending = null;
    this.heldPaths = [];
    this.recentDeletions = [];
    this.confirmedUntil = this.now().getTime() + CONFIRM_GRACE_MS;
    this.controls.emitEvent({ type: "deletions-confirmed", deletions });
    this.controls.pauseChanged();
    this.controls.statusChanged();
    this.requestCycle();
  }

  /**
   * Brings the held deletions back: forgetting the session's history makes the next cycle a fresh
   * merge, where files only the cloud has are copied down instead of deleted there.
   */
  async discardDeletions(): Promise<void> {
    if (this.pending === null) return;
    const deletions = this.pending.deletions;
    await this.controls.reset();
    this.pending = null;
    this.heldPaths = [];
    this.recentDeletions = [];
    this.controls.emitEvent({ type: "deletions-discarded", deletions });
    this.controls.pauseChanged();
    this.controls.statusChanged();
    this.requestCycle();
  }

  onSession(session: MutagenSession | null): void {
    if (session === null || this.closed) return;
    const now = this.now().getTime();
    const cycles = session.successfulCycles ?? this.cyclesSeen ?? 0;
    const completed = this.cyclesSeen !== null && cycles > this.cyclesSeen;
    this.cyclesSeen = cycles;
    if (this.ownCycle !== null && now - this.ownCycle.at > OWN_CYCLE_TIMEOUT_MS)
      this.ownCycle = null;
    const own = this.ownCycle !== null;
    if (own && cycles > this.ownCycle!.after) this.ownCycle = null;
    // Only a cycle the cloud started writes the cloud's changes here; ours carry the user's up.
    if (!own && LOCAL_WRITE_STATUSES.has(session.status)) {
      this.localWritesUntil = Number.POSITIVE_INFINITY;
    } else if (this.localWritesUntil === Number.POSITIVE_INFINITY || (completed && !own)) {
      this.localWritesUntil = now + TRANSITION_GRACE_MS;
    }
    this.reportProblems(session);
    this.settleConflicts(session, now);
  }

  /**
   * Re-reads the whole folder now and judges every deletion found, even inside the window where
   * deletions are taken as Mutagen's own writes: after a local command ran, they are the
   * command's. A batch past the guard is held as usual. Returns the hold it leaves.
   */
  rescanNow(): FwaiSyncHold | null {
    if (this.closed) return this.hold();
    const change = this.tree.rescan();
    const deleted = change.deleted.filter((path) => !this.expectedDeletions.delete(path));
    this.judge(change, deleted, true);
    return this.hold();
  }

  /**
   * Re-reads the whole folder as the new picture without judging what went: before a local
   * command, right after the cloud's changes were flushed here, so files the cloud deleted are not
   * later counted as the command's deletions. Returns the hold already on the binding.
   */
  rescanBaseline(): FwaiSyncHold | null {
    if (!this.closed) this.tree.rescan();
    return this.hold();
  }

  private requestCycle() {
    if (this.wantsPause()) return;
    if (this.watcher?.gitBusy() === true) {
      this.owedTrigger = true;
      return;
    }
    this.owedTrigger = false;
    this.triggerOwnCycle();
  }

  private triggerOwnCycle() {
    if (this.ownCycle === null && this.cyclesSeen !== null) {
      this.ownCycle = { after: this.cyclesSeen, at: this.now().getTime() };
    }
    this.controls.trigger();
  }

  private onBatch(paths: ReadonlySet<string>) {
    if (this.closed) return;
    const change = this.tree.update(paths);
    const fromCloud = this.now().getTime() < this.localWritesUntil;
    const deleted = change.deleted.filter((path) => !this.expectedDeletions.delete(path));
    this.judge(change, fromCloud ? [] : deleted, true);
  }

  private judge(change: TreeChange, deleted: ReadonlyArray<string>, cycle: boolean) {
    const now = this.now().getTime();
    if (this.pending !== null) {
      if (deleted.length > 0) {
        this.heldPaths.push(...deleted);
        this.pending = {
          ...this.pending,
          deletions: this.pending.deletions + deleted.length,
          sample: this.heldPaths.slice(0, SAMPLE_SIZE),
        };
        this.controls.statusChanged();
      }
      return;
    }
    this.recentDeletions = this.recentDeletions.filter(
      (entry) => now - entry.at < DELETION_WINDOW_MS,
    );
    if (deleted.length > 0) this.recentDeletions.push({ at: now, count: deleted.length });
    const windowCount = this.recentDeletions.reduce((sum, entry) => sum + entry.count, 0);
    const guard = this.controls.binding().deletionGuard;
    const total = change.totalBefore;
    if (
      now >= this.confirmedUntil &&
      (exceedsDeletionGuard(deleted.length, total, guard) ||
        exceedsDeletionGuard(windowCount, total + windowCount - deleted.length, guard))
    ) {
      this.heldPaths = [...deleted];
      this.pending = {
        deletions: deleted.length,
        total,
        sample: this.heldPaths.slice(0, SAMPLE_SIZE),
        since: this.now().toISOString(),
      };
      this.controls.log("holding a batch of local deletions", {
        bindingId: this.controls.binding().id,
        deletions: deleted.length,
        total,
      });
      this.controls.emitEvent({ type: "deletions-held", pending: this.pending });
      this.controls.pauseChanged();
      this.controls.statusChanged();
      return;
    }
    if (cycle) this.requestCycle();
  }

  private onGitBusy(busy: boolean) {
    if (this.closed) return;
    if (busy) {
      this.gitTimer ??= setTimeout(() => {
        this.gitTimer = null;
        if (this.watcher?.gitBusy() !== true) return;
        this.gitHold = true;
        this.controls.pauseChanged();
        this.controls.statusChanged();
      }, GIT_PAUSE_AFTER_MS);
      return;
    }
    if (this.gitTimer !== null) clearTimeout(this.gitTimer);
    this.gitTimer = null;
    if (this.gitHold) {
      this.gitHold = false;
      this.controls.pauseChanged();
      this.controls.statusChanged();
      this.owedTrigger = true;
    }
    if (this.owedTrigger) this.requestCycle();
  }

  private onWatcherError(error: Error) {
    this.controls.log("the sync folder watcher failed; rescanning", {
      bindingId: this.controls.binding().id,
      error: error.message,
    });
    if (this.closed) return;
    // Missed events: compare the whole folder, which still runs every deletion past the guard.
    const change = this.tree.rescan();
    this.judge(change, change.deleted, true);
  }

  private reportProblems(session: MutagenSession) {
    const status = projectStatus({
      bindingId: this.controls.binding().id,
      session,
      bindingPaused: false,
      initialSyncDone: true,
      managerError: null,
      now: this.now().toISOString(),
    });
    const keys = new Set<string>();
    for (const problem of status.problems) {
      const key = problemKey(problem);
      keys.add(key);
      if (this.problemKeys.has(key)) continue;
      const described = describeProblem(problem);
      this.controls.emitEvent({
        type: "problem",
        side: described.side,
        path: described.path,
        kind: described.kind ?? "other",
        message: described.message ?? described.error,
      });
    }
    this.problemKeys = keys;
  }

  private settleConflicts(session: MutagenSession, now: number) {
    const conflicts = projectStatus({
      bindingId: this.controls.binding().id,
      session,
      bindingPaused: false,
      initialSyncDone: true,
      managerError: null,
      now: this.now().toISOString(),
    }).conflicts;
    const cycles = session.successfulCycles ?? 0;
    // A root settled earlier waits for a cycle to show whether that worked.
    for (const [root, at] of this.resolvedAtCycle) {
      if (cycles > at) this.resolvedAtCycle.delete(root);
    }
    if (
      conflicts.length === 0 ||
      session.paused === true ||
      this.wantsPause() ||
      session.alpha.connected !== true ||
      session.beta.connected !== true
    ) {
      return;
    }
    const due = conflicts.filter((conflict) => {
      if (this.resolvedAtCycle.has(conflict.root)) return false;
      const attempts = this.conflictAttempts.get(conflict.root);
      if (attempts === undefined || now - attempts.firstAt > CONFLICT_RETRY_WINDOW_MS) return true;
      return attempts.count < CONFLICT_RETRY_LIMIT;
    });
    if (due.length === 0) return;
    for (const conflict of due) {
      const attempts = this.conflictAttempts.get(conflict.root);
      this.conflictAttempts.set(
        conflict.root,
        attempts === undefined || now - attempts.firstAt > CONFLICT_RETRY_WINDOW_MS
          ? { count: 1, firstAt: now }
          : { count: attempts.count + 1, firstAt: attempts.firstAt },
      );
      this.resolvedAtCycle.set(conflict.root, cycles);
      // The rename is ours: its "deletion" must not count against the guard.
      if (gitRepoOf(conflict.root) === null) {
        for (const file of this.tree.snapshot()) {
          if (file === conflict.root || file.startsWith(`${conflict.root}/`)) {
            this.expectedDeletions.add(file);
          }
        }
      }
    }
    let results: Array<ResolvedConflict>;
    try {
      results = this.deps.resolve({
        localPath: this.controls.binding().localPath,
        conflicts: due,
        device: this.deps.device,
        now: this.now(),
      });
    } catch (error) {
      this.controls.log("settling sync conflicts failed", {
        bindingId: this.controls.binding().id,
        error: error instanceof Error ? error.message : String(error),
      });
      return;
    }
    for (const result of results) {
      if (result.type === "conflict-resolved") {
        this.controls.emitEvent({
          type: "conflict-resolved",
          path: result.path,
          savedAs: result.savedAs,
          device: result.device,
        });
      } else {
        this.controls.emitEvent({
          type: "git-diverged",
          repo: result.repo,
          savedBranches: result.savedBranches,
          paths: result.paths,
        });
      }
    }
    // The session does not watch this folder: ask for the cycle that brings the cloud's versions.
    this.controls.trigger();
  }
}
