import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  CheckpointRef,
  CheckpointScopeId,
  CommandId,
  type OrchestrationV2CheckpointScope,
  ThreadId,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as CheckpointStore from "../checkpointing/CheckpointStore.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import {
  makeCheckpoint,
  makeCheckpointScope,
  workspaceFoldersTestLayer,
} from "../../testkit/CheckpointFixtures.ts";
import * as CheckpointService from "./CheckpointService.ts";

const threadId = ThreadId.make("thread:fwai-rewind");
const NOW = DateTime.makeUnsafe("2027-01-01T00:00:00.000Z");

const layerProcess = VcsProcess.layer.pipe(Layer.provide(NodeServices.layer));
const layerStore = CheckpointStore.layer.pipe(
  Layer.provide(VcsDriverRegistry.layer.pipe(Layer.provide(layerProcess))),
  Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);
const layerTest = CheckpointService.layer.pipe(
  Layer.provide(Layer.mergeAll(IdAllocator.layer, workspaceFoldersTestLayer())),
  Layer.provideMerge(
    Layer.mergeAll(layerStore, layerProcess, NodeServices.layer, NodeCrypto.layer),
  ),
);

/** Two repositories, each rewinding its own scope to the turn that wrote `a.txt` = "1". */
const twoRepositories = Effect.fn("fwaiCheckpointRewind.twoRepositories")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const vcs = yield* VcsProcess.VcsProcess;
  const checkpoints = yield* CheckpointService.CheckpointServiceV2;
  const store = yield* CheckpointStore.CheckpointStore;
  const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "t3-fwai-rewind-" }));
  const git = (cwd: string, ...args: ReadonlyArray<string>) =>
    vcs.run({ operation: "fwai-rewind-test", command: "git", cwd, args }).pipe(
      Effect.map((result) => result.stdout.trim()),
      Effect.orDie,
    );
  const write = (file: string, contents: string) =>
    fs.writeFileString(file, contents).pipe(Effect.orDie);
  const read = (file: string) => fs.readFileString(file).pipe(Effect.orElseSucceed(() => null));
  const folders = { web: path.join(root, "web"), api: path.join(root, "api") };
  const scopes: Record<string, OrchestrationV2CheckpointScope> = {};
  for (const [name, cwd] of Object.entries(folders)) {
    yield* fs.makeDirectory(cwd);
    yield* git(cwd, "init", "-q", "-b", "main");
    yield* git(cwd, "config", "user.email", "rewind@example.test");
    yield* git(cwd, "config", "user.name", "Rewind");
    yield* write(path.join(cwd, "a.txt"), "0");
    yield* git(cwd, "add", ".");
    yield* git(cwd, "commit", "-qm", "initial");
    scopes[name] = makeCheckpointScope(
      threadId,
      CheckpointScopeId.make(`checkpoint-scope:fwai-rewind:${name}`),
      NOW,
      { cwd },
    );
  }
  const turnRef = (name: string) => CheckpointRef.make(`refs/t3/test/fwai-rewind/${name}/1`);
  for (const [name, cwd] of Object.entries(folders)) {
    yield* write(path.join(cwd, "a.txt"), "1");
    yield* store.captureCheckpoint({ cwd, checkpointRef: turnRef(name) });
    yield* write(path.join(cwd, "a.txt"), "2");
  }
  const lock = (cwd: string) =>
    git(cwd, "rev-parse", "--git-path", "index.lock").pipe(
      Effect.map((lock) => path.resolve(cwd, lock)),
    );
  /** Rewinds both repositories, in this order, to the turn that wrote "1". */
  const rewind = (
    order: ReadonlyArray<keyof typeof folders>,
    request: { readonly requestId?: CommandId; readonly requestedAt?: DateTime.Utc } = {},
  ) =>
    checkpoints.restore({
      targets: order.map((name) => ({
        scope: scopes[name]!,
        checkpoint: makeCheckpoint(threadId, scopes[name]!.id, 1, NOW, { ref: turnRef(name) }),
      })),
      scopes: Object.values(scopes),
      ...request,
    });
  /** What each pre-rewind snapshot left in the folder holds for `a.txt`. */
  const preRewindFiles = (cwd: string) =>
    git(cwd, "for-each-ref", "--format=%(refname)", "refs/t3").pipe(
      Effect.map((refs) => refs.split("\n").filter((ref) => ref.includes("/pre-rewind"))),
      Effect.flatMap(Effect.forEach((ref) => git(cwd, "show", `${ref}:a.txt`))),
    );
  return { fs, path, git, write, read, folders, lock, rewind, preRewindFiles };
});

