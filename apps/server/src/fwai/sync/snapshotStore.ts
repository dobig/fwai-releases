// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date, effecttsgo/extends-native-error -- Hard links, inode identity and utimes are only in node:fs; the Effect service wraps these calls.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import type {
  FwaiSyncSnapshot,
  FwaiSyncSnapshotFileVersion,
  FwaiSyncSnapshotReason,
  FwaiSyncSnapshotRestoreResult,
} from "@t3tools/contracts";

// Snapshots link only to each other, never to the workspace: it sits on another volume, and a
// link to a live file would let later edits rewrite history.

export interface SnapshotStoreOptions {
  /** Where snapshots live; must not be inside the workspace root. */
  readonly storeDir: string;
  /** Only folders under this one are snapshotted, e.g. `~/workspace`. */
  readonly workspaceRoot: string;
  /** Entry names skipped at any depth (`.git`, `node_modules`, …). */
  readonly ignoreNames: ReadonlySet<string>;
  readonly now?: () => Date;
}

export class SnapshotStoreError extends Error {
  readonly code: "invalid_path" | "not_found";
  constructor(code: "invalid_path" | "not_found", message: string) {
    super(message);
    this.code = code;
  }
}

interface Manifest {
  readonly id: string;
  readonly root: string;
  readonly createdAt: string;
  readonly reason: FwaiSyncSnapshotReason;
  readonly files: number;
  readonly bytes: number;
  readonly addedBytes: number;
}

const MANIFEST_SUFFIX = ".json";
const STAMP_PATTERN = /^\d{8}T\d{9}Z(?:-\d+)?$/;

const rootKey = (root: string) =>
  NodeCrypto.createHash("sha256").update(root).digest("hex").slice(0, 12);

const stampOf = (date: Date) => date.toISOString().replace(/[-:.]/g, "");

const isInside = (parent: string, child: string) => {
  const relative = NodePath.relative(parent, child);
  return relative !== "" && !relative.startsWith("..") && !NodePath.isAbsolute(relative);
};

const locks = new Map<string, Promise<unknown>>();
/** Runs `task` after every earlier task on the same key. */
const serialized = <A>(key: string, task: () => Promise<A>): Promise<A> => {
  const previous = locks.get(key) ?? Promise.resolve();
  const next = previous.then(task, task);
  const settled = next.then(
    () => undefined,
    () => undefined,
  );
  locks.set(key, settled);
  void settled.then(() => {
    if (locks.get(key) === settled) locks.delete(key);
  });
  return next;
};

const safeRelative = (path: string) => {
  const normalized = NodePath.posix.normalize(path.replaceAll("\\", "/"));
  if (normalized === "." || normalized === "./") return "";
  if (
    normalized === ".." ||
    normalized.startsWith("../") ||
    NodePath.posix.isAbsolute(normalized)
  ) {
    throw new SnapshotStoreError("invalid_path", `${path} is not inside the folder.`);
  }
  return normalized.replace(/\/$/, "");
};

const statOrNull = async (path: string) => NodeFSP.lstat(path).catch(() => null);

// utimes goes through a float of seconds, so a copied mtime can land a millisecond off.
const sameContent = (a: NodeFS.Stats, b: NodeFS.Stats) =>
  a.size === b.size && Math.abs(a.mtimeMs - b.mtimeMs) < 2;

