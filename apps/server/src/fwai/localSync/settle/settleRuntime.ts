// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date -- Wires conflict settling into the plain Node sync runtime with node:fs.
// fwai: what the sync runtime hands each binding for settling conflicts in place: the
// cloud's half over the link, the copy store, the ancestor cache and the housekeeping.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import type {
  FwaiSyncBinding,
  FwaiSyncConflictCopy,
  FwaiSyncSettleInput,
  FwaiSyncSettleResult,
} from "@t3tools/contracts";

import {
  readFileState,
  replaceFile,
  resolveInside,
  sha1Hex,
} from "../../sync/settle/atomicFile.ts";
import { makeConflictCopyStore } from "../../sync/settle/conflictCopies.ts";
import { canonicalIndexHash, pruneConflictBranches } from "../../sync/settle/gitAdapter.ts";
import type { ResolveInput } from "../conflictResolver.ts";
import { type AncestorCache, makeAncestorCache } from "./ancestorCache.ts";
import { type MutagenConflict, type SettleOutcome, settleConflicts } from "./conflictSettler.ts";

/** One `fwai.sync.settle` call on the binding's environment; throws when it cannot be made. */
export type SettleOnCloud = (
  environmentId: string,
  input: FwaiSyncSettleInput,
) => Promise<FwaiSyncSettleResult>;

const REF_PRUNE_EVERY_MS = 60 * 60_000;
const MAX_DEPTH = 2;

/** The `.git` directories of a folder's repositories, up to two levels down. */
const findGitDirs = (root: string): Array<string> => {
  const found: Array<string> = [];
  const look = (dir: string, depth: number) => {
    let entries: Array<NodeFS.Dirent>;
    try {
      entries = NodeFS.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const path = NodePath.join(dir, entry.name);
      if (entry.name === ".git") found.push(path);
      else if (depth > 0 && entry.name !== "node_modules" && !entry.name.startsWith(".")) {
        look(path, depth - 1);
      }
    }
  };
  look(root, MAX_DEPTH);
  return found;
};

const unexpected = (result: FwaiSyncSettleResult): never => {
  throw new Error(`the environment answered ${result.op} to another request`);
};

