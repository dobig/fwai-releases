// oxlint-disable effecttsgo/node-builtin-import -- Reads and replaces files in a synced folder with node:fs, from plain Node code on both sides.
// fwai: one side's half of settling a conflict: read its versions, keep its losing version
// per class, and write the winner's bytes over it in one rename. The environment server runs it
// for `fwai.sync.settle`; the computer's local server runs the same code on its own folder.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import type {
  FwaiSyncConflictCopy,
  FwaiSyncLoserHandling,
  FwaiSyncSettleApplied,
  FwaiSyncSettleFile,
  FwaiSyncSide,
} from "@t3tools/contracts";
import { FWAI_SYNC_SETTLE_MAX_FILE_BYTES } from "@t3tools/contracts";

import {
  readFileState,
  replaceFile,
  resolveInside,
  StaleFileError,
  stillMatches,
} from "./atomicFile.ts";
import type { ConflictCopyStore } from "./conflictCopies.ts";
import { classify, gitDirPath, gitRepoOf } from "./fileClasses.ts";
import {
  gitWriteRefusal,
  isAncestor,
  peelCommit,
  refCommit,
  saveConflictBranch,
  saveIndexBranch,
} from "./gitAdapter.ts";

export interface SideContext {
  readonly side: FwaiSyncSide;
  readonly root: string;
  readonly bindingId: string;
  readonly copies: ConflictCopyStore;
  readonly now: () => Date;
}

/** What is at `absolute` when it is not a regular file. */
const otherKind = (absolute: string): "directory" | "other" | null => {
  try {
    const stat = NodeFS.lstatSync(absolute);
    return stat.isFile() ? null : stat.isDirectory() ? "directory" : "other";
  } catch {
    return null;
  }
};

export const readSide = (root: string, paths: ReadonlyArray<string>): Array<FwaiSyncSettleFile> =>
  paths.map((path) => {
    const absolute = resolveInside(root, path);
    const state = absolute === null ? null : readFileState(absolute);
    if (state === null) {
      const kind = absolute === null ? null : otherKind(absolute);
      return { path, digest: null, content: null, ...(kind === null ? {} : { kind }) };
    }
    return {
      path,
      digest: state.digest,
      content:
        state.bytes.byteLength > FWAI_SYNC_SETTLE_MAX_FILE_BYTES
          ? null
          : state.bytes.toString("base64"),
      executable: state.executable,
    };
  });

/** `name sha` lines of a packed-refs file; peeled (`^`) and comment lines skipped. */
const packedRefs = (bytes: Uint8Array | null) => {
  const refs = new Map<string, string>();
  for (const line of Buffer.from(bytes ?? new Uint8Array())
    .toString("utf8")
    .split("\n")) {
    const [sha, name] = line.trim().split(" ");
    if (sha !== undefined && name !== undefined && !sha.startsWith("#") && !sha.startsWith("^")) {
      refs.set(name, sha);
    }
  }
  return refs;
};

export interface KeptLoser {
  readonly copy?: FwaiSyncConflictCopy;
  readonly savedBranches?: ReadonlyArray<{ branch: string; commit: string }>;
}

/**
 * Keeps this side's losing version of `path` as its class says, before it is overwritten. A ref
 * the winner already contains (a fast-forward) keeps nothing: no history is lost.
 */
