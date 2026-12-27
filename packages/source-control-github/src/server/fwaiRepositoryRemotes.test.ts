// oxlint-disable effecttsgo/node-builtin-import -- builds a real repository and worktrees on disk
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";

import * as FwaiRepositoryRemotes from "./fwaiRepositoryRemotes.ts";

function git(cwd: string, ...args: string[]) {
  const result = NodeChildProcess.spawnSync("git", args, { cwd, encoding: "utf8" });
  if (result.status !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
}

const makeRepository = Effect.acquireRelease(
  Effect.sync(() => {
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "fwai-repository-remotes-"));
    const repo = NodePath.join(root, "repo");
    NodeFS.mkdirSync(repo);
    git(repo, "init", "--initial-branch=main", "--template=");
    git(
      repo,
      "-c",
      "user.email=t@example.com",
      "-c",
      "user.name=T",
      "commit",
      "--allow-empty",
      "-m",
      "a",
    );
    git(repo, "remote", "add", "origin", "git@github.com:acme/web.git");
    const worktrees = Array.from({ length: 10 }, (_, index) => {
      const cwd = NodePath.join(root, `w${index}`);
      git(repo, "worktree", "add", "-b", `w${index}`, cwd);
      return cwd;
    });
    return { root, repo, worktrees };
  }),
  ({ root }) => Effect.sync(() => NodeFS.rmSync(root, { recursive: true, force: true })),
);

it.layer(NodeServices.layer)("fwaiRepositoryRemotes", (it) => {
  it.effect(
    "reads a repository's remotes once for all its worktrees until its config changes",
    () =>
      Effect.gen(function* () {
        const { repo, worktrees } = yield* makeRepository;
        const remotes = yield* FwaiRepositoryRemotes.make();
        let reads = 0;
        let listing = "origin\tgit@github.com:acme/web.git (fetch)\n";
        const read = Effect.sync(() => {
          reads += 1;
          return { remotes: listing, resolved: "" };
        });
        const remoteUrl = "git@github.com:acme/web.git";

        yield* Effect.forEach(worktrees, (cwd) => remotes(cwd, remoteUrl, read), {
          concurrency: "unbounded",
        });
        yield* Effect.forEach(worktrees, (cwd) => remotes(cwd, remoteUrl, read));
        assert.strictEqual(reads, 1);

        // Another remote URL for the same checkout is its own entry.
        yield* remotes(worktrees[0]!, "https://github.com/acme/web.git", read);
        assert.strictEqual(reads, 2);

        // gh writes gh-resolved, and set-url rewrites config: both are read again.
        git(repo, "config", "remote.origin.gh-resolved", "base");
        yield* remotes(worktrees[3]!, remoteUrl, read);
        assert.strictEqual(reads, 3);

        yield* TestClock.adjust("5 minutes");
        yield* remotes(worktrees[4]!, remoteUrl, read);
        assert.strictEqual(reads, 4);

        // A listing with no remote, such as from a failed git, is read again next time.
        listing = "";
        git(repo, "remote", "set-url", "origin", "git@github.com:acme/other.git");
        yield* remotes(worktrees[5]!, remoteUrl, read);
        yield* remotes(worktrees[5]!, remoteUrl, read);
        assert.strictEqual(reads, 6);
      }),
  );

  it.effect("keeps a worktree with its own config apart from the others", () =>
    Effect.gen(function* () {
      const { repo, worktrees } = yield* makeRepository;
      const remotes = yield* FwaiRepositoryRemotes.make();
      git(repo, "config", "extensions.worktreeConfig", "true");
      git(worktrees[1]!, "config", "--worktree", "remote.origin.gh-resolved", "base");
      const answers = worktrees
        .slice(0, 3)
        .map((cwd) =>
          remotes(
            cwd,
            "git@github.com:acme/web.git",
            Effect.succeed({ remotes: `origin\t${cwd} (fetch)\n`, resolved: "" }),
          ),
        );

      const [first, own, third] = yield* Effect.all(answers);
      assert.strictEqual(own?.remotes, `origin\t${worktrees[1]} (fetch)\n`);
      assert.strictEqual(third?.remotes, first?.remotes);
    }),
  );
});