export const makeSettleRuntime = (input: {
  readonly syncDir: string;
  readonly device: string;
  readonly settleOnCloud: SettleOnCloud | null;
  readonly log: (message: string, fields?: Record<string, unknown>) => void;
}) => {
  const copies = makeConflictCopyStore(NodePath.join(input.syncDir, "conflict-copies"));
  const caches = new Map<string, AncestorCache>();
  const cacheFor = (bindingId: string) => {
    let cache = caches.get(bindingId);
    if (cache === undefined) {
      cache = makeAncestorCache(
        NodePath.join(
          input.syncDir,
          "safety",
          `ancestors-${bindingId.replace(/[^a-z0-9]/g, "")}.json`,
        ),
      );
      caches.set(bindingId, cache);
    }
    return cache;
  };
  const prunedRefsAt = new Map<string, number>();
  const recording = new Set<string>();
  copies.prune();

  return {
    copies,
    /** Settles one binding's conflicts by the precedence chain. */
    settle: (
      binding: FwaiSyncBinding,
      conflicts: ReadonlyArray<MutagenConflict>,
      handoff: boolean,
    ): Promise<SettleOutcome> => {
      const call = input.settleOnCloud;
      const outcome = settleConflicts(
        {
          root: binding.localPath,
          bindingId: binding.id,
          device: input.device,
          copies,
          cache: cacheFor(binding.id),
          now: () => new Date(),
          cloud:
            call === null
              ? null
              : {
                  read: async (paths) => {
                    const result = await call(binding.environmentId, {
                      op: "read",
                      bindingId: binding.id,
                      paths: [...paths],
                    });
                    return result.op === "read" ? result.files : unexpected(result);
                  },
                  apply: async (writes) => {
                    const result = await call(binding.environmentId, {
                      op: "apply",
                      bindingId: binding.id,
                      writes: [...writes],
                    });
                    return result.op === "apply" ? result.results : unexpected(result);
                  },
                },
        },
        conflicts,
        handoff,
      );
      return outcome.finally(() => copies.prune());
    },
    /** Keeps a losing file outside the folder when a conflict settles the old way. */
    keep:
      (binding: FwaiSyncBinding): NonNullable<ResolveInput["keep"]> =>
      (relative, bytes, executable) => ({
        side: "local",
        id: copies.save({ bindingId: binding.id, files: [{ path: relative, bytes, executable }] }),
      }),
    /**
     * After a clean cycle: remembers each repository's index as both sides now have it, so a
     * later conflict can tell a stat-only rewrite from a real change against this ancestor.
     */
    agreed: (binding: FwaiSyncBinding) => {
      if (recording.has(binding.id)) return;
      recording.add(binding.id);
      const cache = cacheFor(binding.id);
      void (async () => {
        for (const gitDir of findGitDirs(binding.localPath)) {
          const state = readFileState(NodePath.join(gitDir, "index"));
          if (state === null) continue;
          const relative = NodePath.relative(binding.localPath, NodePath.join(gitDir, "index"))
            .split(NodePath.sep)
            .join("/");
          if (cache.get(relative, state.digest) !== undefined) continue;
          const canonical = await canonicalIndexHash(gitDir, state.bytes);
          if (canonical !== null) cache.set(relative, sha1Hex(state.bytes), canonical);
        }
      })()
        .catch((error: unknown) =>
          input.log("remembering synced git indexes failed", { error: String(error) }),
        )
        .finally(() => recording.delete(binding.id));
    },
    /** After a clean flush: old copies go, and at most hourly old `fwai-conflict/*` branches. */
    afterFlush: (binding: FwaiSyncBinding) => {
      copies.prune();
      const last = prunedRefsAt.get(binding.id) ?? 0;
      if (Date.now() - last < REF_PRUNE_EVERY_MS) return;
      prunedRefsAt.set(binding.id, Date.now());
      void (async () => {
        for (const gitDir of findGitDirs(binding.localPath)) {
          const pruned = await pruneConflictBranches(gitDir, new Date());
          if (pruned.length > 0) input.log("pruned old fwai-conflict branches", { pruned });
        }
      })().catch((error: unknown) =>
        input.log("pruning fwai-conflict branches failed", { error: String(error) }),
      );
    },
    /** Reads a kept copy (here or in the cloud) and swaps it into the folder. */
    /**
     * Reads a kept copy (here or in the cloud) and swaps it into the folder. A database comes
     * back with its journals: journals first, the database last, and a journal it did not have
     * is removed, so it never opens against another database's WAL.
     */
    restoreCopy: async (binding: FwaiSyncBinding, copy: FwaiSyncConflictCopy) => {
      let files: ReadonlyArray<{ path: string; bytes: Buffer | null; executable: boolean }>;
      if (copy.side === "local") {
        const kept = copies.read(binding.id, copy.id);
        if (kept === null) throw new Error("That copy is gone (copies are kept for 7 days).");
        files = kept.files;
      } else {
        if (input.settleOnCloud === null) throw new Error("The cloud environment is not linked.");
        const result = await input.settleOnCloud(binding.environmentId, {
          op: "readCopy",
          bindingId: binding.id,
          copyId: copy.id,
        });
        if (result.op !== "readCopy") return unexpected(result);
        files = (
          result.files ?? [
            { path: result.path, content: result.content, executable: result.executable },
          ]
        ).map((file) => ({
          path: file.path,
          bytes: file.content === null ? null : Buffer.from(file.content, "base64"),
          executable: file.executable === true,
        }));
      }
      const targets = files.map((file) => {
        const target = resolveInside(binding.localPath, file.path);
        if (target === null) throw new Error("The copy's path is outside the folder.");
        return { ...file, target };
      });
      for (const file of targets.toReversed()) {
        replaceFile({
          absolutePath: file.target,
          expectedDigest: readFileState(file.target)?.digest ?? null,
          bytes: file.bytes,
          executable: file.executable,
        });
      }
    },
  };
};
