// oxlint-disable effecttsgo/node-builtin-import -- Drives the real shell script against throwaway git repositories.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { describe, expect, it } from "vite-plus/test";

const script = NodePath.join(import.meta.dirname, "fwai-upstream-unmarked.sh");

const lines = (prefix: string, count: number) =>
  Array.from({ length: count }, (_, i) => `${prefix} ${i + 1}\n`).join("");

function makeRepo() {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "fwai-upstream-unmarked-"));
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
  const append = (path: string, content: string) =>
    NodeFS.appendFileSync(NodePath.join(root, path), content);

  git("init", "-q", "-b", "main");
  write("apps/server/src/ws.ts", lines("upstream", 3));
  write("apps/web/src/Chat.tsx", lines("upstream", 3));
  write("apps/server/src/fwai/hooks.ts", lines("upstream", 1));
  write("apps/server/src/FwaiThing.ts", lines("upstream", 1));
  write("docs/fwai/upstream.md", lines("upstream", 1));
  write("gone.ts", lines("upstream", 1));
  git("add", ".");
  git("commit", "-qm", "fork point");
  git("tag", "fork");

  // Counted: 3 plain lines, one of them starting with "++ ".
  append("apps/server/src/ws.ts", "added 1\n++ looks like a header\nadded 3\n");
  // Not counted: blank lines and every marker style.
  append(
    "apps/server/src/ws.ts",
    [
      "",
      "   ",
      "registerFwai(); // fwai: hook",
      "# fwai: shell hook",
      "/* fwai: block */",
      " * fwai: jsdoc line",
      "<!-- fwai: html -->",
      "-- fwai: sql",
      "",
    ].join("\n"),
  );
  append("apps/web/src/Chat.tsx", "{/* fwai: slot */}\n<FwaiSlot />\n");
  // Not counted: fwai directories and files, and files new since the fork point.
  append("apps/server/src/fwai/hooks.ts", lines("fork", 5));
  append("apps/server/src/FwaiThing.ts", lines("fork", 5));
  append("docs/fwai/upstream.md", lines("fork", 5));
  write("apps/server/src/new.ts", lines("fork", 5));
  git("mv", "gone.ts", "apps/server/src/fwai/moved.ts");
  git("add", ".");
  git("commit", "-qm", "fork work");

  return { root, git };
}

const run = (cwd: string, args: string[], env: NodeJS.ProcessEnv = process.env) =>
  NodeChildProcess.execFileSync(script, args, { cwd, encoding: "utf8", env });

describe("fwai-upstream-unmarked.sh", () => {
  it("counts unmarked, non-blank lines added to upstream files", () => {
    const { root } = makeRepo();
    try {
      const out = run(root, ["fork", "main", "--fork-point", "fork", "--files"]);
      expect(out).toContain(
        [
          "unmarked lines: 4",
          "upstream files: 2",
          "marked lines:   7",
          "files:",
          "3\tapps/server/src/ws.ts",
          "1\tapps/web/src/Chat.tsx",
        ].join("\n"),
      );
      expect(out).not.toContain("WARN");
    } finally {
      NodeFS.rmSync(root, { recursive: true, force: true });
    }
  });

  it("warns above the threshold without failing", () => {
    const { root } = makeRepo();
    try {
      expect(run(root, ["fork", "main", "--fork-point=fork", "--threshold", "3"])).toContain(
        "WARN: 4 unmarked lines in upstream files, above the threshold of 3\n",
      );
      expect(run(root, ["fork", "main", "--fork-point=fork", "--threshold=4"])).not.toContain(
        "WARN",
      );
    } finally {
      NodeFS.rmSync(root, { recursive: true, force: true });
    }
  });

  it("works in a bare repository", () => {
    const { root } = makeRepo();
    const bare = `${root}.git`;
    try {
      NodeChildProcess.execFileSync("git", ["clone", "-q", "--bare", root, bare]);
      const out = run(NodeOS.tmpdir(), ["fork", "main", "--fork-point", "fork"], {
        ...process.env,
        GIT_DIR: bare,
      });
      expect(out).toContain("unmarked lines: 4\n");
    } finally {
      NodeFS.rmSync(root, { recursive: true, force: true });
      NodeFS.rmSync(bare, { recursive: true, force: true });
    }
  });
});
