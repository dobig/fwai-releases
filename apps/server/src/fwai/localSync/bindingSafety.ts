// oxlint-disable effecttsgo/global-timers, effecttsgo/global-date -- A plain state machine driven by watcher and Mutagen callbacks, tested with fake timers.
import {
  FWAI_RUN_ON_LOCAL_MAX_TIMEOUT_MS,
  type FwaiSyncBinding,
  type FwaiSyncEvent,
  type FwaiSyncHold,
  type FwaiSyncPendingDeletions,
  type FwaiSyncProblem,
} from "@t3tools/contracts";

import {
  gitRepoOf,
  type ResolveInput,
  type ResolvedConflict,
  resolveConflicts,
} from "./conflictResolver.ts";
import { gitdirProblems } from "./hygiene.ts";
import { LocalTree, makeIgnoreMatcher, type TreeChange } from "./localTree.ts";
import type { LocalWatcher, LocalWatcherOptions } from "./localWatcher.ts";
import { exceedsDeletionGuard, describeProblem } from "./safetyRules.ts";
import { type MutagenSession, projectStatus } from "./sessionStatus.ts";
import type { MutagenConflict, SettleOutcome } from "./settle/conflictSettler.ts";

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
  /**
   * Settles conflicts by the precedence chain, replacing files in place; what it cannot
   * settle goes the old way (`resolve`). Absent: everything goes the old way.
   */
  readonly settle?: (
    conflicts: ReadonlyArray<MutagenConflict>,
    handoff: boolean,
  ) => Promise<SettleOutcome>;
  /** Keeps a losing local file outside the folder when settling the old way. */
  readonly keep?: ResolveInput["keep"];
  /** After a cycle with no conflicts: remember what both sides agreed on. */
  readonly agreed?: () => void;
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
/** A `run_on_local` window whose after-barrier never came closes on its own after this. */
const HANDOFF_TIMEOUT_MS = 60_000;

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
  /** Roots settled when this many cycles had finished; `nudged` once the next one still showed them. */
  private resolvedAtCycle = new Map<string, { at: number; nudged: boolean }>();
  /** Goes up whenever Mutagen's loop starts over and its cycle count with it. */
  private loopEpoch = 0;
  private problemKeys = new Set<string>();
  private readonly hygieneKeys = new Set<string>();
  private closed = false;
  /** A `run_on_local` command runs in this folder: no cycles of ours, no settling until it ends. */
  private handoff = false;
  /** The command exited: what is left of the window settles its clashes as the command's. */
  private handoffExited = false;
  private handoffTimer: ReturnType<typeof setTimeout> | null = null;
  private latestSession: MutagenSession | null = null;
  private settling: Promise<void> | null = null;
  private settleAgain: boolean | null = null;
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
    this.reportHygiene();
    try {
      this.watcher = this.deps.watch({
        root: binding.localPath,
        onBatch: (paths, firstAt) => this.onBatch(paths, firstAt),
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
    if (this.handoffTimer !== null) clearTimeout(this.handoffTimer);
    this.handoffTimer = null;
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
    this.restartLoop();
    this.cyclesSeen = null;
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
    // Mutagen leaves the count out while it is 0, which it is again whenever its loop starts over.
    const cycles = session.successfulCycles ?? 0;
    if (
      session.paused === true ||
      session.alpha.connected !== true ||
      session.beta.connected !== true ||
      (this.latestSession !== null && session.identifier !== this.latestSession.identifier) ||
      (this.cyclesSeen !== null && cycles < this.cyclesSeen)
    ) {
      this.restartLoop();
    }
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
    this.latestSession = session;
    this.reportProblems(session);
    if (completed && (session.conflicts ?? []).length === 0) {
      this.deps.agreed?.();
      // A clean cycle after the command: its changes are on both sides, its window is done.
      if (this.handoffExited) this.endHandoff();
    }
    // Mid-command clashes wait for the command's after-barrier, which settles them as a handoff;
    // after the command, clashes its barrier could not settle (a dropped link) still are.
    if (!this.handoff) void this.settleNow(false);
    else if (this.handoffExited) void this.settleNow(true);
  }

  /** Delivers the watcher's pending changes now, so a flush carries them. */
  flushPending(): void {
    this.watcher?.flushPending();
  }

  /** Re-reads git's locks now; a hold whose lock is gone ends at once. */
  recheckGit(): void {
    if (this.watcher?.recheckGit() === false) this.onGitBusy(false);
  }

  /**
   * A `run_on_local` command is about to run here: until `endHandoff`, this side starts no cycles
   * of its own and leaves conflicts alone, and conflicts settled then go to this computer.
   */
  beginHandoff(): void {
    if (this.closed) return;
    this.handoff = true;
    this.handoffExited = false;
    if (this.handoffTimer !== null) clearTimeout(this.handoffTimer);
    // Outlasts the longest command; its exit shortens this to `HANDOFF_TIMEOUT_MS`.
    this.handoffTimer = setTimeout(
      () => this.endHandoff(),
      FWAI_RUN_ON_LOCAL_MAX_TIMEOUT_MS + HANDOFF_TIMEOUT_MS,
    );
  }

  /**
   * The command exited, or its after-barrier ended with clashes open: a clean after-barrier, the
   * first clean cycle or this timeout closes the window.
   */
  armHandoffTimeout(): void {
    if (!this.handoff) return;
    this.handoffExited = true;
    if (this.handoffTimer !== null) clearTimeout(this.handoffTimer);
    this.handoffTimer = setTimeout(() => this.endHandoff(), HANDOFF_TIMEOUT_MS);
  }

  inHandoff(): boolean {
    return this.handoff;
  }

  endHandoff(): void {
    if (this.handoffTimer !== null) clearTimeout(this.handoffTimer);
    this.handoffTimer = null;
    if (!this.handoff) return;
    this.handoff = false;
    this.handoffExited = false;
    if (this.owedTrigger) this.requestCycle();
    void this.settleNow(false);
  }

  /**
   * Settles the conflicts the latest session report shows; `handoff` settles them as the
   * `run_on_local` window's. One settlement runs at a time; a call during one runs again after it.
   */
  settleNow(handoff = this.handoff): Promise<void> {
    if (this.settling !== null) {
      this.settleAgain = (this.settleAgain ?? false) || handoff;
      return this.settling;
    }
    const run = async (asHandoff: boolean): Promise<void> => {
      const session = this.latestSession;
      if (session !== null && !this.closed) {
        await this.settleConflicts(session, this.now().getTime(), asHandoff).catch(
          (error: unknown) =>
            this.controls.log("settling sync conflicts failed", {
              bindingId: this.controls.binding().id,
              error: error instanceof Error ? error.message : String(error),
            }),
        );
      }
      const again = this.settleAgain;
      this.settleAgain = null;
      if (again !== null) return run(again);
    };
    this.settling = run(handoff).finally(() => {
      this.settling = null;
    });
    return this.settling;
  }

  /**
   * Re-reads the whole folder now and judges every deletion found, even inside the window where
   * deletions are taken as Mutagen's own writes: after a local command ran, they are the
   * command's. A batch past the guard is held as usual. Returns the hold it leaves.
   */
  rescanNow(): FwaiSyncHold | null {
    if (this.closed) return this.hold();
    // The command exited, so a git it ran has let go of its locks: no settle wait.
    this.recheckGit();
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
    if (!this.closed) {
      this.tree.rescan();
      this.reportHygiene();
    }
    return this.hold();
  }

  /** Cycle counts from before belong to a loop that is gone: settlements waiting on them end. */
  private restartLoop() {
    this.loopEpoch++;
    this.resolvedAtCycle.clear();
  }

  private requestCycle() {
    if (this.wantsPause()) return;
    if (this.handoff || this.watcher?.gitBusy() === true) {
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

  private onBatch(paths: ReadonlySet<string>, firstAt: number) {
    if (this.closed) return;
    const change = this.tree.update(paths);
    // Judged by when the batch began, not when the watcher's quiet wait delivered it.
    const fromCloud = Math.min(firstAt, this.now().getTime()) < this.localWritesUntil;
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

  /** Whether any of `conflicts` is still this side's to settle, not given up on and left to the user. */
  settles(conflicts: ReadonlyArray<{ readonly root: string }>): boolean {
    const now = this.now().getTime();
    return conflicts.some((conflict) => this.withinRetries(conflict.root, now));
  }

  private withinRetries(root: string, now: number) {
    const attempts = this.conflictAttempts.get(root);
    if (attempts === undefined || now - attempts.firstAt > CONFLICT_RETRY_WINDOW_MS) return true;
    return attempts.count < CONFLICT_RETRY_LIMIT;
  }

  private async settleConflicts(session: MutagenSession, now: number, handoff: boolean) {
    const conflicts = session.conflicts ?? [];
    const cycles = session.successfulCycles ?? 0;
    // A root settled earlier waits for a cycle that started after the settlement to show whether
    // that worked. The first cycle to finish may have been under way already and still show it.
    const unconfirmed: Array<{ nudged: boolean }> = [];
    for (const [root, guard] of this.resolvedAtCycle) {
      const shown = conflicts.some((conflict) => conflict.root === root);
      if (cycles > guard.at + 1 || (cycles > guard.at && !shown)) {
        this.resolvedAtCycle.delete(root);
      } else if (cycles === guard.at + 1 && !guard.nudged) {
        unconfirmed.push(guard);
      }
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
    // Still shown: make sure the cycle that tells comes, in case the settlement's own request
    // was taken by the cycle already under way.
    if (unconfirmed.length > 0) {
      for (const guard of unconfirmed) guard.nudged = true;
      this.controls.trigger();
    }
    const due = conflicts.filter(
      (conflict) =>
        !this.resolvedAtCycle.has(conflict.root) && this.withinRetries(conflict.root, now),
    );
    if (due.length === 0) return;
    const countAttempt = (root: string) => {
      const attempts = this.conflictAttempts.get(root);
      this.conflictAttempts.set(
        root,
        attempts === undefined || now - attempts.firstAt > CONFLICT_RETRY_WINDOW_MS
          ? { count: 1, firstAt: now }
          : { count: attempts.count + 1, firstAt: attempts.firstAt },
      );
    };
    const epoch = this.loopEpoch;
    let legacy: ReadonlyArray<MutagenConflict> = due;
    if (this.deps.settle !== undefined) {
      const outcome = await this.deps.settle(due, handoff).catch((error: unknown) => {
        // The link dropped or the cloud refused: the conflicts stay for the next cycle. Settling
        // the old way here would hand the cloud's version a win the chain did not give it.
        this.controls.log("settling sync conflicts failed; trying again after the next cycle", {
          bindingId: this.controls.binding().id,
          error: error instanceof Error ? error.message : String(error),
        });
        return null;
      });
      legacy = outcome?.unsupported ?? [];
      if (outcome !== null) {
        // Lossless settlements do not count against the retry limit.
        for (const settled of outcome.settled) if (!settled.silent) countAttempt(settled.root);
        for (const path of outcome.removedLocally) {
          if (gitRepoOf(path) === null) this.expectedDeletions.add(path);
        }
        for (const event of outcome.events) this.controls.emitEvent(event);
      }
    }
    if (legacy.length > 0) this.settleTheOldWay(legacy, now, countAttempt);
    // Counted now, not before settling: cycles that finished while it ran saw the old files. A
    // loop that started over meanwhile has a count of its own, with nothing to wait for.
    if (epoch === this.loopEpoch) {
      const at = this.cyclesSeen ?? cycles;
      for (const conflict of due) this.resolvedAtCycle.set(conflict.root, { at, nudged: false });
    }
    // The session does not watch this folder: ask for the cycle that confirms the settlement.
    this.controls.trigger();
  }

  /** The cloud's version, the local one moved aside: for what cannot be replaced in place. */
  private settleTheOldWay(
    conflicts: ReadonlyArray<MutagenConflict>,
    now: number,
    countAttempt: (root: string) => void,
  ) {
    const projected = projectStatus({
      bindingId: this.controls.binding().id,
      session: { ...this.latestSession!, conflicts: [...conflicts] },
      bindingPaused: false,
      initialSyncDone: true,
      managerError: null,
      now: new Date(now).toISOString(),
    }).conflicts;
    for (const conflict of projected) {
      countAttempt(conflict.root);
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
        conflicts: projected,
        device: this.deps.device,
        now: this.now(),
        ...(this.deps.keep === undefined ? {} : { keep: this.deps.keep }),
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
          winner: "cloud",
          ...(result.copy === undefined ? {} : { copy: result.copy }),
        });
      } else if (result.savedBranches.length > 0) {
        // Only a kept branch is news: an index, log or FETCH_HEAD clash loses nothing.
        this.controls.emitEvent({
          type: "git-diverged",
          repo: result.repo,
          savedBranches: result.savedBranches,
          paths: result.paths,
          winner: "cloud",
        });
      }
    }
  }

  /** `.git` files pointing at an absolute git directory mean nothing on the other machine. */
  private reportHygiene() {
    for (const problem of gitdirProblems(this.controls.binding().localPath)) {
      if (this.hygieneKeys.has(problem.path)) continue;
      this.hygieneKeys.add(problem.path);
      this.controls.emitEvent({
        type: "problem",
        side: "local",
        path: problem.path,
        kind: "other",
        message: problem.message,
      });
    }
  }
}
