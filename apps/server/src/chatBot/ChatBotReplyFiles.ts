import {
  CHAT_ATTACHMENT_ACCEPT,
  chatAttachmentMaxBytes,
  chatAttachmentNameAllowed,
  cleanAttachmentName,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import { openMediaFile } from "../assets/MediaFile.ts";
import { ChatBotToolError } from "./ChatBotService.ts";

// fwai: the files `fwai_chat_attach` may send, read safely. Group members (maybe from outside the
// owner's organization) can download them, so a group run sends only what it made or was given
// for this request: its thread's checkout, its own folder, its own screenshots, and the worktrees
// of tasks it delegated. The relay still decides each file's type from its bytes.

export interface ReplyFileRoots {
  /** Folders whose files may go, followed through links before comparing. */
  readonly directories: ReadonlyArray<string>;
  /** Single files that may go (the delivery's own screenshots from a shared folder). */
  readonly files: ReadonlySet<string>;
}

/** A path that may go, checked but not read: the upload reads it again by this identity. */
export interface CheckedReplyFile {
  readonly name: string;
  readonly resolved: string;
  readonly limit: number;
  readonly identity: { readonly device: string; readonly inode: string };
}

const rejected = (message: string) =>
  new ChatBotToolError({ code: "attachment_rejected", message });

const KINDS = `Allowed: ${CHAT_ATTACHMENT_ACCEPT.join(", ")}.`;

/** `child` is `root` or inside it; a name starting with `..` inside it counts. */
const isInside = (path: Path.Path, root: string, child: string) => {
  const relative = path.relative(root, child);
  return (
    relative === "" ||
    (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
  );
};

const readAll = (
  handle: {
    readonly read: (
      buffer: Uint8Array,
      offset: number,
      length: number,
      position: number,
    ) => Promise<{ bytesRead: number }>;
  },
  size: number,
) =>
  Effect.tryPromise({
    try: async () => {
      // Sized by the check, plus one byte to tell a file that grew since.
      const buffer = new Uint8Array(size + 1);
      let filled = 0;
      while (filled < buffer.length) {
        const { bytesRead } = await handle.read(buffer, filled, buffer.length - filled, filled);
        if (bytesRead === 0) break;
        filled += bytesRead;
      }
      return buffer.subarray(0, filled);
    },
    catch: () => rejected("A file could not be read."),
  });

const tooLarge = (shown: string, limit: number) =>
  rejected(`${shown} is too large: at most ${Math.floor(limit / (1024 * 1024))} MB for this type.`);

/**
 * Every path checked, in order, without reading it; the first that may not go fails the whole
 * call, so a caller never half-replaces what the reply carries.
 */
export const checkReplyFiles = Effect.fn("ChatBotReplyFiles.check")(function* (
  paths: ReadonlyArray<string>,
  roots: ReplyFileRoots,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const real = (candidate: string) =>
    fs.realPath(candidate).pipe(Effect.option, Effect.map(Option.getOrUndefined));
  // A root that is gone (an unused folder, a cleaned-up worktree) is skipped, not an error.
  const directories = (yield* Effect.forEach(roots.directories, real)).filter(
    (root): root is string => root !== undefined,
  );
  const files = new Set(
    (yield* Effect.forEach([...roots.files], real)).filter(
      (file): file is string => file !== undefined,
    ),
  );
  const checked: Array<CheckedReplyFile> = [];
  for (const candidate of paths) {
    const shown = `"${candidate}"`;
    if (!path.isAbsolute(candidate)) {
      return yield* rejected(`${shown} is not an absolute path.`);
    }
    const resolved = yield* real(candidate);
    if (resolved === undefined) return yield* rejected(`There is no file at ${shown}.`);
    if (!files.has(resolved) && !directories.some((root) => isInside(path, root, resolved))) {
      return yield* rejected(
        `${shown} is outside what this request may send: only files in this thread's checkout, your request folder, screenshots you took for this request, or worktrees of tasks you delegated. Save the file there first.`,
      );
    }
    const name = cleanAttachmentName(path.basename(candidate));
    if (name === null || !chatAttachmentNameAllowed(name)) {
      return yield* rejected(`${shown} is not a type the group chat takes. ${KINDS}`);
    }
    const limit = chatAttachmentMaxBytes(name);
    const identity = yield* Effect.scoped(
      Effect.gen(function* () {
        const opened = yield* openMediaFile(resolved).pipe(
          Effect.mapError(() => rejected(`${shown} could not be opened.`)),
        );
        if (opened === null) {
          return yield* rejected(
            `${shown} is not a regular file, or it changed while it was checked.`,
          );
        }
        const size = Number(opened.info.size);
        if (size === 0) return yield* rejected(`${shown} is empty.`);
        if (size > limit) return yield* tooLarge(shown, limit);
        return { device: opened.info.dev.toString(), inode: opened.info.ino.toString() };
      }),
    );
    checked.push({ name, resolved, limit, identity });
  }
  return checked;
});

/**
 * The bytes of a checked file, read when it is uploaded so only one is held at a time. It must
 * still be the file that was checked, within its limit and unchanged while read.
 */
export const readCheckedReplyFile = Effect.fn("ChatBotReplyFiles.read")(function* (
  file: CheckedReplyFile,
) {
  const shown = `"${file.name}"`;
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const opened = yield* openMediaFile(file.resolved, file.identity).pipe(
        Effect.mapError(() => rejected(`${shown} could not be opened.`)),
      );
      if (opened === null) {
        return yield* rejected(`${shown} was replaced after it was checked; nothing changed.`);
      }
      const size = Number(opened.info.size);
      if (size === 0) return yield* rejected(`${shown} is empty.`);
      if (size > file.limit) return yield* tooLarge(shown, file.limit);
      const content = yield* readAll(opened.handle, size);
      if (content.length !== size) {
        return yield* rejected(
          `${shown} changed while it was read; try again once it is finished.`,
        );
      }
      return content;
    }),
  );
});
