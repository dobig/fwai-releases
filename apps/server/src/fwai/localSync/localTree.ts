// oxlint-disable effecttsgo/node-builtin-import -- Walks and stats the synced folder with node:fs.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

/**
 * The files of a synced folder as this app last saw them, kept so a batch of local changes
 * can be judged before it reaches the cloud. Paths are relative with `/` separators. Ignored
 * paths and everything under `.git` are left out: git rewrites its own files in bulk (gc, repack)
 * and is handled by conflict resolution instead.
 */

const GIT_DIR = ".git";

/** Mutagen-style ignores: a bare pattern matches a name at any depth, one with `/` the path. */
export const makeIgnoreMatcher = (patterns: ReadonlyArray<string>) => {
  const names = new Set<string>();
  const nameGlobs: Array<string> = [];
  const pathGlobs: Array<string> = [];
  for (const raw of patterns) {
    if (raw.startsWith("!")) continue;
    const pattern = raw.replace(/^\/+/, "").replace(/\/+$/, "");
    if (pattern.length === 0) continue;
    if (pattern.includes("/") || raw.startsWith("/")) pathGlobs.push(pattern);
    else if (/[*?[\]{}]/.test(pattern)) nameGlobs.push(pattern);
    else names.add(pattern);
  }
  const glob = (value: string, pattern: string) => {
    try {
      return NodePath.posix.matchesGlob(value, pattern);
    } catch {
      return value === pattern;
    }
  };
  return (relative: string): boolean => {
    const segments = relative.split("/");
    if (segments.includes(GIT_DIR)) return true;
    for (const segment of segments) {
      if (names.has(segment)) return true;
      if (nameGlobs.some((pattern) => glob(segment, pattern))) return true;
    }
    for (let end = 1; end <= segments.length; end++) {
      const prefix = segments.slice(0, end).join("/");
      if (pathGlobs.some((pattern) => glob(prefix, pattern))) return true;
    }
    return false;
  };
};

/** Every file and symlink under `root`, minus ignored paths. */
const walkFiles = (root: string, ignored: (relative: string) => boolean): Set<string> => {
  const files = new Set<string>();
  const visit = (relative: string) => {
    let entries: Array<NodeFS.Dirent>;
    try {
      entries = NodeFS.readdirSync(NodePath.join(root, relative), { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const child = relative === "" ? entry.name : `${relative}/${entry.name}`;
      if (ignored(child)) continue;
      if (entry.isDirectory()) visit(child);
      else if (entry.isFile() || entry.isSymbolicLink()) files.add(child);
    }
  };
  visit("");
  return files;
};

export interface TreeChange {
  readonly added: ReadonlyArray<string>;
  readonly deleted: ReadonlyArray<string>;
  /** Files the tree held before this change. */
  readonly totalBefore: number;
}

export class LocalTree {
  private files = new Set<string>();
  private readonly root: string;
  private readonly ignored: (relative: string) => boolean;

  constructor(root: string, ignored: (relative: string) => boolean) {
    this.root = root;
    this.ignored = ignored;
  }

  get size() {
    return this.files.size;
  }

  snapshot(): ReadonlyArray<string> {
    return [...this.files];
  }

  /** Replaces the whole picture with what is on disk now. */
  rescan(): TreeChange {
    const next = walkFiles(this.root, this.ignored);
    return this.replace(next);
  }

  /** Replaces the picture with `next`, reporting what differs. */
  replace(next: Set<string>): TreeChange {
    const totalBefore = this.files.size;
    const deleted = [...this.files].filter((path) => !next.has(path));
    const added = [...next].filter((path) => !this.files.has(path));
    this.files = next;
    return { added, deleted, totalBefore };
  }

  /** Re-reads the given paths (files or folders, relative) after the watcher reported them. */
  update(paths: Iterable<string>): TreeChange {
    const totalBefore = this.files.size;
    const added: Array<string> = [];
    const deleted: Array<string> = [];
    for (const path of new Set(paths)) {
      if (path === "" || this.ignored(path)) continue;
      let stat: NodeFS.Stats | null = null;
      try {
        stat = NodeFS.lstatSync(NodePath.join(this.root, path));
      } catch {
        stat = null;
      }
      if (stat === null) {
        const prefix = `${path}/`;
        for (const file of this.files) {
          if (file === path || file.startsWith(prefix)) {
            this.files.delete(file);
            deleted.push(file);
          }
        }
        continue;
      }
      if (stat.isDirectory()) {
        const prefix = `${path}/`;
        const present = walkFiles(NodePath.join(this.root, path), (relative) =>
          this.ignored(`${path}/${relative}`),
        );
        for (const file of this.files) {
          if (file.startsWith(prefix) && !present.has(file.slice(prefix.length))) {
            this.files.delete(file);
            deleted.push(file);
          }
        }
        for (const relative of present) {
          const file = `${prefix}${relative}`;
          if (!this.files.has(file)) {
            this.files.add(file);
            added.push(file);
          }
        }
        if (this.files.delete(path)) deleted.push(path);
        continue;
      }
      if (!this.files.has(path)) {
        this.files.add(path);
        added.push(path);
      }
    }
    return { added, deleted, totalBefore };
  }
}
