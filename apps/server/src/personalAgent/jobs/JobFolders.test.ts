import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import * as ServerConfig from "../../config.ts";
import * as DelegatedWorktreeReclaim from "../../fwai/delegatedWorktreeReclaim.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../../orchestration-v2/ProjectStore.ts";
import * as GitVcsDriver from "../../vcs/GitVcsDriver.ts";
import * as JobFolders from "./JobFolders.ts";
import { type JobDetail, withJob, withRun } from "./jobModel.ts";
import { newJob } from "./jobOperations.ts";
import * as JobStore from "./JobStore.ts";

const OWNER = ThreadId.make("owner");
const THREAD = { projectId: "p", worktreePath: null, branch: null };
const layerTest = GitVcsDriver.layer.pipe(
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "fwai-job-folders-" })),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);
const owned = withRun(newJob({ name: "a", result: "a", now: 0 }), {
  id: 1,
  role: "owner",
  step: null,
  attempt: 1,
  threadId: OWNER,
  startKey: "run",
  status: "ok",
  startedAt: 0,
  endedAt: 0,
  wroteCode: true,
  result: null,
  body: {},
});

it.layer(layerTest)("the folder of a job's owner", (it) => {
  it.effect("has one name for its content, committed or not, and stays while the job is open", () =>
    Effect.gen(function* () {
      const git = yield* GitVcsDriver.GitVcsDriver;
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fileSystem.makeTempDirectoryScoped();
      const run = (...args: ReadonlyArray<string>) =>
        git.execute({ operation: "test", cwd: root, args }).pipe(Effect.map((r) => r.stdout));
      yield* run("init", "-q", "-b", "main");
      yield* run("config", "user.email", "a@b.c");
      yield* run("config", "user.name", "a");
      yield* fileSystem.writeFileString(path.join(root, "a.txt"), "one");
      yield* run("add", "a.txt");
      yield* run("commit", "-qm", "one");

      const worktrees = new Map<ThreadId, string>();
      let detail: JobDetail = owned;
      let workspaceRoot = root;
      const context = yield* Layer.build(
        JobFolders.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(GitVcsDriver.GitVcsDriver, git),
              Layer.succeed(ProjectionStore.ProjectionStoreV2, {
                getThreadShell: (id: ThreadId) =>
                  Effect.sync(() => ({ ...THREAD, worktreePath: worktrees.get(id) ?? null })),
                findThread: () => Effect.succeed(THREAD),
              } as unknown as ProjectionStore.ProjectionStoreV2["Service"]),
              Layer.succeed(ProjectStore.ProjectStoreV2, {
                get: () => Effect.sync(() => Option.some({ workspaceRoot })),
              } as unknown as ProjectStore.ProjectStoreV2["Service"]),
              Layer.succeed(
                DelegatedWorktreeReclaim.DelegatedWorktreeReclaim,
                {} as unknown as DelegatedWorktreeReclaim.DelegatedWorktreeReclaim["Service"],
              ),
              Layer.succeed(JobStore.JobStore, {
                ofThread: () => Effect.succeed([{ jobId: 1, role: "owner" }]),
                detail: () => Effect.sync(() => detail),
              } as unknown as JobStore.JobStore["Service"]),
            ),
          ),
        ),
      );
      const folders = Context.get(context, JobFolders.JobFolders);
      const committed = yield* folders.tree(owned);
      assert.equal(committed, (yield* run("rev-parse", "HEAD^{tree}")).trim());
      yield* fileSystem.writeFileString(path.join(root, "b.txt"), "two");
      const changed = yield* folders.tree(owned);
      assert.notEqual(changed, committed);
      // Looking stages nothing.
      assert.equal((yield* run("status", "--porcelain")).trim(), "?? b.txt");
      yield* run("add", "b.txt");
      yield* run("commit", "-qm", "two");
      assert.equal(yield* folders.tree(owned), changed);

      assert.isTrue(yield* folders.keeps(OWNER));
      assert.isFalse(yield* folders.keeps(ThreadId.make("an earlier owner")));
      detail = withJob(owned, { judgment: "done" });
      assert.isFalse(yield* folders.keeps(OWNER));

      const head = Effect.map(run("rev-parse", "HEAD"), (id) => id.trim());
      const onMain = yield* head;
      yield* run("checkout", "-qb", "feat");
      yield* run("commit", "-qm", "three", "--allow-empty");
      const elsewhere = yield* head;
      // Called like a commit, and on main, but no commit's name.
      yield* run("branch", "deadbee1", "main");
      const named = [
        onMain,
        onMain.slice(0, 7),
        elsewhere,
        "20261230",
        "deadbee1",
        "--all",
        "HEAD",
      ];
      assert.deepEqual(yield* folders.merged(owned, named), {
        kind: "read",
        branch: "main",
        commits: [onMain, onMain.slice(0, 7)],
      });
      // The remote's default is the main branch, as last fetched.
      yield* run("remote", "add", "origin", root);
      yield* run("update-ref", "refs/remotes/origin/feat", elsewhere);
      yield* run("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/feat");
      assert.deepEqual(yield* folders.merged(owned, [elsewhere]), {
        kind: "read",
        branch: "feat",
        commits: [elsewhere],
      });
      workspaceRoot = yield* fileSystem.makeTempDirectoryScoped();
      assert.deepEqual(yield* folders.merged(owned, [onMain]), { kind: "none" });

      // What a run made: new files in the folder, by its report; never leftovers or what is outside.
      const write = (file: string) =>
        Effect.andThen(
          fileSystem.makeDirectory(path.dirname(path.join(workspaceRoot, file)), {
            recursive: true,
          }),
          fileSystem.writeFileString(path.join(workspaceRoot, file), "x"),
        );
      const outside = path.join(root, "a.txt");
      const files = ["docs/报告.md", "notes.txt", "extra.csv", "more.csv", "tmp/a.md", "run.log"];
      for (const file of [...files, "node_modules/a.js"]) yield* write(file);
      yield* fileSystem.symlink(outside, path.join(workspaceRoot, "link.txt"));
      const made = (
        report: string,
        names: ReadonlyArray<string>,
        startedAt = 0,
        edited: ReadonlyArray<string> = names,
      ) =>
        Effect.map(
          folders.made(OWNER, { files: names, edited, report, startedAt, threads: [OWNER] }),
          (found) => found.map((file) => path.relative(workspaceRoot, file.path)),
        );
      const all = [...files, "node_modules/a.js", "link.txt", outside, "../escape.txt", "gone.md"];
      assert.deepEqual(
        yield* made(`写好了：\`docs/报告.md\`，见 link.txt、run.log、${outside}`, all),
        ["docs/报告.md"],
      );
      // Four that nobody names are the work's own; a few are what there is to show.
      assert.deepEqual(yield* made("好了", files.slice(0, 4)), []);
      assert.deepEqual(yield* made("好了 (my-notes.txt)", files.slice(0, 2)), files.slice(0, 2));
      // There before the run: it only changed them.
      assert.deepEqual(yield* made("改了 notes.txt", files, 4_102_444_800_000), []);
      // Written by a command, only its report tells them from what others did in the same folder.
      assert.deepEqual(yield* made("好了", ["notes.txt"], 0, []), []);
      assert.deepEqual(
        yield* made(
          "`notes.txt` 写好了，没有改动其他文件。我没有碰 `extra.csv`，那部分由另一个负责人处理。",
          ["notes.txt", "extra.csv"],
          0,
          [],
        ),
        ["notes.txt"],
      );
      // Keys and sign-ins are none of it, named or not, and leftovers take no other's place.
      const secret = ["certs/Server.PEM", "id_rsa", "service-account.json", "prod.env"];
      const many = Array.from({ length: 200 }, (_, index) => `node_modules/${index}.js`);
      for (const file of secret) yield* write(file);
      assert.deepEqual(yield* made(`写好了 ${secret.join("、")}`, secret), []);
      assert.deepEqual(yield* made("见 notes.txt", [...many, ...secret, "notes.txt"]), [
        "notes.txt",
      ]);

      // A helper's own folder goes once its work is merged: the merged file is the one to open.
      const HELPER = ThreadId.make("helper");
      const worktree = yield* fileSystem.makeTempDirectoryScoped();
      worktrees.set(HELPER, worktree);
      for (const file of ["merged.md", "open.md"]) {
        yield* fileSystem.writeFileString(path.join(worktree, file), "x");
      }
      yield* write("merged.md");
      const helped = yield* folders.made(HELPER, {
        files: [],
        edited: ["merged.md", "open.md"],
        report: "",
        startedAt: 0,
        threads: [OWNER, HELPER],
      });
      const both = (file: string) => [path.join(worktree, file), path.join(workspaceRoot, file)];
      assert.deepEqual(helped, [
        { path: path.join(workspaceRoot, "merged.md"), known: both("merged.md") },
        { path: path.join(worktree, "open.md"), known: both("open.md") },
      ]);

      // Brought in by a rebase, a file is of whoever wrote it, also when the report names it.
      const repo = yield* fileSystem.makeTempDirectoryScoped();
      const inRepo = (...args: ReadonlyArray<string>) =>
        git.execute({ operation: "test", cwd: repo, args });
      const commit = (cwd: string, file: string) =>
        Effect.gen(function* () {
          yield* fileSystem.writeFileString(path.join(cwd, file), file);
          for (const args of [
            ["add", file],
            ["-c", "user.name=t", "-c", "user.email=t@t.t", "commit", "-qm", file],
          ]) {
            yield* git.execute({ operation: "test", cwd, args });
          }
        });
      yield* inRepo("init", "-qb", "main");
      yield* commit(repo, "a.md");
      const tree = path.join(yield* fileSystem.makeTempDirectoryScoped(), "lamp");
      yield* inRepo("worktree", "add", "-qb", "lamp", tree);
      yield* commit(tree, "lamp.md");
      yield* commit(repo, "cup.md");
      yield* git.execute({
        operation: "test",
        cwd: tree,
        args: ["-c", "user.name=t", "-c", "user.email=t@t.t", "rebase", "-q", "main"],
      });
      yield* fileSystem.writeFileString(path.join(tree, "draft.md"), "x");
      worktrees.set(HELPER, tree);
      const lamp = yield* folders.made(HELPER, {
        files: ["cup.md", "lamp.md", "draft.md"],
        edited: [],
        report: "cup.md、lamp.md、draft.md 都在",
        startedAt: 0,
        threads: [HELPER],
      });
      assert.deepEqual(
        lamp.map((file) => path.basename(file.path)),
        ["lamp.md", "draft.md"],
      );
    }),
  );
});
