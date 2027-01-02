import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { CheckpointRef } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import * as GitVcsDriver from "./GitVcsDriver.ts";
import * as VcsProcess from "./VcsProcess.ts";

const layerGit = Layer.mergeAll(GitVcsDriver.layerVcs, GitVcsDriver.layer).pipe(
  Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-fwai-restore-" })),
  Layer.provideMerge(VcsProcess.layer),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

const checkpointRef = CheckpointRef.make("refs/t3/checkpoints/fwai-restore/turn/0");

const repository = Effect.fn("fwaiCheckpointRestore.repository")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-fwai-restore-" });
  const driver = yield* GitVcsDriver.makeVcsDriverShape();
  const git = (...args: ReadonlyArray<string>) =>
    driver.execute({ operation: "fwai-restore-test", cwd, args }).pipe(
      Effect.map((result) => result.stdout),
      Effect.orDie,
    );
  const write = (name: string, contents: string) =>
    fs.writeFileString(path.join(cwd, name), contents).pipe(Effect.orDie);
  const read = (name: string) =>
    fs.readFileString(path.join(cwd, name)).pipe(Effect.orElseSucceed(() => null));
  yield* git("init", "-q", "-b", "main");
  yield* git("config", "user.name", "Test");
  yield* git("config", "user.email", "test@test.com");
  return { cwd, driver, git, write, read };
});

it.effect("a full restore keeps a local file staged after the turn dropped its ignore rule", () =>
  Effect.gen(function* () {
    const { cwd, driver, git, write, read } = yield* repository();
    yield* write(".gitignore", "*.local\n");
    yield* write("tracked.txt", "before\n");
    yield* git("add", "-A");
    yield* git("commit", "-qm", "rules");
    yield* write("overrides.local", "theme=red\n");
    yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef });

    yield* write(".gitignore", "dist/\n");
    yield* write("tracked.txt", "turn\n");
    yield* write("added.txt", "turn\n");
    yield* git("add", "-A");

    assert.isTrue(yield* driver.checkpoints.restoreCheckpoint({ cwd, checkpointRef }));
    assert.deepEqual(
      yield* Effect.all([
        read("overrides.local"),
        read("tracked.txt"),
        read("added.txt"),
        read(".gitignore"),
      ]),
      ["theme=red\n", "before\n", null, "*.local\n"],
    );
    assert.equal(yield* git("status", "--porcelain"), "");
  }).pipe(Effect.scoped, Effect.provide(layerGit)),
);

it.effect(
  "a full restore removes an ignored tracked file the turn rebuilt after it was deleted",
  () =>
    Effect.gen(function* () {
      const { cwd, driver, git, write, read } = yield* repository();
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      yield* write(".gitignore", "dist/\n");
      yield* fs.makeDirectory(path.join(cwd, "dist"));
      yield* write("dist/app.js", "built\n");
      yield* git("add", "-f", ".gitignore", "dist/app.js");
      yield* git("commit", "-qm", "build");
      yield* fs.remove(path.join(cwd, "dist", "app.js"));
      yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef });

      yield* write("dist/app.js", "rebuilt\n");

      assert.isTrue(yield* driver.checkpoints.restoreCheckpoint({ cwd, checkpointRef }));
      assert.isNull(yield* read("dist/app.js"));
    }).pipe(Effect.scoped, Effect.provide(layerGit)),
);

it.effect.each([
  {
    name: "text=auto, mixed line endings",
    config: ["core.eol", "lf"],
    attributes: "* text=auto\n",
    file: "new.txt",
    contents: "one\r\ntwo\n",
  },
  {
    name: "autocrlf=true, new LF file",
    config: ["core.autocrlf", "true"],
    attributes: "",
    file: "new.sh",
    contents: "echo hi\n",
  },
  {
    name: "autocrlf=true, edited tracked LF file",
    config: ["core.autocrlf", "true"],
    attributes: "",
    file: "keep.txt",
    contents: "edit\n",
  },
  {
    name: "autocrlf=input, CRLF file",
    config: ["core.autocrlf", "input"],
    attributes: "",
    file: "new.txt",
    contents: "one\r\ntwo\r\n",
  },
] as const)("a restore leaves a file the turn never touched as it was ($name)", (scenario) =>
  Effect.gen(function* () {
    const { cwd, driver, git, write, read } = yield* repository();
    yield* write("keep.txt", "base\n");
    if (scenario.attributes !== "") yield* write(".gitattributes", scenario.attributes);
    yield* git("add", "-A");
    yield* git("commit", "-qm", "base");
    yield* git("config", ...scenario.config);
    yield* write(scenario.file, scenario.contents);
    yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef });

    yield* write("turn.txt", "turn\n");
    assert.isTrue(yield* driver.checkpoints.restoreCheckpoint({ cwd, checkpointRef }));
    assert.deepEqual(yield* Effect.all([read(scenario.file), read("turn.txt")]), [
      scenario.contents,
      null,
    ]);
  }).pipe(Effect.scoped, Effect.provide(layerGit)),
);