it.live("a failed rewind puts back what was staged in every repository it restored", () =>
  Effect.gen(function* () {
    const { fs, path, git, write, read, folders, lock, rewind } = yield* twoRepositories();
    for (const cwd of Object.values(folders)) {
      yield* write(path.join(cwd, "staged.txt"), "staged");
      yield* git(cwd, "add", "a.txt", "staged.txt");
      yield* write(path.join(cwd, "staged.txt"), "edited");
    }
    const staging = Effect.forEach(Object.values(folders), (cwd) =>
      Effect.all([git(cwd, "ls-files", "--stage"), git(cwd, "status", "--porcelain")]),
    );
    const before = yield* staging;
    const apiLock = yield* lock(folders.api);
    yield* write(apiLock, "");

    yield* rewind(["web", "api"]).pipe(Effect.flip);
    yield* fs.remove(apiLock);

    assert.deepEqual(
      yield* Effect.forEach(Object.values(folders), (cwd) => read(path.join(cwd, "a.txt"))),
      ["2", "2"],
    );
    assert.deepEqual(yield* staging, before);
  }).pipe(Effect.scoped, Effect.provide(layerTest)),
);

it.live("a failed rewind keeps edits made after an earlier rewind that could not be undone", () =>
  Effect.gen(function* () {
    const { fs, path, write, read, folders, lock, rewind, preRewindFiles } =
      yield* twoRepositories();
    const file = path.join(folders.web, "a.txt");
    const newer = path.join(folders.web, "b.txt");
    const webLock = yield* lock(folders.web);
    const apiLock = yield* lock(folders.api);
    // Locked, web can be neither restored nor put back.
    yield* write(webLock, "");
    yield* rewind(["web", "api"], { requestId: CommandId.make("command:rewind:first") }).pipe(
      Effect.flip,
    );
    yield* fs.remove(webLock);
    assert.equal(yield* read(file), "2");

    yield* write(file, "newer edit");
    yield* write(newer, "newer file");
    yield* write(apiLock, "");
    yield* rewind(["web", "api"], { requestId: CommandId.make("command:rewind:second") }).pipe(
      Effect.flip,
    );
    yield* fs.remove(apiLock);

    assert.deepEqual(yield* Effect.all([read(file), read(newer)]), ["newer edit", "newer file"]);
    // The first attempt's snapshot stays until a rewind succeeds.
    assert.deepEqual(yield* preRewindFiles(folders.web), ["2"]);

    yield* rewind(["web", "api"], { requestId: CommandId.make("command:rewind:third") });
    assert.deepEqual(yield* Effect.all([read(file), read(newer)]), ["1", null]);
    assert.deepEqual(yield* preRewindFiles(folders.web), []);
    assert.deepEqual(yield* preRewindFiles(folders.api), []);
  }).pipe(Effect.scoped, Effect.provide(layerTest)),
);

/** `web`'s file after a rewind left it partly restored and a second rewind failed. */
const fileAfterSecondFailure = (options: {
  readonly firstByOlderServer: boolean;
  readonly secondIsNewRequest: boolean;
}) =>
  Effect.gen(function* () {
    const { fs, path, write, read, folders, lock, rewind } = yield* twoRepositories();
    const file = path.join(folders.web, "a.txt");
    const webLock = yield* lock(folders.web);
    const apiLock = yield* lock(folders.api);
    const requestId = CommandId.make("command:rewind:retried");
    const requestedAt = yield* DateTime.now;
    yield* write(webLock, "");
    // Older servers named the snapshot without the request, as a rewind without an id does.
    yield* rewind(
      ["web", "api"],
      options.firstByOlderServer ? {} : { requestId, requestedAt },
    ).pipe(Effect.flip);
    yield* fs.remove(webLock);

    // Stands in for a folder the first attempt left partly restored.
    yield* write(file, "partly restored");
    yield* write(apiLock, "");
    yield* rewind(["web", "api"], {
      requestId,
      requestedAt: options.secondIsNewRequest
        ? DateTime.add(requestedAt, { minutes: 1 })
        : requestedAt,
    }).pipe(Effect.flip);
    yield* fs.remove(apiLock);
    return yield* read(file);
  }).pipe(Effect.scoped, Effect.provide(layerTest));

it.live("a retried rewind puts back the files from before its first attempt", () =>
  Effect.gen(function* () {
    const contents = yield* fileAfterSecondFailure({
      firstByOlderServer: false,
      secondIsNewRequest: false,
    });
    assert.equal(contents, "2");
  }),
);

it.live("a rewind replayed after a server update puts back the files from before it began", () =>
  Effect.gen(function* () {
    const contents = yield* fileAfterSecondFailure({
      firstByOlderServer: true,
      secondIsNewRequest: false,
    });
    assert.equal(contents, "2");
  }),
);

it.live("a new rewind does not put back a snapshot an older server's failed rewind left", () =>
  Effect.gen(function* () {
    const contents = yield* fileAfterSecondFailure({
      firstByOlderServer: true,
      secondIsNewRequest: true,
    });
    assert.equal(contents, "partly restored");
  }),
);