export const makeSnapshotStore = (options: SnapshotStoreOptions) => {
  const now = options.now ?? (() => new Date());
  const workspaceRoot = NodePath.resolve(options.workspaceRoot);
  const storeDir = NodePath.resolve(options.storeDir);
  if (storeDir === workspaceRoot || isInside(workspaceRoot, storeDir)) {
    throw new Error("The snapshot store must not be inside the workspace root.");
  }

  const ignored = (name: string) => options.ignoreNames.has(name);

  /** A synced folder: anything inside the workspace root, never the store or the root itself. */
  const checkRoot = (path: string) => {
    const absolute = NodePath.resolve(path);
    if (!isInside(workspaceRoot, absolute)) {
      throw new SnapshotStoreError(
        "invalid_path",
        `${path} is not inside the workspace (${workspaceRoot}).`,
      );
    }
    return absolute;
  };

  const rootDir = (root: string) => NodePath.join(storeDir, rootKey(root));

  const readManifests = async (key: string): Promise<Array<Manifest>> => {
    const dir = NodePath.join(storeDir, key);
    const names = await NodeFSP.readdir(dir).catch(() => [] as Array<string>);
    const manifests: Array<Manifest> = [];
    for (const name of names) {
      if (!name.endsWith(MANIFEST_SUFFIX)) continue;
      if (!STAMP_PATTERN.test(name.slice(0, -MANIFEST_SUFFIX.length))) continue;
      try {
        manifests.push(JSON.parse(await NodeFSP.readFile(NodePath.join(dir, name), "utf8")));
      } catch {
        continue;
      }
    }
    return manifests.toSorted((a, b) => b.id.localeCompare(a.id));
  };

  const listKeys = async () =>
    (await NodeFSP.readdir(storeDir).catch(() => [] as Array<string>)).filter((name) =>
      /^[a-f0-9]{12}$/.test(name),
    );

  const treeOf = (id: string) => {
    const [key, stamp] = id.split(".");
    if (key === undefined || stamp === undefined || !STAMP_PATTERN.test(stamp)) {
      throw new SnapshotStoreError("not_found", `No snapshot ${id}.`);
    }
    return NodePath.join(storeDir, key, stamp);
  };

  const manifestOf = async (id: string): Promise<Manifest> => {
    const tree = treeOf(id);
    try {
      return JSON.parse(await NodeFSP.readFile(`${tree}${MANIFEST_SUFFIX}`, "utf8"));
    } catch {
      throw new SnapshotStoreError("not_found", `No snapshot ${id}.`);
    }
  };

  /** Copies `root` into a new tree, linking files unchanged since `previous`. */
  const copyTree = async (root: string, target: string, previous: string | null) => {
    let files = 0;
    let bytes = 0;
    let addedBytes = 0;
    let changed = previous === null;
    const walk = async (relative: string) => {
      const source = NodePath.join(root, relative);
      const entries = await NodeFSP.readdir(source, { withFileTypes: true }).catch(() => []);
      await NodeFSP.mkdir(NodePath.join(target, relative), { recursive: true });
      let previousNames: Set<string> | null = null;
      if (previous !== null && !changed) {
        previousNames = new Set(
          (
            await NodeFSP.readdir(NodePath.join(previous, relative), { withFileTypes: true }).catch(
              () => [],
            )
          ).map((entry) => entry.name),
        );
      }
      const seen = new Set<string>();
      for (const entry of entries) {
        if (ignored(entry.name)) continue;
        seen.add(entry.name);
        const childRelative = NodePath.join(relative, entry.name);
        const from = NodePath.join(root, childRelative);
        const to = NodePath.join(target, childRelative);
        if (entry.isDirectory()) {
          await walk(childRelative);
          continue;
        }
        if (entry.isSymbolicLink()) {
          const link = await NodeFSP.readlink(from).catch(() => null);
          if (link === null) continue;
          await NodeFSP.symlink(link, to);
          const old =
            previous === null
              ? null
              : await NodeFSP.readlink(NodePath.join(previous, childRelative)).catch(() => null);
          if (old !== link) changed = true;
          continue;
        }
        if (!entry.isFile()) continue;
        const stat = await statOrNull(from);
        if (stat === null || !stat.isFile()) continue;
        files++;
        bytes += stat.size;
        if (previous !== null) {
          const old = await statOrNull(NodePath.join(previous, childRelative));
          if (old !== null && old.isFile() && sameContent(old, stat)) {
            await NodeFSP.link(NodePath.join(previous, childRelative), to);
            continue;
          }
        }
        changed = true;
        addedBytes += stat.size;
        await NodeFSP.copyFile(from, to);
        await NodeFSP.chmod(to, stat.mode & 0o777);
        await NodeFSP.utimes(to, stat.atime, stat.mtime);
      }
      if (previousNames !== null) {
        for (const name of previousNames) {
          if (!seen.has(name) && !ignored(name)) changed = true;
        }
      }
    };
    await walk("");
    return { files, bytes, addedBytes, changed };
  };

  /**
   * Snapshots `root`. When nothing changed since the latest snapshot, returns that one instead of
   * keeping an identical copy.
   */
  const create = async (
    root: string,
    reason: FwaiSyncSnapshotReason,
  ): Promise<{ snapshot: FwaiSyncSnapshot; created: boolean }> => {
    const resolved = checkRoot(root);
    const key = rootKey(resolved);
    return serialized(key, async () => {
      const stat = await statOrNull(resolved);
      if (stat === null || !stat.isDirectory()) {
        throw new SnapshotStoreError("not_found", `${root} is not a folder.`);
      }
      const dir = rootDir(resolved);
      await NodeFSP.mkdir(dir, { recursive: true, mode: 0o700 });
      const latest = (await readManifests(key))[0] ?? null;
      const createdAt = now();
      let stamp = stampOf(createdAt);
      for (let attempt = 1; NodeFS.existsSync(NodePath.join(dir, stamp)); attempt++) {
        stamp = `${stampOf(createdAt)}-${attempt}`;
      }
      const temporary = NodePath.join(dir, `.tmp-${stamp}-${process.pid}`);
      await NodeFSP.rm(temporary, { recursive: true, force: true });
      try {
        const result = await copyTree(
          resolved,
          temporary,
          latest === null ? null : NodePath.join(dir, latest.id.split(".")[1]!),
        );
        if (!result.changed && latest !== null) {
          await NodeFSP.rm(temporary, { recursive: true, force: true });
          return { snapshot: toSnapshot(latest), created: false };
        }
        const manifest: Manifest = {
          id: `${key}.${stamp}`,
          root: resolved,
          createdAt: createdAt.toISOString(),
          reason,
          files: result.files,
          bytes: result.bytes,
          addedBytes: result.addedBytes,
        };
        await NodeFSP.rename(temporary, NodePath.join(dir, stamp));
        await NodeFSP.writeFile(
          NodePath.join(dir, `${stamp}${MANIFEST_SUFFIX}`),
          `${JSON.stringify(manifest)}\n`,
        );
        return { snapshot: toSnapshot(manifest), created: true };
      } catch (error) {
        await NodeFSP.rm(temporary, { recursive: true, force: true }).catch(() => undefined);
        throw error;
      }
    });
  };

  const list = async (root?: string): Promise<Array<FwaiSyncSnapshot>> => {
    const keys = root === undefined ? await listKeys() : [rootKey(NodePath.resolve(root))];
    const all = (await Promise.all(keys.map(readManifests))).flat();
    return all.toSorted((a, b) => b.createdAt.localeCompare(a.createdAt)).map(toSnapshot);
  };

  const fileVersions = async (
    root: string,
    path: string,
  ): Promise<Array<FwaiSyncSnapshotFileVersion>> => {
    const relative = safeRelative(path);
    const versions: Array<FwaiSyncSnapshotFileVersion> = [];
    let lastInode: number | null = null;
    for (const manifest of await readManifests(rootKey(NodePath.resolve(root)))) {
      const stat = await statOrNull(NodePath.join(treeOf(manifest.id), relative));
      if (stat === null || !stat.isFile()) continue;
      // Hard links share an inode: the same inode is the same version.
      if (stat.ino === lastInode) continue;
      lastInode = stat.ino;
      versions.push({
        snapshotId: manifest.id,
        createdAt: manifest.createdAt,
        size: stat.size,
        modifiedAt: stat.mtime.toISOString(),
      });
    }
    return versions;
  };

  /** Writes `from` over `to` through a temporary file, so a reader never sees half a file. */
  const copyIn = async (from: string, to: string, stat: NodeFS.Stats) => {
    await NodeFSP.mkdir(NodePath.dirname(to), { recursive: true });
    const existing = await statOrNull(to);
    if (existing?.isDirectory()) await NodeFSP.rm(to, { recursive: true, force: true });
    if (stat.isSymbolicLink()) {
      await NodeFSP.rm(to, { force: true });
      await NodeFSP.symlink(await NodeFSP.readlink(from), to);
      return;
    }
    const temporary = `${to}.fwai-restore-${process.pid}`;
    await NodeFSP.copyFile(from, temporary);
    await NodeFSP.chmod(temporary, stat.mode & 0o777);
    await NodeFSP.utimes(temporary, stat.atime, stat.mtime);
    await NodeFSP.rename(temporary, to);
  };

  /** Makes `target` match `source` (both relative to their trees); returns the counts. */
  const restoreEntry = async (
    tree: string,
    root: string,
    relative: string,
    removeExtra: boolean,
  ) => {
    let restoredFiles = 0;
    let removedFiles = 0;
    const visit = async (rel: string) => {
      const from = NodePath.join(tree, rel);
      const to = NodePath.join(root, rel);
      const stat = await statOrNull(from);
      if (stat === null) return;
      if (stat.isDirectory()) {
        const current = await statOrNull(to);
        if (current !== null && !current.isDirectory()) {
          await NodeFSP.rm(to, { force: true });
          removedFiles++;
        }
        await NodeFSP.mkdir(to, { recursive: true });
        const names = new Set(await NodeFSP.readdir(from));
        for (const name of names) await visit(NodePath.join(rel, name));
        if (removeExtra) {
          for (const entry of await NodeFSP.readdir(to, { withFileTypes: true })) {
            if (names.has(entry.name) || ignored(entry.name)) continue;
            removedFiles += await countFiles(NodePath.join(to, entry.name));
            await NodeFSP.rm(NodePath.join(to, entry.name), { recursive: true, force: true });
          }
        }
        return;
      }
      const current = await statOrNull(to);
      if (current !== null && current.isFile() && stat.isFile() && sameContent(current, stat)) {
        return;
      }
      await copyIn(from, to, stat);
      restoredFiles++;
    };
    await visit(relative);
    return { restoredFiles, removedFiles };
  };

  const restore = async (
    snapshotId: string,
    paths?: ReadonlyArray<string>,
  ): Promise<FwaiSyncSnapshotRestoreResult> => {
    const manifest = await manifestOf(snapshotId);
    const tree = treeOf(snapshotId);
    const relatives = paths === undefined ? [""] : paths.map(safeRelative);
    for (const relative of relatives) {
      if (relative !== "" && (await statOrNull(NodePath.join(tree, relative))) === null) {
        throw new SnapshotStoreError("not_found", `${relative} is not in snapshot ${snapshotId}.`);
      }
    }
    const undo = await create(manifest.root, "before-restore");
    return serialized(rootKey(manifest.root), async () => {
      let restoredFiles = 0;
      let removedFiles = 0;
      for (const relative of relatives) {
        const result = await restoreEntry(tree, manifest.root, relative, paths === undefined);
        restoredFiles += result.restoredFiles;
        removedFiles += result.removedFiles;
      }
      return {
        restoredFiles,
        removedFiles,
        undoSnapshotId: undo.created ? undo.snapshot.id : null,
      };
    });
  };

  /**
   * Drops snapshots older than `keepDays`, then the oldest until the store's distinct files fit in
   * `maxBytes`. Each folder's newest snapshot always stays.
   */
  const prune = async (input: { readonly keepDays: number; readonly maxBytes: number }) => {
    const cutoff = now().getTime() - input.keepDays * 86_400_000;
    const all = (await Promise.all((await listKeys()).map(readManifests))).flat();
    const newest = new Set<string>();
    const byRoot = new Map<string, Manifest>();
    for (const manifest of all) {
      const current = byRoot.get(manifest.root);
      if (current === undefined || manifest.id > current.id) byRoot.set(manifest.root, manifest);
    }
    for (const manifest of byRoot.values()) newest.add(manifest.id);
    const removed: Array<string> = [];
    const drop = async (manifest: Manifest) => {
      await serialized(rootKey(manifest.root), async () => {
        const tree = treeOf(manifest.id);
        await NodeFSP.rm(`${tree}${MANIFEST_SUFFIX}`, { force: true });
        await NodeFSP.rm(tree, { recursive: true, force: true });
      });
      removed.push(manifest.id);
    };
    const candidates = all
      .filter((manifest) => !newest.has(manifest.id))
      .toSorted((a, b) => a.createdAt.localeCompare(b.createdAt));
    const kept: Array<Manifest> = [];
    for (const manifest of candidates) {
      if (new Date(manifest.createdAt).getTime() < cutoff) await drop(manifest);
      else kept.push(manifest);
    }
    let size = await storeBytes();
    while (size > input.maxBytes && kept.length > 0) {
      await drop(kept.shift()!);
      size = await storeBytes();
    }
    return { removed, bytes: size };
  };

  /** Bytes of distinct files across every snapshot (hard links count once). */
  const storeBytes = async () => {
    const inodes = new Set<number>();
    let total = 0;
    const walk = async (dir: string) => {
      for (const entry of await NodeFSP.readdir(dir, { withFileTypes: true }).catch(() => [])) {
        const path = NodePath.join(dir, entry.name);
        if (entry.isDirectory()) await walk(path);
        else if (entry.isFile()) {
          const stat = await statOrNull(path);
          if (stat === null || inodes.has(stat.ino)) continue;
          inodes.add(stat.ino);
          total += stat.size;
        }
      }
    };
    for (const key of await listKeys()) {
      for (const entry of await NodeFSP.readdir(NodePath.join(storeDir, key), {
        withFileTypes: true,
      }).catch(() => [])) {
        if (entry.isDirectory() && STAMP_PATTERN.test(entry.name)) {
          await walk(NodePath.join(storeDir, key, entry.name));
        }
      }
    }
    return total;
  };

  const covers = (path: string) => isInside(workspaceRoot, NodePath.resolve(path));

  return { create, list, fileVersions, restore, prune, covers, storeBytes };
};

const countFiles = async (path: string): Promise<number> => {
  const stat = await statOrNull(path);
  if (stat === null) return 0;
  if (!stat.isDirectory()) return 1;
  let count = 0;
  for (const name of await NodeFSP.readdir(path))
    count += await countFiles(NodePath.join(path, name));
  return count;
};

const toSnapshot = (manifest: Manifest): FwaiSyncSnapshot => ({
  id: manifest.id,
  root: manifest.root,
  createdAt: manifest.createdAt,
  reason: manifest.reason,
  files: manifest.files,
  bytes: manifest.bytes,
  addedBytes: manifest.addedBytes,
});

export type SnapshotStore = ReturnType<typeof makeSnapshotStore>;
