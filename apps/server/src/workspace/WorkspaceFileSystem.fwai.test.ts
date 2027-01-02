import * as NodeModule from "node:module";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it, describe, expect } from "@effect/vitest";
import { fileContentRevision } from "@t3tools/shared/fwaiFileContentRevision";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import * as KnownWorkspaces from "./KnownWorkspaces.ts";
import * as WorkspaceEntries from "./WorkspaceEntries.ts";
import * as WorkspaceFileSystem from "./WorkspaceFileSystem.ts";
import * as WorkspacePaths from "./WorkspacePaths.ts";

const layerTest = WorkspaceFileSystem.layer.pipe(
  Layer.provide(
    Layer.succeed(
      KnownWorkspaces.KnownWorkspaces,
      KnownWorkspaces.KnownWorkspaces.of({
        contains: () => Effect.succeed(true),
        assertContains: () => Effect.void,
      }),
    ),
  ),
  Layer.provideMerge(WorkspaceEntries.layer),
  Layer.provideMerge(WorkspacePaths.layer),
  Layer.provideMerge(
    ServerConfig.ServerConfig.layerTest(process.cwd(), { prefix: "t3-workspace-save-test-" }),
  ),
  Layer.provideMerge(NodeServices.layer),
);

const setup = Effect.gen(function* () {
  const service = yield* WorkspaceFileSystem.WorkspaceFileSystem;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3code-workspace-save-" });
  const file = path.join(cwd, "notes.md");
  const onDisk = (contents: string) =>
    fileSystem.writeFileString(file, contents).pipe(Effect.orDie);
  const read = fileSystem.readFileString(file).pipe(Effect.orDie);
  const save = (contents: string, madeFrom: string) =>
    service.writeFile({
      cwd,
      relativePath: "notes.md",
      contents,
      ifRevisions: [fileContentRevision(madeFrom)],
    });
  return { service, fileSystem, cwd, file, onDisk, read, save };
});

it.layer(layerTest, { excludeTestServices: true })("WorkspaceFileSystem save guard", (it) => {
  describe("writeFile with ifRevisions", () => {
    it.effect("refuses a stale editor save instead of replacing an agent's change", () =>
      Effect.gen(function* () {
        const { service, cwd, onDisk, read, save } = yield* setup;
        yield* onDisk("\uFEFFone\n");
        const opened = yield* service.readFile({ cwd, relativePath: "notes.md" });
        yield* save("two\n", opened.contents);
        expect(yield* read).toBe("two\n");

        yield* onDisk("from an agent\n");
        const changed = yield* Effect.flip(save("two\ntyped", "two\n"));
        expect(changed._tag).toBe("WorkspaceFileChangedError");
        expect(yield* read).toBe("from an agent\n");

        // Somebody else, or a save whose answer got lost, already wrote this text.
        yield* save("from an agent\n", "two\n");
      }),
    );

    it.effect("lets only one of two saves made from the same text through", () =>
      Effect.gen(function* () {
        const { onDisk, read, save } = yield* setup;
        yield* onDisk("one\n");
        const saves = yield* Effect.forEach(
          ["a\n", "b\n"],
          (contents) => Effect.exit(save(contents, "one\n")),
          { concurrency: "unbounded" },
        );
        expect(saves.filter(Exit.isSuccess)).toHaveLength(1);
        expect(yield* read).toBe(Exit.isSuccess(saves[0]!) ? "a\n" : "b\n");
      }),
    );

    it.effect("does not write back a file that was deleted", () =>
      Effect.gen(function* () {
        const { fileSystem, file, onDisk, save } = yield* setup;
        yield* onDisk("");
        yield* fileSystem.remove(file);
        const deleted = yield* Effect.flip(save("typed", ""));
        expect(deleted._tag).toBe("WorkspaceFileChangedError");
        expect(yield* fileSystem.exists(file)).toBe(false);
      }),
    );

    it.effect("compares a file that grew past the editor's read limit", () =>
      Effect.gen(function* () {
        const { onDisk, read, save } = yield* setup;
        const large = "x".repeat(1024 * 1024 + 1);
        yield* onDisk(large);
        yield* save(`${large}y`, large);
        expect(yield* read).toBe(`${large}y`);
      }),
    );

    it.effect("keeps the next save waiting while an abandoned write is still on the disk", () =>
      Effect.gen(function* () {
        const { service, cwd, read, onDisk, save } = yield* setup;
        yield* onDisk("one\n");
        const saveOther = service.writeFile({ cwd, relativePath: "other.md", contents: "two\n" });
        // The service writes through node:fs/promises, whose ESM exports follow this object.
        const fsPromises: {
          writeFile: (target: string, contents: string, ...rest: Array<never>) => Promise<void>;
        } = NodeModule.createRequire(import.meta.url)("node:fs/promises");
        const { writeFile } = fsPromises;
        const started = Promise.withResolvers<void>();
        const disk = Promise.withResolvers<void>();
        yield* Effect.acquireRelease(
          Effect.sync(() => {
            fsPromises.writeFile = async (target, contents, ...rest) => {
              if (contents === "first\n") {
                started.resolve();
                await disk.promise;
              }
              await writeFile(target, contents, ...rest);
            };
            NodeModule.syncBuiltinESMExports();
          }),
          () =>
            Effect.sync(() => {
              disk.resolve();
              fsPromises.writeFile = writeFile;
              NodeModule.syncBuiltinESMExports();
            }),
        );

        const first = yield* Effect.forkChild(save("first\n", "one\n"));
        yield* Effect.promise(() => started.promise);
        // The client leaves without waiting for the disk.
        yield* Fiber.interrupt(first);
        const next = yield* Effect.forkChild(Effect.flip(save("next\n", "one\n")));
        // Two whole saves of another file take longer than the way to the disk that `next` has.
        yield* saveOther;
        yield* saveOther;
        disk.resolve();
        expect((yield* Fiber.join(next))._tag).toBe("WorkspaceFileChangedError");
        expect(yield* read).toBe("first\n");
      }),
    );
  });

  it.effect("without ifRevisions still replaces what is there", () =>
    Effect.gen(function* () {
      const { service, cwd, onDisk, read } = yield* setup;
      yield* onDisk("from an agent\n");
      yield* service.writeFile({ cwd, relativePath: "notes.md", contents: "typed" });
      expect(yield* read).toBe("typed");
    }),
  );
});
