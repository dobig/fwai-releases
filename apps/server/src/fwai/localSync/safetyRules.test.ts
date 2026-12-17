// oxlint-disable effecttsgo/node-builtin-import -- Builds a real folder for the tree.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { describe, expect, it } from "vite-plus/test";

import { LocalTree, makeIgnoreMatcher } from "./localTree.ts";
import { describeProblem, exceedsDeletionGuard } from "./safetyRules.ts";

describe("exceedsDeletionGuard", () => {
  const guard = { maxCount: 200, maxFraction: 0.25, minCount: 20 };

  it("holds a batch over the absolute count, whatever the folder's size", () => {
    expect(exceedsDeletionGuard(201, 100_000, guard)).toBe(true);
    expect(exceedsDeletionGuard(200, 100_000, guard)).toBe(false);
  });

  it("holds a large share of the folder once the batch is big enough to matter", () => {
    expect(exceedsDeletionGuard(99, 100, guard)).toBe(true);
    expect(exceedsDeletionGuard(20, 79, guard)).toBe(true);
    expect(exceedsDeletionGuard(19, 20, guard)).toBe(false);
    expect(exceedsDeletionGuard(20, 100, guard)).toBe(false);
  });

  it("never holds nothing", () => {
    expect(exceedsDeletionGuard(0, 0)).toBe(false);
  });
});

describe("describeProblem", () => {
  it("names case clashes and absolute symlinks in plain words", () => {
    expect(
      describeProblem({
        side: "local",
        path: "a.txt",
        error: "unable to create file: unable to relocate staged file: file exists",
      }),
    ).toMatchObject({ kind: "case-conflict" });
    expect(
      describeProblem({
        side: "cloud",
        path: "link",
        error: "invalid symbolic link: target is absolute",
      }),
    ).toMatchObject({ kind: "absolute-symlink" });
    expect(
      describeProblem({ side: "cloud", path: "x", error: "open x: permission denied" }),
    ).toMatchObject({ kind: "permission-denied" });
    expect(describeProblem({ side: "cloud", path: "y", error: "boom" }).message).toContain("boom");
  });

  it("explains names and paths Windows cannot hold, keeping kinds older clients know", () => {
    const onWindows = (path: string, error: string) =>
      describeProblem({ side: "local", path, error }, "win32");
    for (const path of ["src/CON", "aux.txt", "a/nul.tar.gz", "COM1", "lpt9.log"]) {
      expect(onWindows(path, "The parameter is incorrect.")).toMatchObject({
        kind: "other",
        message: expect.stringContaining("reserved device name"),
      });
    }
    for (const path of ["notes: draft.md", "what?.txt", 'say "hi"', "a\b"]) {
      expect(
        onWindows(path, "The filename, directory name, or volume label syntax is incorrect."),
      ).toMatchObject({
        kind: "other",
        message: expect.stringContaining("character Windows refuses"),
      });
    }
    expect(onWindows("dir./x", "boom").message).toContain("ends with a dot or a space");
    expect(onWindows("trailing ", "boom").message).toContain("ends with a dot or a space");
    expect(
      onWindows("a/very/deep/file.ts", "open ...: The filename or extension is too long.").message,
    ).toContain("too long a path");
    // Ordinary names keep the usual wording, and Windows' "Access is denied" is a permission.
    expect(onWindows("CONSOLE.md", "Access is denied.").kind).toBe("permission-denied");
    expect(onWindows("src/a.ts", "file exists").kind).toBe("case-conflict");
    expect(onWindows("中文 目录/文件.txt", "boom")).toMatchObject({ kind: "other" });
    expect(onWindows("中文 目录/文件.txt", "boom").message).not.toContain("Windows");
  });

  it("does not blame Windows on other systems or on the cloud side", () => {
    expect(
      describeProblem({ side: "local", path: "a:b", error: "boom" }, "darwin").message,
    ).not.toContain("Windows");
    expect(
      describeProblem({ side: "cloud", path: "CON", error: "boom" }, "win32").message,
    ).not.toContain("Windows");
  });
});

describe("LocalTree", () => {
  it("counts the files a deleted folder held, skipping ignored paths and .git", () => {
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "fwai-sync-tree-"));
    try {
      for (const file of [
        "src/a.ts",
        "src/b.ts",
        "README.md",
        "node_modules/x/i.js",
        ".git/HEAD",
      ]) {
        NodeFS.mkdirSync(NodePath.dirname(NodePath.join(root, file)), { recursive: true });
        NodeFS.writeFileSync(NodePath.join(root, file), "x");
      }
      const tree = new LocalTree(root, makeIgnoreMatcher(["node_modules"]));
      tree.rescan();
      expect(tree.snapshot().toSorted()).toEqual(["README.md", "src/a.ts", "src/b.ts"]);
      NodeFS.rmSync(NodePath.join(root, "src"), { recursive: true });
      NodeFS.writeFileSync(NodePath.join(root, "new.md"), "x");
      expect(tree.update(["src", "new.md"])).toEqual({
        added: ["new.md"],
        deleted: ["src/a.ts", "src/b.ts"],
        totalBefore: 3,
      });
    } finally {
      NodeFS.rmSync(root, { recursive: true, force: true });
    }
  });

  it("matches Mutagen-style ignores", () => {
    const ignored = makeIgnoreMatcher(["dist", "*.log", "/tmp", "docs/generated", "!keep"]);
    expect(ignored("packages/a/dist/x.js")).toBe(true);
    expect(ignored("logs/run.log")).toBe(true);
    expect(ignored("tmp/a")).toBe(true);
    expect(ignored("docs/generated/a.md")).toBe(true);
    expect(ignored("docs/guide.md")).toBe(false);
    expect(ignored("a/.git/index")).toBe(true);
  });
});
