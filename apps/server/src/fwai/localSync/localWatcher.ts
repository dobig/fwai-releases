// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-timers, effecttsgo/global-date -- Watches the synced folder with fs.watch (FSEvents on macOS) and batches with timers.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { isOwnLock } from "../sync/settle/atomicFile.ts";

/**
 * Watches a synced folder for the app instead of Mutagen: the session's local side runs
 * with `--watch-mode-alpha=no-watch`, so local edits reach the cloud only when this watcher has
 * looked at them and asked for a cycle. That is what lets a mass deletion be held back before
 * Mutagen sees it, and lets a local git command finish before its files move.
 */

/** Top-level `.git` locks of commands that rewrite the index, HEAD or refs. */
const GIT_LOCKS = new Set([
  ".git/index.lock",
  ".git/HEAD.lock",
  ".git/packed-refs.lock",
  ".git/config.lock",
  ".git/shallow.lock",
]);
/** A lock older than this was left by a crashed git; it no longer holds sync back. */
const STALE_LOCK_MS = 10 * 60_000;

export interface LocalWatcherOptions {
  readonly root: string;
  /**
   * Relative paths that changed, after the folder was quiet for `quietMs` (or `maxWaitMs`);
   * `firstAt` is when the batch's first event arrived (epoch ms).
   */
  readonly onBatch: (paths: ReadonlySet<string>, firstAt: number) => void;
  /** A git command in the folder's own repository started (true) or ended (false). */
  readonly onGitBusy: (busy: boolean) => void;
  /** The watcher broke (folder gone, too many files); a rescan is the only safe answer. */
  readonly onError: (error: Error) => void;
  readonly quietMs?: number;
  readonly maxWaitMs?: number;
  /** How long sync waits after the last git lock goes. */
  readonly gitSettleMs?: number;
}

export interface LocalWatcher {
  readonly gitBusy: () => boolean;
  /** Delivers what is pending now, without waiting for quiet. */
  readonly flushPending: () => void;
  /**
   * Looks at git's locks now and, when none is held, ends the busy state at once instead of
   * after the settle wait: a command that just exited has released them. Returns busy.
   */
  readonly recheckGit: () => boolean;
  readonly close: () => void;
}

const lockHeld = (root: string) => {
  for (const lock of GIT_LOCKS) {
    const path = NodePath.join(root, lock);
    // Our own swap of a git file takes its lock; that is not a git command.
    if (isOwnLock(path)) continue;
    try {
      const stat = NodeFS.statSync(path);
      if (Date.now() - stat.mtimeMs < STALE_LOCK_MS) return true;
    } catch {
      continue;
    }
  }
  return false;
};

export const watchLocalFolder = (options: LocalWatcherOptions): LocalWatcher => {
  const quietMs = options.quietMs ?? 150;
  const maxWaitMs = options.maxWaitMs ?? 2_000;
  const gitSettleMs = options.gitSettleMs ?? 1_000;
  let pending = new Set<string>();
  let firstAt = 0;
  let quietTimer: ReturnType<typeof setTimeout> | null = null;
  let maxTimer: ReturnType<typeof setTimeout> | null = null;
  let settleTimer: ReturnType<typeof setTimeout> | null = null;
  let pollTimer: ReturnType<typeof setInterval> | null = null;
  let busy = false;
  let closed = false;

  const deliver = () => {
    if (quietTimer !== null) clearTimeout(quietTimer);
    if (maxTimer !== null) clearTimeout(maxTimer);
    quietTimer = null;
    maxTimer = null;
    if (pending.size === 0 || closed) return;
    const batch = pending;
    pending = new Set();
    options.onBatch(batch, firstAt);
  };

  const setBusy = (next: boolean) => {
    if (next === busy) return;
    busy = next;
    if (busy) {
      // FSEvents can merge a short lock's create and delete; a poll sees long commands end.
      pollTimer ??= setInterval(checkGit, 250);
    } else if (pollTimer !== null) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
    options.onGitBusy(busy);
  };

  const checkGit = () => {
    if (closed) return;
    if (lockHeld(options.root)) {
      if (settleTimer !== null) clearTimeout(settleTimer);
      settleTimer = null;
      setBusy(true);
      return;
    }
    if (!busy || settleTimer !== null) return;
    settleTimer = setTimeout(() => {
      settleTimer = null;
      if (!lockHeld(options.root)) setBusy(false);
    }, gitSettleMs);
  };

  const watcher = NodeFS.watch(options.root, { recursive: true }, (_event, name) => {
    if (closed) return;
    if (name === null) {
      options.onError(new Error("the folder watcher lost track of changes"));
      return;
    }
    const relative = String(name).split(NodePath.sep).join("/");
    if (GIT_LOCKS.has(relative) || relative === ".git") checkGit();
    // `.git` changes still need a cycle; the tree leaves them out of deletion counts.
    if (pending.size === 0) firstAt = Date.now();
    pending.add(relative);
    if (quietTimer !== null) clearTimeout(quietTimer);
    quietTimer = setTimeout(deliver, quietMs);
    maxTimer ??= setTimeout(deliver, maxWaitMs);
  });
  watcher.on("error", (error) => {
    if (!closed) options.onError(error);
  });
  checkGit();

  return {
    gitBusy: () => busy,
    flushPending: deliver,
    recheckGit: () => {
      if (closed) return busy;
      if (lockHeld(options.root)) {
        setBusy(true);
        return true;
      }
      if (settleTimer !== null) clearTimeout(settleTimer);
      settleTimer = null;
      setBusy(false);
      return false;
    },
    close: () => {
      closed = true;
      watcher.close();
      for (const timer of [quietTimer, maxTimer, settleTimer]) {
        if (timer !== null) clearTimeout(timer);
      }
      if (pollTimer !== null) clearInterval(pollTimer);
    },
  };
};
