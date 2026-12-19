// oxlint-disable effecttsgo/node-builtin-import -- Renames and removes the local side of conflicts with node:fs.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import type { FwaiSyncConflict, FwaiSyncConflictCopy } from "@t3tools/contracts";

// Moving the local side of a conflict away turns it into "deleted here, modified there", which
// two-way-safe settles by keeping the cloud's modification. Inside `.git` only refs, the index and
// logs clash (objects are named by content), so losing branch tips are kept as branches first.

export type ResolvedConflict =
  | {
      readonly type: "conflict-resolved";
      readonly root: string;
      readonly path: string;
      readonly savedAs: string | null;
      readonly device: string;
      readonly copy?: FwaiSyncConflictCopy;
    }
  | {
      readonly type: "git-diverged";
      readonly roots: ReadonlyArray<string>;
      readonly repo: string;
      readonly savedBranches: ReadonlyArray<{ branch: string; commit: string }>;
      readonly paths: ReadonlyArray<string>;
    };

export interface ResolveInput {
  readonly localPath: string;
  readonly conflicts: ReadonlyArray<FwaiSyncConflict>;
  readonly device: string;
  readonly now: Date;
  /** Keeps a losing file outside the folder; without it the copy goes beside the file. */
  readonly keep?: (relative: string, bytes: Buffer, executable: boolean) => FwaiSyncConflictCopy;
}

const pad = (value: number) => String(value).padStart(2, "0");

