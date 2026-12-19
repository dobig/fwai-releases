// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-timers -- Watches `.git` directories with inotify (fs.watch) and polls on timers.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { isOwnLock } from "./settle/atomicFile.ts";

/**
 * Git activity in synced folders. While a git command holds one of its locks in a
 * repository, sync stays away: otherwise a `stash`, `checkout` or `rebase` here would sweep up
 * files arriving from the laptop mid-command, and half-written refs would travel the other way.
 */

/** Locks git takes at the top of `.git` for commands that rewrite the index, HEAD or refs. */
const GIT_LOCK_NAMES = [
  "index.lock",
  "HEAD.lock",
  "packed-refs.lock",
  "config.lock",
  "shallow.lock",
] as const;

export interface GitActivityOptions {
  /** Repositories are found at most two levels below this folder. */
  readonly workspaceRoot: string;
  /** Sync stays away this long after the last lock goes, as one command may take several. */
  readonly settleMs?: number;
  /** Locks older than this are treated as left behind by a crashed git and ignored. */
  readonly staleLockMs?: number;
  readonly rescanMs?: number;
  readonly pollMs?: number;
  readonly now?: () => number;
}

export interface GitActivity {
  readonly isBusy: () => boolean;
  /** Called when activity starts; returns an unsubscribe. */
  readonly onBusy: (listener: () => void) => () => void;
  readonly close: () => void;
}

const findRepos = (root: string) => {
  const repos: Array<string> = [];
  const look = (dir: string, depth: number) => {
    let entries: Array<NodeFS.Dirent>;
    try {
      entries = NodeFS.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const path = NodePath.join(dir, entry.name);
      if (entry.name === ".git") repos.push(path);
      else if (depth > 0 && entry.name !== "node_modules" && !entry.name.startsWith(".")) {
        look(path, depth - 1);
      }
    }
  };
  look(root, 2);
  return repos;
};

export const watchGitActivity = (options: GitActivityOptions): GitActivity => {
  const settleMs = options.settleMs ?? 1_000;
  const staleLockMs = options.staleLockMs ?? 10 * 60_000;
  const now = options.now ?? Date.now;
  const listeners = new Set<() => void>();
  const watchers = new Map<string, NodeFS.FSWatcher>();
  let locked = false;
  let busyUntil = 0;

  const anyLock = () => {
    for (const gitDir of watchers.keys()) {
      for (const name of GIT_LOCK_NAMES) {
        const path = NodePath.join(gitDir, name);
        // A conflict settling swaps a git file in under its lock; that is not a git command.
        if (isOwnLock(path)) continue;
        try {
          const stat = NodeFS.statSync(path);
          if (now() - stat.mtimeMs < staleLockMs) return true;
        } catch {
          continue;
        }
      }
    }
    return false;
  };

  const check = () => {
    const nowLocked = anyLock();
    if (nowLocked && !locked) {
      locked = true;
      for (const listener of listeners) listener();
    }
    if (nowLocked) return;
    if (locked) {
      locked = false;
      busyUntil = now() + settleMs;
    }
  };

  const rescan = () => {
    const found = new Set(findRepos(options.workspaceRoot));
    for (const [gitDir, watcher] of watchers) {
      if (found.has(gitDir)) continue;
      watcher.close();
      watchers.delete(gitDir);
    }
    for (const gitDir of found) {
      if (watchers.has(gitDir)) continue;
      try {
        const watcher = NodeFS.watch(gitDir, (_event, name) => {
          if (name === null || String(name).endsWith(".lock")) check();
        });
        watcher.on("error", () => {
          watcher.close();
          watchers.delete(gitDir);
        });
        watchers.set(gitDir, watcher);
      } catch {
        continue;
      }
    }
    check();
  };

  rescan();
  const rescanTimer = setInterval(rescan, options.rescanMs ?? 15_000);
  // inotify can coalesce a lock's create and delete; a slow poll catches long commands anyway.
  const pollTimer = setInterval(check, options.pollMs ?? 500);
  rescanTimer.unref?.();
  pollTimer.unref?.();

  return {
    isBusy: () => locked || now() < busyUntil,
    onBusy: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    close: () => {
      clearInterval(rescanTimer);
      clearInterval(pollTimer);
      for (const watcher of watchers.values()) watcher.close();
      watchers.clear();
      listeners.clear();
    },
  };
};
