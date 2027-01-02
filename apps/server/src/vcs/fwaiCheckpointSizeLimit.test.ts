import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { CheckpointRef } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import * as GitVcsDriver from "./GitVcsDriver.ts";
import * as VcsProcess from "./VcsProcess.ts";

const layerGit = Layer.mergeAll(GitVcsDriver.layerVcs, GitVcsDriver.layer).pipe(
  Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "fwai-checkpoint-size-" })),
  Layer.provideMerge(VcsProcess.layer),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

const runGit = (cwd: string, args: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const driver = yield* GitVcsDriver.GitVcsDriver;
    yield* driver.execute({ operation: "fwai.test.git", cwd, args, timeoutMs: 10_000 });
  });

const countGitObjects = Effect.fn("test.countGitObjects")(function* (cwd: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const walk = (dir: string): Effect.Effect<number> =>
    Effect.gen(function* () {
      let count = 0;
      for (const name of yield* fs.readDirectory(dir).pipe(Effect.orElseSucceed(() => []))) {
        const full = path.join(dir, name);
        const stat = yield* fs.lstat(full).pipe(Effect.orElseSucceed(() => null));
        if (stat === null) continue;
        if (stat.type === "Directory") count += yield* walk(full);
        else if (stat.type === "File") count++;
      }
      return count;
    });
  return yield* walk(path.join(cwd, ".git", "objects"));
});

it.effect.each(["committed", "unborn"] as const)(
  "a checkpoint over the size limit is skipped after the scope's first, storing nothing (%s HEAD)",
  (head) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const driver = yield* GitVcsDriver.makeVcsDriverShape({
        checkpointNewObjectsMaxBytes: 8_192,
      });
      const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "fwai-checkpoint-size-" });
      yield* runGit(cwd, ["init", "-b", "main"]);
      yield* runGit(cwd, ["config", "user.email", "test@test.com"]);
      yield* runGit(cwd, ["config", "user.name", "Test"]);
      if (head === "committed") {
        yield* fs.writeFileString(path.join(cwd, "README.md"), "hello\n");
        yield* runGit(cwd, ["add", "."]);
        yield* runGit(cwd, ["commit", "-m", "init"]);
      }
      // An untracked cache that every turn rewrites with content that does not compress.
      const cacheFile = path.join(cwd, "cache.db");
      let state = 0x12345678;
      const rewriteCache = () => {
        const bytes = new Uint8Array(32_768);
        for (let i = 0; i < bytes.length; i++) {
          state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
          bytes[i] = state >>> 24;
        }
        return fs.writeFile(cacheFile, bytes);
      };
      const ref = (ordinal: number) =>
        CheckpointRef.make(`refs/t3/checkpoints/fwai-size/turn/${ordinal}`);

      // The scope's first checkpoint is saved at any size; an unchanged file costs nothing again.
      yield* rewriteCache();
      yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef: ref(0) });
      assert.isTrue(yield* driver.checkpoints.hasCheckpointRef({ cwd, checkpointRef: ref(0) }));
      yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef: ref(1) });
      assert.isTrue(yield* driver.checkpoints.hasCheckpointRef({ cwd, checkpointRef: ref(1) }));
      const objectsBefore = yield* countGitObjects(cwd);

      for (let ordinal = 2; ordinal < 5; ordinal++) {
        yield* rewriteCache();
        const exit = yield* Effect.exit(
          driver.checkpoints.captureCheckpoint({ cwd, checkpointRef: ref(ordinal) }),
        );
        assert.isTrue(Exit.isFailure(exit));
        if (Exit.isFailure(exit)) {
          const error = Cause.findErrorOption(exit.cause);
          assert.isTrue(Option.isSome(error) && error.value._tag === "VcsCheckpointSizeLimitError");
        }
        assert.isFalse(
          yield* driver.checkpoints.hasCheckpointRef({ cwd, checkpointRef: ref(ordinal) }),
        );
        assert.strictEqual(yield* countGitObjects(cwd), objectsBefore);
      }
      // A refused start is marked by name only, also before a first commit.
      const markRef = CheckpointRef.make("refs/t3/checkpoints/fwai-size/turn/5-refused-start");
      yield* driver.checkpoints.markCheckpointScope({ cwd, checkpointRef: ref(4), markRef });
      assert.isTrue(yield* driver.checkpoints.hasCheckpointRef({ cwd, checkpointRef: markRef }));
      assert.strictEqual(yield* countGitObjects(cwd), objectsBefore);

      // The snapshot taken before a rewind is kept at any size.
      const preRewind = CheckpointRef.make("refs/t3/checkpoints/fwai-size/turn/pre-rewind");
      yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef: preRewind, anySize: true });
      assert.isTrue(yield* driver.checkpoints.hasCheckpointRef({ cwd, checkpointRef: preRewind }));
    }).pipe(Effect.scoped, Effect.provide(layerGit)),
);