/** Local time, `20261213-101500`: what the user sees in a file name. */
export const conflictStamp = (date: Date) =>
  `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;

/** A computer name safe in file and branch names; letters of any script stay. */
export const deviceLabel = (name: string) =>
  Array.from(
    name
      .normalize("NFC")
      .replace(/\.local$/i, "")
      .replace(/[^\p{L}\p{N}_-]+/gu, "-")
      .replace(/^-+|-+$/g, ""),
  )
    .slice(0, 40)
    .join("")
    .replace(/-+$/, "") || "device";

/** `dir/name.ext` → `dir/name.conflict-<device>-<stamp>.ext`; a dotfile keeps its whole name. */
export const conflictCopyPath = (relative: string, device: string, stamp: string) => {
  const directory = NodePath.posix.dirname(relative);
  const base = NodePath.posix.basename(relative);
  const extension = NodePath.posix.extname(base);
  const stem = extension.length > 0 ? base.slice(0, -extension.length) : base;
  const name = `${stem}.conflict-${device}-${stamp}${extension}`;
  return directory === "." ? name : `${directory}/${name}`;
};

const exists = (path: string) => {
  try {
    NodeFS.lstatSync(path);
    return true;
  } catch {
    return false;
  }
};

const freeName = (localPath: string, relative: string, device: string, stamp: string) => {
  let candidate = conflictCopyPath(relative, device, stamp);
  for (let attempt = 2; exists(NodePath.join(localPath, candidate)); attempt++) {
    candidate = conflictCopyPath(relative, device, `${stamp}-${attempt}`);
  }
  return candidate;
};

/** The repository a path inside `.git` belongs to (`""` for the folder's own), or null. */
export const gitRepoOf = (relative: string) => {
  const segments = relative.split("/");
  const index = segments.indexOf(".git");
  return index < 0 ? null : segments.slice(0, index).join("/");
};

const SHA = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;

const readSha = (path: string) => {
  try {
    const value = NodeFS.readFileSync(path, "utf8").trim();
    return SHA.test(value) ? value : null;
  } catch {
    return null;
  }
};

const branchSafe = (value: string) =>
  value
    .replace(/[^A-Za-z0-9/_-]+/g, "-")
    .replace(/\/+/g, "/")
    .replace(/^[-/]+|[-/]+$/g, "") || "branch";

const resolveGit = (
  input: ResolveInput,
  repo: string,
  conflicts: ReadonlyArray<FwaiSyncConflict>,
  stamp: string,
): ResolvedConflict => {
  const gitDir = NodePath.join(input.localPath, repo, ".git");
  const prefix = repo === "" ? ".git/" : `${repo}/.git/`;
  const paths = new Set<string>();
  for (const conflict of conflicts) {
    paths.add(conflict.root);
    for (const change of conflict.localChanges) paths.add(change.path);
  }
  const savedBranches: Array<{ branch: string; commit: string }> = [];
  const save = (name: string, commit: string) => {
    if (savedBranches.some((saved) => saved.commit === commit)) return;
    let branch = `fwai-conflict/${branchSafe(name)}-${input.device}-${stamp}`;
    for (let attempt = 2; exists(NodePath.join(gitDir, "refs", "heads", branch)); attempt++) {
      branch = `fwai-conflict/${branchSafe(name)}-${input.device}-${stamp}-${attempt}`;
    }
    const refPath = NodePath.join(gitDir, "refs", "heads", ...branch.split("/"));
    NodeFS.mkdirSync(NodePath.dirname(refPath), { recursive: true });
    NodeFS.writeFileSync(refPath, `${commit}\n`);
    savedBranches.push({ branch, commit });
  };
  for (const path of paths) {
    if (!path.startsWith(prefix)) continue;
    const inside = path.slice(prefix.length);
    if (inside === "HEAD") {
      const commit = readSha(NodePath.join(gitDir, "HEAD"));
      if (commit !== null) save("HEAD", commit);
      continue;
    }
    const absolute = NodePath.join(gitDir, ...inside.split("/"));
    const refs = inside === "refs/heads" || inside.startsWith("refs/heads/") ? [inside] : [];
    for (const ref of refs) {
      const walk = (relative: string, file: string) => {
        let stat: NodeFS.Stats;
        try {
          stat = NodeFS.lstatSync(file);
        } catch {
          return;
        }
        if (stat.isDirectory()) {
          for (const name of NodeFS.readdirSync(file)) {
            walk(`${relative}/${name}`, NodePath.join(file, name));
          }
          return;
        }
        const commit = readSha(file);
        const branch = relative.slice("refs/heads/".length);
        if (commit !== null && !branch.startsWith("fwai-conflict/")) save(branch, commit);
      };
      walk(ref, absolute);
    }
  }
  // Remove the clashing files only after the branches that keep their commits exist.
  for (const conflict of conflicts) {
    NodeFS.rmSync(NodePath.join(input.localPath, conflict.root), { recursive: true, force: true });
  }
  return {
    type: "git-diverged",
    roots: conflicts.map((conflict) => conflict.root),
    repo,
    savedBranches,
    paths: [...paths].toSorted(),
  };
};

/** Settles every conflict in `input`; returns what was done, one entry per file or repository. */
export const resolveConflicts = (input: ResolveInput): Array<ResolvedConflict> => {
  const stamp = conflictStamp(input.now);
  const results: Array<ResolvedConflict> = [];
  const gitConflicts = new Map<string, Array<FwaiSyncConflict>>();
  for (const conflict of input.conflicts) {
    const repo = gitRepoOf(conflict.root);
    if (repo !== null) {
      gitConflicts.set(repo, [...(gitConflicts.get(repo) ?? []), conflict]);
      continue;
    }
    const absolute = NodePath.join(input.localPath, conflict.root);
    if (!exists(absolute)) {
      // Nothing local to keep; the cloud's version will come down on its own.
      results.push({
        type: "conflict-resolved",
        root: conflict.root,
        path: conflict.root,
        savedAs: null,
        device: input.device,
      });
      continue;
    }
    const stat = NodeFS.lstatSync(absolute);
    if (input.keep !== undefined && stat.isFile()) {
      const copy = input.keep(
        conflict.root,
        NodeFS.readFileSync(absolute),
        (stat.mode & 0o111) !== 0,
      );
      NodeFS.rmSync(absolute, { force: true });
      results.push({
        type: "conflict-resolved",
        root: conflict.root,
        path: conflict.root,
        savedAs: null,
        device: input.device,
        copy,
      });
      continue;
    }
    const savedAs = freeName(input.localPath, conflict.root, input.device, stamp);
    NodeFS.renameSync(absolute, NodePath.join(input.localPath, savedAs));
    results.push({
      type: "conflict-resolved",
      root: conflict.root,
      path: conflict.root,
      savedAs,
      device: input.device,
    });
  }
  for (const [repo, conflicts] of gitConflicts) {
    results.push(resolveGit(input, repo, conflicts, stamp));
  }
  return results;
};
