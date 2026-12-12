import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  type AuthAccountPrincipal,
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  ThreadCopyError,
  type ThreadCopyExportResult,
  ThreadId,
  ThreadShareId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as AssetSigner from "../../assets/AssetSigner.ts";
import { resolveAttachmentRelativePath } from "../../attachmentPaths.ts";
import { createPendingAttachmentId } from "../../attachmentStore.ts";
import * as PayloadSigner from "../../auth/PayloadSigner.ts";
import * as ServerConfig from "../../config.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as EventSink from "../../orchestration-v2/EventSink.ts";
import * as EventStore from "../../orchestration-v2/EventStore.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ThreadImportService from "../../orchestration-v2/ThreadImportService.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import * as HandoffGit from "../../peer/handoff/HandoffGit.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as ProjectService from "../../project/ProjectService.ts";
import * as RepositoryIdentityResolver from "../../project/RepositoryIdentityResolver.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as VcsProcess from "../../vcs/VcsProcess.ts";
import * as ThreadCopy from "./ThreadCopy.ts";
import * as ThreadCopyBundles from "./ThreadCopyBundles.ts";

// One environment plays both ends: the copy's import is keyed by the source environment and
// thread, as when the client carries an export from another machine.

const laptopEnvironment = EnvironmentId.make("environment:laptop");
const owner: AuthAccountPrincipal = { accountId: "user-alice", organization: null };
const collaborator: AuthAccountPrincipal = {
  accountId: "user-bob",
  organization: null,
  shareIds: [ThreadShareId.make("share:bob")],
};
const at = (iso: string) => DateTime.makeUnsafe(iso);
const history = [
  {
    role: "user" as const,
    text: "Why does the login test flake?",
    createdAt: "2026-12-01T10:00:00.000Z",
  },
  {
    role: "assistant" as const,
    text: "The cookie races the redirect.",
    createdAt: "2026-12-01T10:01:00.000Z",
  },
];

const sh = (cwd: string, args: ReadonlyArray<string>) =>
  VcsProcess.VcsProcess.pipe(
    Effect.flatMap((processes) =>
      processes.run({
        operation: "ThreadCopy.test",
        command: "git",
        cwd,
        args,
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: "Test",
          GIT_AUTHOR_EMAIL: "test@example.com",
          GIT_COMMITTER_NAME: "Test",
          GIT_COMMITTER_EMAIL: "test@example.com",
        },
      }),
    ),
    Effect.map((result) => result.stdout.trim()),
    Effect.orDie,
  );

/** An origin, the laptop's and the box's clones of it, another repository, and a plain folder. */
const workspace = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "fwai-thread-copy-" });
  const origin = path.join(root, "origin.git");
  const seed = path.join(root, "seed");
  yield* fileSystem.makeDirectory(seed);
  yield* sh(root, ["init", "--quiet", "--bare", "--initial-branch=main", origin]);
  yield* sh(seed, ["init", "--quiet", "--initial-branch=main"]);
  yield* fileSystem.writeFileString(path.join(seed, "app.ts"), "export const version = 1;\n");
  yield* fileSystem.writeFileString(path.join(seed, "old.ts"), "export const gone = true;\n");
  yield* sh(seed, ["add", "."]);
  yield* sh(seed, ["commit", "--quiet", "-m", "start"]);
  yield* sh(seed, ["remote", "add", "origin", origin]);
  yield* sh(seed, ["push", "--quiet", "origin", "main"]);
  const laptop = path.join(root, "laptop");
  const box = path.join(root, "box");
  yield* sh(root, ["clone", "--quiet", origin, laptop]);
  yield* sh(root, ["clone", "--quiet", origin, box]);
  const other = path.join(root, "other");
  yield* fileSystem.makeDirectory(other);
  yield* sh(other, ["init", "--quiet", "--initial-branch=main"]);
  yield* fileSystem.writeFileString(path.join(other, "readme.md"), "other\n");
  yield* sh(other, ["add", "."]);
  yield* sh(other, ["commit", "--quiet", "-m", "other"]);
  const plain = path.join(root, "plain");
  yield* fileSystem.makeDirectory(plain);

  // The laptop's thread: an unpushed commit on a branch, then uncommitted work.
  yield* sh(laptop, ["checkout", "--quiet", "-b", "fix/login"]);
  yield* fileSystem.writeFileString(path.join(laptop, "app.ts"), "export const version = 2;\n");
  yield* sh(laptop, ["commit", "--quiet", "-am", "unpushed: bump version"]);
  yield* fileSystem.writeFileString(path.join(laptop, "app.ts"), "export const version = 3;\n");
  yield* fileSystem.remove(path.join(laptop, "old.ts"));
  yield* fileSystem.writeFileString(path.join(laptop, "new.ts"), "export const fresh = true;\n");
  return { laptop, box, other, plain };
});

