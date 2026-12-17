// oxlint-disable effecttsgo/node-builtin-import -- Creates real git lock files for the watcher.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { watchGitActivity } from "./gitActivity.ts";

let workspace: string;

beforeEach(() => {
  workspace = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "fwai-sync-git-"));
  NodeFS.mkdirSync(NodePath.join(workspace, "app", ".git"), { recursive: true });
  NodeFS.mkdirSync(NodePath.join(workspace, "group", "lib", ".git"), { recursive: true });
});
afterEach(() => {
  NodeFS.rmSync(workspace, { recursive: true, force: true });
});

describe("watchGitActivity", () => {
  it("is busy while a repository holds a git lock, and for a moment after", async () => {
    let now = 1_000_000;
    const activity = watchGitActivity({
      workspaceRoot: workspace,
      settleMs: 500,
      pollMs: 10,
      now: () => now,
    });
    try {
      const started = vi.fn();
      activity.onBusy(started);
      expect(activity.isBusy()).toBe(false);
      const lock = NodePath.join(workspace, "group", "lib", ".git", "index.lock");
      NodeFS.writeFileSync(lock, "");
      NodeFS.utimesSync(lock, now / 1_000, now / 1_000);
      await vi.waitFor(() => expect(started).toHaveBeenCalledTimes(1));
      expect(activity.isBusy()).toBe(true);
      NodeFS.rmSync(lock);
      // Still busy right after the lock goes; quiet once the settle time has passed.
      await vi.waitFor(() => {
        expect(activity.isBusy()).toBe(true);
        now += 600;
        expect(activity.isBusy()).toBe(false);
      });
    } finally {
      activity.close();
    }
  });

  it("ignores a lock a crashed git left behind long ago", () => {
    const lock = NodePath.join(workspace, "app", ".git", "index.lock");
    NodeFS.writeFileSync(lock, "");
    NodeFS.utimesSync(lock, 1_000, 1_000);
    const activity = watchGitActivity({
      workspaceRoot: workspace,
      now: () => 1_000_000 + 60 * 60_000,
    });
    try {
      expect(activity.isBusy()).toBe(false);
    } finally {
      activity.close();
    }
  });
});
