// oxlint-disable effecttsgo/node-builtin-import -- mkfifo makes a pipe with no writer to open.
import * as NodeChildProcess from "node:child_process";

import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { type ReplyFileRoots, checkReplyFiles, readCheckedReplyFile } from "./ChatBotReplyFiles.ts";

// fwai: which files a group chat reply may carry, and that reading them never hangs or follows a
// link out of where they may come from.

const text = (value: string) => new TextEncoder().encode(value);

/** Both passes back to back, as the tool does when nothing changes in between. */
const readReplyFiles = (paths: ReadonlyArray<string>, roots: ReplyFileRoots) =>
  checkReplyFiles(paths, roots).pipe(
    Effect.flatMap((checked) =>
      Effect.forEach(checked, (file) =>
        readCheckedReplyFile(file).pipe(Effect.map((bytes) => ({ name: file.name, bytes }))),
      ),
    ),
  );

/** A checkout, the delivery's folder and a shared screenshot folder, next to an outside one. */
const world = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const base = yield* fs.makeTempDirectoryScoped();
  const dirs = {
    checkout: path.join(base, "checkout"),
    folder: path.join(base, "delivery"),
    shots: path.join(base, "shots"),
    outside: path.join(base, "outside"),
  };
  for (const dir of Object.values(dirs)) yield* fs.makeDirectory(dir, { recursive: true });
  const write = (file: string, bytes: Uint8Array) =>
    fs
      .makeDirectory(path.dirname(file), { recursive: true })
      .pipe(Effect.andThen(fs.writeFile(file, bytes)), Effect.as(file));
  const ownShot = yield* write(path.join(dirs.shots, "mine.png"), text("png"));
  yield* write(path.join(dirs.shots, "owners.png"), text("png"));
  const roots: ReplyFileRoots = {
    directories: [dirs.checkout, dirs.folder],
    files: new Set([ownShot]),
  };
  const refusal = (paths: ReadonlyArray<string>) =>
    readReplyFiles(paths, roots).pipe(
      Effect.flip,
      Effect.map((error) => ({ code: error.code, message: error.message })),
    );
  return { fs, path, dirs, write, roots, refusal, ownShot };
});

