// oxlint-disable effecttsgo/node-builtin-import -- Drives the real shell script against throwaway git repositories.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { describe, expect, it } from "vite-plus/test";

const script = NodePath.join(import.meta.dirname, "fwai-upstream-conflicts.sh");

const lines = (from: number, to: number) =>
  Array.from({ length: to - from + 1 }, (_, i) => `line ${from + i}\n`).join("");

function makeRepo() {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "fwai-upstream-conflicts-"));
  const git = (...args: string[]) =>
    NodeChildProcess.execFileSync("git", args, {
      cwd: root,
      encoding: "utf8",
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "t",
        GIT_AUTHOR_EMAIL: "t@example.com",
        GIT_COMMITTER_NAME: "t",
        GIT_COMMITTER_EMAIL: "t@example.com",
      },
    });
  const write = (path: string, content: string) => {
    NodeFS.mkdirSync(NodePath.dirname(NodePath.join(root, path)), { recursive: true });
    NodeFS.writeFileSync(NodePath.join(root, path), content);
  };
  const edit = (path: string, from: string, to: string) =>
    write(path, NodeFS.readFileSync(NodePath.join(root, path), "utf8").replace(from, to));
  const run = (...args: string[]) =>
    NodeChildProcess.execFileSync(script, args, { cwd: root, encoding: "utf8" });

  git("init", "-q", "-b", "main");
  write("apps/server/src/a.ts", lines(1, 40));
  write("apps/server/src/clean.ts", lines(1, 5));
  write("docs/gone.md", "old\n");
  write("root.txt", "root\n");
  git("add", ".");
  git("commit", "-qm", "base");

  git("checkout", "-qb", "upstream");
  edit("apps/server/src/a.ts", "line 2\n", "upstream 2\n");
  edit("apps/server/src/a.ts", "line 30\n", "upstream 30\n");
  git("rm", "-q", "docs/gone.md");
  edit("root.txt", "root\n", "upstream root\n");
  git("commit", "-qam", "upstream");

  git("checkout", "-q", "main");
  edit("apps/server/src/a.ts", "line 2\n", "fork 2\n");
  edit("apps/server/src/a.ts", "line 30\n", "fork 30\n");
  edit("apps/server/src/clean.ts", "line 1\n", "fork 1\n");
  edit("docs/gone.md", "old\n", "kept by the fork\n");
  edit("root.txt", "root\n", "fork root\n");
  git("commit", "-qam", "fork");

  return { root, git, run };
}

describe("fwai-upstream-conflicts.sh", () => {
  it("counts conflicted files and blocks by directory without touching the checkout", () => {
    const { root, git, run } = makeRepo();
    try {
      NodeFS.writeFileSync(NodePath.join(root, "untracked.txt"), "keep\n");
      const status = git("status", "--porcelain");
      const index = NodeFS.readFileSync(NodePath.join(root, ".git/index"));

      expect(run("HEAD", "upstream", "--files")).toContain(
        [
          "conflicted files: 3",
          "conflict blocks:  4",
          "by directory:",
          "   files blocks  directory",
          "       1      2  apps/server",
          "       1      1  .",
          "       1      1  docs",
          "files:",
          "2\tapps/server/src/a.ts",
          "1\tdocs/gone.md",
          "1\troot.txt",
        ].join("\n"),
      );
      expect(JSON.parse(run("main", "upstream", "--json"))).toMatchObject({
        files: 3,
        blocks: 4,
        conflicts: [
          { path: "apps/server/src/a.ts", blocks: 2 },
          { path: "docs/gone.md", blocks: 1 },
          { path: "root.txt", blocks: 1 },
        ],
      });

      expect(git("status", "--porcelain")).toBe(status);
      expect(NodeFS.readFileSync(NodePath.join(root, ".git/index")).equals(index)).toBe(true);
    } finally {
      NodeFS.rmSync(root, { recursive: true, force: true });
    }
  });

  it("reports zero for a clean merge", () => {
    const { root, run } = makeRepo();
    try {
      expect(JSON.parse(run("upstream", "main~1", "--json"))).toMatchObject({
        files: 0,
        blocks: 0,
        conflicts: [],
      });
    } finally {
      NodeFS.rmSync(root, { recursive: true, force: true });
    }
  });
});