type Workspace = Effect.Success<typeof workspace>;

const projectIds = {
  laptop: ProjectId.make("project:laptop"),
  box: ProjectId.make("project:box"),
  other: ProjectId.make("project:other"),
  plain: ProjectId.make("project:plain"),
};
const threadIn = {
  laptop: ThreadId.make("thread:laptop"),
  plain: ThreadId.make("thread:plain"),
};

const sourceThread = (id: ThreadId, projectId: ProjectId) => ({
  id,
  projectId,
  title: "Flaky login test",
  modelSelection: { instanceId: ProviderInstanceId.make("claudeAgent"), model: "claude-haiku-4-5" },
  runtimeMode: "full-access" as const,
  interactionMode: "default" as const,
  worktreePath: null,
  deletedAt: null,
});

const layerFor = (
  repos: Workspace,
  git: Layer.Layer<
    HandoffGit.HandoffGit,
    never,
    VcsProcess.VcsProcess | FileSystem.FileSystem | Path.Path
  > = HandoffGit.layer,
) => {
  const roots: Record<string, string> = {
    [projectIds.laptop]: repos.laptop,
    [projectIds.box]: repos.box,
    [projectIds.other]: repos.other,
    [projectIds.plain]: repos.plain,
  };
  const keys: Record<string, string | null> = {
    [repos.laptop]: "github.com/acme/app",
    [repos.box]: "github.com/acme/app",
    [repos.other]: "github.com/acme/other",
    [repos.plain]: null,
  };
  const threads = Layer.unwrap(
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      return Layer.mock(ThreadManagement.ThreadManagementService)({
        getThreadShell: (threadId) => projections.getThreadShell(threadId).pipe(Effect.orDie),
        getThreadRecords: (threadId) =>
          threadId === threadIn.laptop || threadId === threadIn.plain
            ? Effect.succeed({
                thread: sourceThread(
                  threadId,
                  threadId === threadIn.laptop ? projectIds.laptop : projectIds.plain,
                ),
                messages: [
                  ...history.map((message) => ({
                    ...message,
                    createdAt: at(message.createdAt),
                    streaming: false,
                  })),
                  // Still streaming: not part of the copy.
                  {
                    role: "assistant",
                    text: "Checking…",
                    createdAt: at(history[1]!.createdAt),
                    streaming: true,
                  },
                ],
              } as never)
            : Effect.die("no such thread"),
      });
    }),
  );
  const stores = Layer.mergeAll(EventStore.layer, ProjectionStore.layer).pipe(
    Layer.provideMerge(SqlitePersistence.layerMemory),
  );
  const runtime = Layer.mergeAll(
    threads,
    ThreadImportService.layer.pipe(Layer.provide(Layer.merge(threads, EventSink.layer))),
  ).pipe(Layer.provideMerge(stores));
  return ThreadCopy.layerWithGit(git).pipe(
    Layer.provideMerge(runtime),
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(ProjectService.ProjectService)({
          getById: (projectId) =>
            Effect.succeed(
              roots[projectId] === undefined
                ? Option.none()
                : Option.some({
                    id: projectId,
                    workspaceRoot: roots[projectId],
                    deletedAt: null,
                  } as never),
            ),
        }),
        Layer.mock(RepositoryIdentityResolver.RepositoryIdentityResolver)({
          resolve: (cwd) =>
            Effect.succeed(keys[cwd] == null ? null : ({ canonicalKey: keys[cwd] } as never)),
        }),
        Layer.mock(ServerEnvironment.ServerEnvironment)({
          getEnvironmentId: Effect.succeed(laptopEnvironment),
        }),
        Layer.effect(AssetSigner.AssetSigner, PayloadSigner.fromSecret(new Uint8Array(32).fill(7))),
        ServerSettings.layerTest(),
      ),
    ),
    Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "fwai-thread-copy-home-" })),
    Layer.provideMerge(VcsProcess.layer),
    Layer.provideMerge(Layer.merge(NodeServices.layer, NodeCrypto.layer)),
  );
};