describe("the files a group chat reply may carry", () => {
  it.effect("reads files from the checkout, its own folder and its own screenshots, in order", () =>
    Effect.gen(function* () {
      const { path, dirs, write, roots, ownShot } = yield* world;
      const notes = yield* write(path.join(dirs.checkout, "out", "notes.md"), text("# notes"));
      const chart = yield* write(path.join(dirs.folder, "chart.csv"), text("a,b"));
      // A name starting with ".." is still inside its folder.
      const dotted = yield* write(path.join(dirs.checkout, "..odd.txt"), text("odd"));
      const files = yield* readReplyFiles([chart, notes, ownShot, dotted], roots);
      expect(files.map((file) => file.name)).toEqual([
        "chart.csv",
        "notes.md",
        "mine.png",
        "..odd.txt",
      ]);
      expect(new TextDecoder().decode(files[1]!.bytes)).toBe("# notes");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("refuses what is outside, relative, missing, or another thread's screenshot", () =>
    Effect.gen(function* () {
      const { path, dirs, write, refusal } = yield* world;
      const secret = yield* write(path.join(dirs.outside, "secret.json"), text("{}"));
      for (const candidate of [
        secret,
        path.join(dirs.shots, "owners.png"),
        "notes.md",
        path.join(dirs.checkout, "missing.txt"),
      ]) {
        expect((yield* refusal([candidate])).code).toBe("attachment_rejected");
      }
      expect((yield* refusal([secret])).message).toContain("outside what this request may send");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("judges a link by where it leads", () =>
    Effect.gen(function* () {
      const { fs, path, dirs, write, roots, refusal } = yield* world;
      const secret = yield* write(path.join(dirs.outside, "secret.txt"), text("key"));
      const out = path.join(dirs.checkout, "looks-fine.txt");
      yield* fs.symlink(secret, out);
      expect((yield* refusal([out])).code).toBe("attachment_rejected");
      const real = yield* write(path.join(dirs.checkout, "real.txt"), text("ok"));
      const inside = path.join(dirs.checkout, "alias.txt");
      yield* fs.symlink(real, inside);
      const [file] = yield* readReplyFiles([inside], roots);
      expect(file?.name).toBe("alias.txt");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("refuses folders and pipes without waiting on them", () =>
    Effect.gen(function* () {
      const { fs, path, dirs, refusal } = yield* world;
      const folder = path.join(dirs.checkout, "notes.txt");
      yield* fs.makeDirectory(folder);
      expect((yield* refusal([folder])).message).toContain("not a regular file");
      if (yield* HostProcess.isWindows) return;
      const pipe = path.join(dirs.checkout, "pipe.txt");
      NodeChildProcess.execFileSync("mkfifo", [pipe]);
      expect((yield* refusal([pipe])).message).toContain("not a regular file");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("refuses types the chat does not take, empty files and files over the limit", () =>
    Effect.gen(function* () {
      const { fs, path, dirs, write, refusal } = yield* world;
      const exe = yield* write(path.join(dirs.checkout, "tool.exe"), text("MZ"));
      expect((yield* refusal([exe])).message).toContain("not a type the group chat takes");
      const env = yield* write(path.join(dirs.checkout, ".env"), text("KEY=1"));
      expect((yield* refusal([env])).code).toBe("attachment_rejected");
      const empty = yield* write(path.join(dirs.checkout, "empty.txt"), new Uint8Array());
      expect((yield* refusal([empty])).message).toContain("empty");
      // Images stop at 10 MB; a sparse file is that large without writing it.
      const big = path.join(dirs.checkout, "big.png");
      yield* write(big, text("x"));
      yield* fs.truncate(big, 10 * 1024 * 1024 + 1);
      expect((yield* refusal([big])).message).toContain("too large");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("cleans a long name to what the relay takes, keeping its type", () =>
    Effect.gen(function* () {
      const { path, dirs, write, roots } = yield* world;
      const long = yield* write(path.join(dirs.checkout, `${"r".repeat(230)}.txt`), text("ok"));
      const [file] = yield* readReplyFiles([long], roots);
      expect(file?.name).toHaveLength(200);
      expect(file?.name.endsWith(".txt")).toBe(true);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("takes videos up to 50 MB, checked without reading them", () =>
    Effect.gen(function* () {
      const { fs, path, dirs, write, roots, refusal } = yield* world;
      const clip = yield* write(path.join(dirs.checkout, "demo.mp4"), text("x"));
      yield* fs.truncate(clip, 50 * 1024 * 1024);
      const [checked] = yield* checkReplyFiles([clip], roots);
      expect(checked?.name).toBe("demo.mp4");
      expect(checked?.limit).toBe(50 * 1024 * 1024);
      const big = yield* write(path.join(dirs.checkout, "big.mov"), text("x"));
      yield* fs.truncate(big, 50 * 1024 * 1024 + 1);
      expect((yield* refusal([big])).message).toContain("too large");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("refuses a file changed between the check and the upload", () =>
    Effect.gen(function* () {
      const { fs, path, dirs, write, roots } = yield* world;
      const secret = yield* write(path.join(dirs.outside, "secret.txt"), text("key"));
      const checkedAs = (name: string) =>
        write(path.join(dirs.checkout, name), text("ok")).pipe(
          Effect.flatMap((file) => checkReplyFiles([file], roots)),
          Effect.map(([checked]) => checked!),
        );
      const readRefusal = (file: Effect.Success<ReturnType<typeof checkedAs>>) =>
        readCheckedReplyFile(file).pipe(
          Effect.flip,
          Effect.map((error) => error.message),
        );

      // Swapped for a link out of the checkout.
      const linked = yield* checkedAs("linked.txt");
      yield* fs.remove(linked.resolved);
      yield* fs.symlink(secret, linked.resolved);
      expect(yield* readRefusal(linked)).toContain("replaced");

      // Swapped for another file under the same name.
      const swapped = yield* checkedAs("swapped.txt");
      const other = yield* write(path.join(dirs.checkout, "other.txt"), text("other"));
      yield* fs.rename(other, swapped.resolved);
      expect(yield* readRefusal(swapped)).toContain("replaced");

      // Grown past its type's limit.
      const grown = yield* checkedAs("grown.png");
      yield* fs.truncate(grown.resolved, 10 * 1024 * 1024 + 1);
      expect(yield* readRefusal(grown)).toContain("too large");

      const emptied = yield* checkedAs("emptied.txt");
      yield* fs.truncate(emptied.resolved, 0);
      expect(yield* readRefusal(emptied)).toContain("empty");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