export const keepLoser = async (
  context: SideContext,
  input: {
    readonly path: string;
    readonly handling: FwaiSyncLoserHandling;
    readonly loser: Uint8Array | null;
    readonly winner: Uint8Array | null;
    readonly executable?: boolean | undefined;
    readonly device: string;
  },
): Promise<KeptLoser> => {
  if (input.loser === null) return {};
  switch (input.handling) {
    case "drop":
      return {};
    case "copy":
      return {
        copy: {
          side: context.side,
          id: context.copies.save({
            bindingId: context.bindingId,
            files: [{ path: input.path, bytes: input.loser, executable: input.executable }],
          }),
        },
      };
    case "git-index": {
      const repo = gitRepoOf(input.path);
      if (repo === null) return {};
      const saved = await saveIndexBranch({
        gitDir: NodePath.join(context.root, gitDirPath(repo)),
        bytes: input.loser,
        device: input.device,
        now: context.now(),
      });
      return saved === null ? {} : { savedBranches: [saved] };
    }
    case "git-ref": {
      const repo = gitRepoOf(input.path);
      if (repo === null) return {};
      const gitDir = NodePath.join(context.root, gitDirPath(repo));
      const inside = input.path.slice(gitDirPath(repo).length + 1);
      const pairs: Array<{ name: string; lost: string; won: string | null }> = [];
      if (inside === "packed-refs") {
        const won = packedRefs(input.winner);
        for (const [name, sha] of packedRefs(input.loser)) {
          if (won.get(name) !== sha) pairs.push({ name, lost: sha, won: won.get(name) ?? null });
        }
      } else {
        const lost = refCommit(input.loser);
        if (lost !== null) pairs.push({ name: inside, lost, won: refCommit(input.winner) });
      }
      const savedBranches: Array<{ branch: string; commit: string }> = [];
      for (const pair of pairs) {
        const name = pair.name.replace(/^refs\/heads\//, "");
        if (name.startsWith("fwai-conflict/")) continue;
        // An annotated tag names a tag object: only its commit can be a branch.
        const lost = await peelCommit(gitDir, pair.lost);
        if (lost === null) continue;
        const won = pair.won === null ? null : await peelCommit(gitDir, pair.won);
        if (won !== null && (await isAncestor(gitDir, lost, won)) === true) continue;
        if (savedBranches.some((saved) => saved.commit === lost)) continue;
        savedBranches.push({
          branch: saveConflictBranch({
            gitDir,
            name,
            commit: lost,
            device: input.device,
            now: context.now(),
          }),
          commit: lost,
        });
      }
      return savedBranches.length === 0 ? {} : { savedBranches };
    }
  }
};

export interface SideWrite {
  readonly path: string;
  readonly expectedDigest: string | null;
  readonly content: Uint8Array | null;
  readonly executable?: boolean | undefined;
  readonly loser: FwaiSyncLoserHandling;
  readonly device: string;
  readonly copyGroup?: string | undefined;
  readonly removeTree?: boolean | undefined;
}

/**
 * Removes a git state folder (an interrupted rebase or cherry-pick) the winner does not have.
 * Only those folders: nothing else is ever removed as a tree.
 */
const removeStateTree = (context: SideContext, path: string): FwaiSyncSettleApplied => {
  const absolute = resolveInside(context.root, path);
  if (absolute === null || classify(path).class !== "git-state") {
    return { path, applied: false, refused: "not a git state folder" };
  }
  if (otherKind(absolute) !== "directory") return { path, applied: true };
  NodeFS.rmSync(absolute, { recursive: true, force: true });
  return { path, applied: true };
};

/** A group's copy lists the database (the group's key) first, its journals after. */
export const copyOrder = <
  W extends { readonly path: string; readonly copyGroup?: string | undefined },
>(
  writes: ReadonlyArray<W>,
) => writes.toSorted((a, b) => Number(b.path === b.copyGroup) - Number(a.path === a.copyGroup));

const STALE = "changed since the conflict was reported";

/**
 * Applies a settlement's writes on this side in order. Writes sharing a `copyGroup` (a database
 * and its journals) change together or not at all: every member is checked before any is
 * written, their losers are kept as one copy, and a member refused part way stops the rest.
 */
export const applyWrites = async (
  context: SideContext,
  writes: ReadonlyArray<SideWrite>,
): Promise<Array<FwaiSyncSettleApplied>> => {
  const groups = new Map<string, Array<SideWrite>>();
  for (const write of writes) {
    if (write.copyGroup === undefined) continue;
    groups.set(write.copyGroup, [...(groups.get(write.copyGroup) ?? []), write]);
  }
  const refusedGroups = new Set<string>();
  const groupCopies = new Map<string, FwaiSyncConflictCopy>();
  for (const [group, members] of groups) {
    const current = members.every((member) => {
      const absolute = resolveInside(context.root, member.path);
      return absolute !== null && stillMatches(absolute, member.expectedDigest);
    });
    if (!current) {
      refusedGroups.add(group);
      continue;
    }
    if (!members.some((member) => member.loser === "copy")) continue;
    const files = copyOrder(members).map((member) => {
      const absolute = resolveInside(context.root, member.path);
      const state = absolute === null ? null : readFileState(absolute);
      return { path: member.path, bytes: state?.bytes ?? null, executable: state?.executable };
    });
    if (files.every((file) => file.bytes === null)) continue;
    groupCopies.set(group, {
      side: context.side,
      id: context.copies.save({ bindingId: context.bindingId, files }),
    });
  }
  const results: Array<FwaiSyncSettleApplied> = [];
  for (const write of writes) {
    const group = write.copyGroup;
    if (group !== undefined && refusedGroups.has(group)) {
      results.push({ path: write.path, applied: false, refused: STALE });
      continue;
    }
    if (write.removeTree === true) {
      results.push(removeStateTree(context, write.path));
      continue;
    }
    const applied = await applySide(
      context,
      group === undefined ? write : { ...write, loser: "drop" },
    );
    if (group !== undefined && !applied.applied) refusedGroups.add(group);
    const copy = group === undefined ? undefined : groupCopies.get(group);
    results.push(copy === undefined ? applied : { ...applied, copy });
  }
  return results;
};

/**
 * Puts the winner's bytes in place of this side's file, refusing when the file changed since
 * the conflict was reported or (inside `.git`) when git here lacks objects the winner needs.
 */
const applySide = async (
  context: SideContext,
  write: SideWrite,
): Promise<FwaiSyncSettleApplied> => {
  const absolute = resolveInside(context.root, write.path);
  if (absolute === null) return { path: write.path, applied: false, refused: "outside the folder" };
  const current = readFileState(absolute);
  if ((current?.digest ?? null) !== write.expectedDigest) {
    return { path: write.path, applied: false, refused: STALE };
  }
  const repo = gitRepoOf(write.path);
  if (repo !== null && write.content !== null) {
    const refusal = await gitWriteRefusal(
      NodePath.join(context.root, gitDirPath(repo)),
      write.path.slice(gitDirPath(repo).length + 1),
      write.content,
    );
    if (refusal !== null) return { path: write.path, applied: false, refused: refusal };
  }
  const kept = await keepLoser(context, {
    path: write.path,
    handling: write.loser,
    loser: current?.bytes ?? null,
    winner: write.content,
    executable: current?.executable,
    device: write.device,
  });
  try {
    replaceFile({
      absolutePath: absolute,
      expectedDigest: write.expectedDigest,
      bytes: write.content,
      executable: write.executable,
    });
  } catch (error) {
    return {
      path: write.path,
      applied: false,
      refused:
        error instanceof StaleFileError
          ? STALE
          : error instanceof Error
            ? error.message
            : String(error),
      ...kept,
    };
  }
  return { path: write.path, applied: true, ...kept };
};
