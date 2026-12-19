// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/extends-native-error -- Replaces files in synced folders with node:fs, called from plain Node code on both sides.
// fwai: settling a conflict replaces the loser's bytes with the winner's in one rename, so no
// reader (an editor, git, the other side's sync) ever sees the file missing.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

/**
 * Lock files this process holds while it swaps a git file in, counted per path. The git activity
 * watchers on both sides skip them: our own lock must not pause sync or turn the cloud's agent away.
 */
const ownLocks = new Map<string, number>();

export const isOwnLock = (absolutePath: string) =>
  (ownLocks.get(NodePath.resolve(absolutePath)) ?? 0) > 0;

const holdLock = (path: string) => ownLocks.set(path, (ownLocks.get(path) ?? 0) + 1);
const releaseLock = (path: string) => {
  const count = (ownLocks.get(path) ?? 0) - 1;
  if (count > 0) ownLocks.set(path, count);
  else ownLocks.delete(path);
};

/** Mutagen's digest of a file's bytes: SHA-1, hex. */
export const sha1Hex = (bytes: Uint8Array) =>
  NodeCrypto.createHash("sha1").update(bytes).digest("hex");

export interface FileState {
  readonly bytes: Buffer;
  readonly digest: string;
  readonly executable: boolean;
}

/** A regular file's bytes and digest, or null for anything else (missing, a folder, a symlink). */
export const readFileState = (absolutePath: string): FileState | null => {
  let stat: NodeFS.Stats;
  try {
    stat = NodeFS.lstatSync(absolutePath);
  } catch {
    return null;
  }
  if (!stat.isFile()) return null;
  const bytes = NodeFS.readFileSync(absolutePath);
  return { bytes, digest: sha1Hex(bytes), executable: (stat.mode & 0o111) !== 0 };
};

export class StaleFileError extends Error {}

const inGitDir = (absolutePath: string) => absolutePath.split(NodePath.sep).includes(".git");

/**
 * Writes `bytes` over `absolutePath` (null removes it), only while its digest is still
 * `expectedDigest` (null: no file). Inside `.git` it takes git's own `<file>.lock`, so a git
 * command running on this side waits for it or fails instead of interleaving; elsewhere a temp
 * file in the same folder is renamed over the old one.
 */
export const replaceFile = (input: {
  readonly absolutePath: string;
  readonly expectedDigest: string | null;
  readonly bytes: Uint8Array | null;
  readonly executable?: boolean | undefined;
}) => {
  const target = NodePath.resolve(input.absolutePath);
  const check = () => {
    const digest = currentDigest(target);
    if (digest !== input.expectedDigest) {
      throw new StaleFileError(`${target} changed since the conflict was reported`);
    }
  };
  // Nothing there and nothing to write: already settled (its folder may not exist either).
  if (input.bytes === null && input.expectedDigest === null) {
    check();
    return;
  }
  const git = inGitDir(target);
  const temporary = git
    ? `${target}.lock`
    : NodePath.join(
        NodePath.dirname(target),
        `.fwai-swap-${NodeCrypto.randomBytes(6).toString("hex")}`,
      );
  if (input.bytes !== null) NodeFS.mkdirSync(NodePath.dirname(target), { recursive: true });
  // `wx`: a lock someone else holds (git running here) refuses the swap; that one is not ours.
  let handle: number | null = NodeFS.openSync(
    temporary,
    "wx",
    input.executable === true ? 0o755 : 0o644,
  );
  if (git) holdLock(temporary);
  try {
    check();
    if (input.bytes === null) {
      NodeFS.closeSync(handle);
      handle = null;
      NodeFS.rmSync(target, { force: true });
      NodeFS.rmSync(temporary, { force: true });
      return;
    }
    NodeFS.writeSync(handle, input.bytes);
    NodeFS.fsyncSync(handle);
    NodeFS.closeSync(handle);
    handle = null;
    NodeFS.renameSync(temporary, target);
  } catch (error) {
    if (handle !== null) NodeFS.closeSync(handle);
    NodeFS.rmSync(temporary, { force: true });
    throw error;
  } finally {
    if (git) releaseLock(temporary);
  }
};

/** Whether `absolutePath` still holds `expectedDigest` (null: nothing there), as a write checks. */
export const stillMatches = (absolutePath: string, expectedDigest: string | null) => {
  try {
    return currentDigest(NodePath.resolve(absolutePath)) === expectedDigest;
  } catch {
    return false;
  }
};

/**
 * The digest of a regular file, or null when nothing is there. Anything else (a folder, a
 * symlink) is never what a settlement expects.
 */
const currentDigest = (target: string): string | null => {
  let stat: NodeFS.Stats;
  try {
    stat = NodeFS.lstatSync(target);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return null;
    throw error;
  }
  if (!stat.isFile()) throw new StaleFileError(`${target} is not a regular file`);
  return sha1Hex(NodeFS.readFileSync(target));
};

/**
 * A path relative to a synced folder, resolved inside its real location; null for anything that
 * escapes, including through a symlinked folder on the way (repository content or an agent could
 * plant `sub -> ~/.ssh`). The last segment may be a symlink: it is replaced, never followed.
 */
export const resolveInside = (root: string, relative: string): string | null => {
  if (/[\\\u0000]/.test(relative) || NodePath.posix.isAbsolute(relative)) return null;
  const normalized = NodePath.posix.normalize(relative);
  if (normalized === "." || normalized === ".." || normalized.startsWith("../")) return null;
  let realRoot: string;
  try {
    realRoot = NodeFS.realpathSync(root);
  } catch {
    return null;
  }
  const segments = normalized.split("/");
  let current = realRoot;
  // Every existing folder on the way must be a real folder, not a symlink to elsewhere.
  for (const segment of segments.slice(0, -1)) {
    current = NodePath.join(current, segment);
    let stat: NodeFS.Stats;
    try {
      stat = NodeFS.lstatSync(current);
    } catch {
      // Missing from here on: nothing to follow; the write creates real folders.
      break;
    }
    if (!stat.isDirectory()) return null;
  }
  const resolved = NodePath.join(realRoot, ...segments);
  return resolved.startsWith(`${realRoot}${NodePath.sep}`) ? resolved : null;
};