const base = VcsProcess.layer.pipe(Layer.provideMerge(NodeServices.layer));

/** What the client does between the two ends: download the bundle, upload it as pending. */
const carryBundle = (exported: ThreadCopyExportResult) =>
  Effect.gen(function* () {
    const bundle = exported.bundle;
    assert.isDefined(bundle);
    const bundles = yield* ThreadCopyBundles.ThreadCopyBundles;
    const config = yield* ServerConfig.ServerConfig;
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const file = yield* bundles.resolve(bundle!.downloadUrl.split("/").at(-1)!);
    assert.isNotNull(file);
    const attachmentId = createPendingAttachmentId(".bundle");
    const pending = resolveAttachmentRelativePath({
      attachmentsDir: config.attachmentsDir,
      relativePath: `${attachmentId}.bundle`,
    })!;
    yield* fileSystem.makeDirectory(path.dirname(pending), { recursive: true });
    yield* fileSystem.copyFile(file!, pending);
    const { downloadUrl: _url, sizeBytes: _size, ...ref } = bundle!;
    return { pending, bundle: { attachmentId, ...ref } };
  }).pipe(Effect.orDie);

const conversationOf = (exported: ThreadCopyExportResult) => ({
  source: exported.source,
  title: exported.title,
  modelSelection: exported.modelSelection,
  runtimeMode: exported.runtimeMode,
  interactionMode: exported.interactionMode,
  messages: exported.messages,
});

const isThreadCopyError = Schema.is(ThreadCopyError);
const reasonOf = (error: unknown) => (isThreadCopyError(error) ? error.reason : String(error));

