// oxlint-disable-next-line effecttsgo/node-builtin-import -- Effect's FileSystem has no O_NOFOLLOW open flag.
import * as NodeFS from "node:fs";

import {
  FWAI_DESKTOP_LOCAL_GRANT_DIRECTORY,
  FWAI_DESKTOP_LOCAL_GRANT_FILE,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

/** A pairing code is a few dozen characters; anything larger is not one. */
const MAX_GRANT_BYTES = 1_024;

export class LocalGrantFileRefused extends Schema.TaggedError<LocalGrantFileRefused>()(
  "LocalGrantFileRefused",
  { reason: Schema.String, cause: Schema.optional(Schema.Defect()) },
) {
  override get message() {
    return `The server's local grant file was refused: ${this.reason}.`;
  }
}

const notReadable = (cause: unknown) =>
  new LocalGrantFileRefused({ reason: "not readable here", cause });
const notAGrant = () => new LocalGrantFileRefused({ reason: "not a grant file" });
const notPrivate = () => new LocalGrantFileRefused({ reason: "not private to this user" });

const fs = <A>(run: () => Promise<A>) => Effect.tryPromise({ try: run, catch: notReadable });

const isPrivateTo = (info: NodeFS.Stats, uid: number) =>
  info.uid === uid && (info.mode & 0o077) === 0;

/**
 * Reads the code a server wrote for this desktop (FWAI_DESKTOP_LOCAL_GRANT_PATH). The server names
 * the path, so only a grant file is read: an absolute path with a grant file's name, never through
 * a symbolic link, a regular file of a code's size and, on POSIX, a file and directory owned by
 * this user and private to it. The checks run on the open handle the code is read from.
 */
export const readLocalGrantFile = Effect.fn("desktop.fwai.readLocalGrantFile")(function* (
  file: string,
  owner: { readonly uid: number | undefined },
) {
  const path = yield* Path.Path;
  const directory = path.dirname(file);
  if (
    !path.isAbsolute(file) ||
    !FWAI_DESKTOP_LOCAL_GRANT_FILE.test(path.basename(file)) ||
    path.basename(directory) !== FWAI_DESKTOP_LOCAL_GRANT_DIRECTORY
  ) {
    return yield* notAGrant();
  }
  const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = NodeFS.constants;
  if (owner.uid !== undefined) {
    // Only this user can create entries in its own private directory, so nobody else can plant
    // a link or a hard link to one of this user's files there.
    const parent = yield* fs(() => NodeFS.promises.lstat(directory));
    if (!parent.isDirectory()) return yield* notAGrant();
    if (!isPrivateTo(parent, owner.uid)) return yield* notPrivate();
  }
  if (O_NOFOLLOW === undefined) {
    // Windows has no O_NOFOLLOW.
    if ((yield* fs(() => NodeFS.promises.lstat(file))).isSymbolicLink()) return yield* notAGrant();
  }
  return yield* Effect.acquireUseRelease(
    fs(() => NodeFS.promises.open(file, O_RDONLY | (O_NOFOLLOW ?? 0) | (O_NONBLOCK ?? 0))),
    (handle) =>
      Effect.gen(function* () {
        const info = yield* fs(() => handle.stat());
        if (!info.isFile() || info.size > MAX_GRANT_BYTES) return yield* notAGrant();
        if (owner.uid !== undefined && (!isPrivateTo(info, owner.uid) || info.nlink !== 1)) {
          return yield* notPrivate();
        }
        const code = yield* fs(() => handle.readFile({ encoding: "utf8" }));
        return code.trim();
      }),
    (handle) => Effect.promise(() => handle.close().catch(() => undefined)),
  );
});
