// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date -- Builds real folders to settle conflicts in; file names carry a fixed local time.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import type { FwaiSyncConflict } from "@t3tools/contracts";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import {
  conflictCopyPath,
  conflictStamp,
  deviceLabel,
  gitRepoOf,
  resolveConflicts,
} from "./conflictResolver.ts";

let root: string;
const NOW = new Date(2026, 11, 13, 10, 15, 0);
const SHA_LOCAL = "a".repeat(40);

const write = (relative: string, content: string) => {
  const path = NodePath.join(root, relative);
  NodeFS.mkdirSync(NodePath.dirname(path), { recursive: true });
  NodeFS.writeFileSync(path, content);
};
const read = (relative: string) => NodeFS.readFileSync(NodePath.join(root, relative), "utf8");
const exists = (relative: string) => NodeFS.existsSync(NodePath.join(root, relative));

const conflict = (path: string, kind: string | null = "file"): FwaiSyncConflict => ({
  root: path,
  localChanges: [{ path, kind }],
  cloudChanges: [{ path, kind: "file" }],
});

beforeEach(() => {
  root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "fwai-sync-conflict-"));
});
afterEach(() => {
  NodeFS.rmSync(root, { recursive: true, force: true });
});

describe("conflict copy names", () => {
  it("puts the device and time before the extension", () => {
    expect(conflictCopyPath("src/app.ts", "mac", "20261213-101500")).toBe(
      "src/app.conflict-mac-20261213-101500.ts",
    );
    expect(conflictCopyPath("archive.tar.gz", "mac", "t")).toBe("archive.tar.conflict-mac-t.gz");
    expect(conflictCopyPath(".env", "mac", "t")).toBe(".env.conflict-mac-t");
    expect(conflictCopyPath("Makefile", "mac", "t")).toBe("Makefile.conflict-mac-t");
  });

  it("uses local time and a file-safe host name", () => {
    expect(conflictStamp(NOW)).toBe("20261213-101500");
    expect(deviceLabel("Zoe's MacBook Pro.local")).toBe("Zoe-s-MacBook-Pro");
    expect(deviceLabel("...")).toBe("device");
  });

  it("finds the repository of a path inside .git", () => {
    expect(gitRepoOf(".git/refs/heads/main")).toBe("");
    expect(gitRepoOf("packages/lib/.git/index")).toBe("packages/lib");
    expect(gitRepoOf("src/git.ts")).toBeNull();
  });
});

describe("resolveConflicts", () => {
  it("moves the local version aside so the cloud's comes down", () => {
    write("notes/both-edit.txt", "LOCAL");
    const results = resolveConflicts({
      localPath: root,
      conflicts: [conflict("notes/both-edit.txt")],
      device: "mac",
      now: NOW,
    });
    expect(results).toEqual([
      {
        type: "conflict-resolved",
        root: "notes/both-edit.txt",
        path: "notes/both-edit.txt",
        savedAs: "notes/both-edit.conflict-mac-20261213-101500.txt",
        device: "mac",
      },
    ]);
    expect(exists("notes/both-edit.txt")).toBe(false);
    expect(read("notes/both-edit.conflict-mac-20261213-101500.txt")).toBe("LOCAL");
  });

  it("never overwrites an earlier conflict copy", () => {
    write("a.txt", "SECOND");
    write("a.conflict-mac-20261213-101500.txt", "FIRST");
    const [result] = resolveConflicts({
      localPath: root,
      conflicts: [conflict("a.txt")],
      device: "mac",
      now: NOW,
    });
    expect(result).toMatchObject({ savedAs: "a.conflict-mac-20261213-101500-2.txt" });
    expect(read("a.conflict-mac-20261213-101500.txt")).toBe("FIRST");
    expect(read("a.conflict-mac-20261213-101500-2.txt")).toBe("SECOND");
  });

  it("keeps each losing local branch tip as a fwai-conflict branch and drops the clashing git files", () => {
    write(".git/HEAD", "ref: refs/heads/main\n");
    write(".git/refs/heads/main", `${SHA_LOCAL}\n`);
    write(".git/index", "local index");
    write(".git/logs/refs/heads/main", "log");
    write(".git/objects/aa/rest", "object");
    const results = resolveConflicts({
      localPath: root,
      conflicts: [
        conflict(".git/refs/heads/main"),
        conflict(".git/index"),
        conflict(".git/logs/refs/heads/main"),
      ],
      device: "mac",
      now: NOW,
    });
    expect(results).toEqual([
      {
        type: "git-diverged",
        roots: [".git/refs/heads/main", ".git/index", ".git/logs/refs/heads/main"],
        repo: "",
        savedBranches: [{ branch: "fwai-conflict/main-mac-20261213-101500", commit: SHA_LOCAL }],
        paths: [".git/index", ".git/logs/refs/heads/main", ".git/refs/heads/main"],
      },
    ]);
    expect(read(".git/refs/heads/fwai-conflict/main-mac-20261213-101500")).toBe(`${SHA_LOCAL}\n`);
    expect(exists(".git/refs/heads/main")).toBe(false);
    expect(exists(".git/index")).toBe(false);
    // Objects never clash and stay.
    expect(read(".git/objects/aa/rest")).toBe("object");
  });

  it("keeps a detached local HEAD and handles nested repositories", () => {
    write("lib/.git/HEAD", `${SHA_LOCAL}\n`);
    const [result] = resolveConflicts({
      localPath: root,
      conflicts: [conflict("lib/.git/HEAD")],
      device: "mac",
      now: NOW,
    });
    expect(result).toMatchObject({
      type: "git-diverged",
      repo: "lib",
      savedBranches: [{ branch: "fwai-conflict/HEAD-mac-20261213-101500", commit: SHA_LOCAL }],
    });
    expect(read("lib/.git/refs/heads/fwai-conflict/HEAD-mac-20261213-101500")).toBe(
      `${SHA_LOCAL}\n`,
    );
  });

  it("reports a conflict with nothing local to keep", () => {
    const [result] = resolveConflicts({
      localPath: root,
      conflicts: [conflict("gone.txt", null)],
      device: "mac",
      now: NOW,
    });
    expect(result).toMatchObject({ type: "conflict-resolved", savedAs: null });
  });
});