it.layer(base)("ThreadCopy", (it) => {
  it.effect("copies the conversation as an ordinary thread, once per copy id", () =>
    Effect.gen(function* () {
      const repos = yield* workspace;
      yield* Effect.gen(function* () {
        const copies = yield* ThreadCopy.ThreadCopy;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const exported = yield* copies.exportThread(owner, {
          threadId: threadIn.laptop,
          withCode: false,
        });
        assert.deepEqual(exported.source, {
          environmentId: laptopEnvironment,
          threadId: threadIn.laptop,
        });
        assert.isUndefined(exported.bundle);
        assert.deepEqual(exported.messages, history);

        const input = { ...conversationOf(exported), copyId: "copy-1", projectId: projectIds.box };
        const first = yield* copies.importThread(owner, input);
        const projection = yield* projections.getThreadProjection(first.threadId);
        assert.isUndefined(projection.thread.linkOrigin);
        assert.isNull(projection.thread.worktreePath);
        assert.equal(projection.thread.projectId, projectIds.box);
        assert.deepEqual(
          projection.messages.map((message) => [message.role, message.text]),
          history.map((message) => [message.role, message.text]),
        );
        assert.equal(projection.runs.length, 0, "the copy waits for the user's first message");

        const retried = yield* copies.importThread(owner, input);
        assert.equal(retried.threadId, first.threadId);
        const second = yield* copies.importThread(owner, { ...input, copyId: "copy-2" });
        assert.notEqual(second.threadId, first.threadId);
      }).pipe(Effect.provide(layerFor(repos)));
    }),
  );

  it.effect("copies only the conversation when the thread is not in git", () =>
    Effect.gen(function* () {
      const repos = yield* workspace;
      yield* Effect.gen(function* () {
        const copies = yield* ThreadCopy.ThreadCopy;
        const exported = yield* copies.exportThread(owner, {
          threadId: threadIn.plain,
          withCode: true,
        });
        assert.equal(exported.codeSkipped, "not_a_repository");
        assert.isUndefined(exported.bundle);
        assert.equal(exported.messages.length, history.length);
      }).pipe(Effect.provide(layerFor(repos)));
    }),
  );

  it.effect(
    "lands the branch and uncommitted work in a new worktree, leaving the source alone",
    () =>
      Effect.gen(function* () {
        const repos = yield* workspace;
        yield* Effect.gen(function* () {
          const copies = yield* ThreadCopy.ThreadCopy;
          const projections = yield* ProjectionStore.ProjectionStoreV2;
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const sourceStatus = yield* sh(repos.laptop, ["status", "--porcelain"]);
          const sourceHead = yield* sh(repos.laptop, ["rev-parse", "HEAD"]);

          const exported = yield* copies.exportThread(owner, {
            threadId: threadIn.laptop,
            withCode: true,
          });
          assert.equal(exported.bundle?.branch, "fix/login");
          assert.equal(exported.bundle?.repositoryKey, "github.com/acme/app");
          assert.equal(yield* sh(repos.laptop, ["status", "--porcelain"]), sourceStatus);
          assert.equal(yield* sh(repos.laptop, ["rev-parse", "HEAD"]), sourceHead);
          assert.equal(yield* sh(repos.laptop, ["for-each-ref", "refs/t3code"]), "");

          const carried = yield* carryBundle(exported);
          const imported = yield* copies.importThread(owner, {
            ...conversationOf(exported),
            copyId: "copy-code",
            projectId: projectIds.box,
            bundle: carried.bundle,
          });
          const thread = (yield* projections.getThreadProjection(imported.threadId)).thread;
          assert.equal(thread.branch, "fix/login");
          const worktree = thread.worktreePath!;
          assert.equal(
            yield* fileSystem.readFileString(path.join(worktree, "app.ts")),
            "export const version = 3;\n",
          );
          assert.equal(
            yield* fileSystem.readFileString(path.join(worktree, "new.ts")),
            "export const fresh = true;\n",
          );
          assert.isFalse(yield* fileSystem.exists(path.join(worktree, "old.ts")));
          assert.equal(
            yield* sh(worktree, ["log", "-1", "--format=%s", "fix/login"]),
            "unpushed: bump version",
          );
          assert.isFalse(yield* fileSystem.exists(carried.pending), "the upload is spent");

          // A retry under the same copy id finds the thread; its fresh upload is still discarded.
          const again = yield* carryBundle(exported);
          const retried = yield* copies.importThread(owner, {
            ...conversationOf(exported),
            copyId: "copy-code",
            projectId: projectIds.box,
            bundle: again.bundle,
          });
          assert.equal(retried.threadId, imported.threadId);
          assert.isFalse(yield* fileSystem.exists(again.pending), "the retry's upload is spent");
        }).pipe(Effect.provide(layerFor(repos)));
      }),
  );

  it.effect("refuses code for another repository, and a bundle larger than an upload", () =>
    Effect.gen(function* () {
      const repos = yield* workspace;
      yield* Effect.gen(function* () {
        const copies = yield* ThreadCopy.ThreadCopy;
        const fileSystem = yield* FileSystem.FileSystem;
        const exported = yield* copies.exportThread(owner, {
          threadId: threadIn.laptop,
          withCode: true,
        });

        const mismatched = yield* carryBundle(exported);
        const mismatch = yield* copies
          .importThread(owner, {
            ...conversationOf(exported),
            copyId: "copy-other",
            projectId: projectIds.other,
            bundle: mismatched.bundle,
          })
          .pipe(Effect.flip);
        assert.equal(reasonOf(mismatch), "project_mismatch");
        assert.isFalse(yield* fileSystem.exists(mismatched.pending));
        // Copying only the conversation there still works.
        yield* copies.importThread(owner, {
          ...conversationOf(exported),
          copyId: "copy-other",
          projectId: projectIds.other,
        });

        const oversized = yield* carryBundle(exported);
        yield* fileSystem.truncate(oversized.pending, 60 * 1024 * 1024);
        const tooLarge = yield* copies
          .importThread(owner, {
            ...conversationOf(exported),
            copyId: "copy-large",
            projectId: projectIds.box,
            bundle: oversized.bundle,
          })
          .pipe(Effect.flip);
        assert.equal(reasonOf(tooLarge), "bundle_too_large");
      }).pipe(Effect.provide(layerFor(repos)));
    }),
  );

  it.effect("rolls a failed bundle back: no thread, worktree or branch is left", () =>
    Effect.gen(function* () {
      const repos = yield* workspace;
      yield* Effect.gen(function* () {
        const copies = yield* ThreadCopy.ThreadCopy;
        const config = yield* ServerConfig.ServerConfig;
        const fileSystem = yield* FileSystem.FileSystem;
        const exported = yield* copies.exportThread(owner, {
          threadId: threadIn.laptop,
          withCode: true,
        });
        const carried = yield* carryBundle(exported);
        const branchesBefore = yield* sh(repos.box, ["branch", "--list"]);
        const worktreesBefore = yield* sh(repos.box, ["worktree", "list", "--porcelain"]);

        const failure = yield* copies
          .importThread(owner, {
            ...conversationOf(exported),
            copyId: "copy-broken",
            projectId: projectIds.box,
            bundle: { ...carried.bundle, snapshot: "0".repeat(40) },
          })
          .pipe(Effect.flip);
        assert.equal(reasonOf(failure), "bundle_apply_failed");
        assert.equal(yield* sh(repos.box, ["branch", "--list"]), branchesBefore);
        assert.equal(yield* sh(repos.box, ["worktree", "list", "--porcelain"]), worktreesBefore);

        // A message without a valid timestamp is refused before the bundle makes anything.
        const badDates = yield* carryBundle(exported);
        const invalid = yield* copies
          .importThread(owner, {
            ...conversationOf(exported),
            messages: [{ ...exported.messages[0]!, createdAt: "not a date" }],
            copyId: "copy-bad-dates",
            projectId: projectIds.box,
            bundle: badDates.bundle,
          })
          .pipe(Effect.flip);
        assert.equal(reasonOf(invalid), "invalid_conversation");
        assert.isFalse(yield* fileSystem.exists(badDates.pending), "the upload is discarded");
        assert.equal(yield* sh(repos.box, ["branch", "--list"]), branchesBefore);
        assert.equal(yield* sh(repos.box, ["worktree", "list", "--porcelain"]), worktreesBefore);
        const leftovers = yield* fileSystem
          .readDirectory(config.worktreesDir)
          .pipe(Effect.orElseSucceed(() => [] as Array<string>));
        for (const entry of leftovers) {
          const inside = yield* fileSystem
            .readDirectory(`${config.worktreesDir}/${entry}`)
            .pipe(Effect.orElseSucceed(() => [] as Array<string>));
          assert.deepEqual(inside, [], `no half-made worktree under ${entry}`);
        }
      }).pipe(Effect.provide(layerFor(repos)));
    }),
  );

  it.effect("refuses collaborator sessions at both ends", () =>
    Effect.gen(function* () {
      const repos = yield* workspace;
      yield* Effect.gen(function* () {
        const copies = yield* ThreadCopy.ThreadCopy;
        const exported = yield* copies
          .exportThread(collaborator, { threadId: threadIn.laptop, withCode: false })
          .pipe(Effect.flip);
        assert.equal(reasonOf(exported), "not_owner");
        const imported = yield* copies
          .importThread(collaborator, {
            source: { environmentId: laptopEnvironment, threadId: threadIn.laptop },
            copyId: "copy-bob",
            projectId: projectIds.box,
            title: "Flaky login test",
            modelSelection: sourceThread(threadIn.laptop, projectIds.laptop).modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            messages: history,
          })
          .pipe(Effect.flip);
        assert.equal(reasonOf(imported), "not_owner");
      }).pipe(Effect.provide(layerFor(repos)));
    }),
  );
});

it.effect("reports a bundle over the handoff limit as too large on export", () =>
  Effect.gen(function* () {
    const repos = yield* workspace;
    yield* Effect.gen(function* () {
      const copies = yield* ThreadCopy.ThreadCopy;
      const failure = yield* copies
        .exportThread(owner, { threadId: threadIn.laptop, withCode: true })
        .pipe(Effect.flip);
      assert.equal(reasonOf(failure), "bundle_too_large");
    }).pipe(
      Effect.provide(
        layerFor(
          repos,
          Layer.mock(HandoffGit.HandoffGit)({
            canPack: () => Effect.succeed(true),
            pack: () =>
              Effect.fail(new HandoffGit.HandoffTooLargeError({ bundleBytes: 60 * 1024 * 1024 })),
          }),
        ),
      ),
    );
  }).pipe(Effect.provide(base)),
);
