// fwai: which side's version of a conflicting file stays. One chain for every tool; file
// classes (sync/settle/fileClasses.ts) only supply the comparison, the order and the groups.
import type { FwaiSyncSide } from "@t3tools/contracts";

import type { Classified, FileClass } from "../../sync/settle/fileClasses.ts";

export type Rule =
  /** Both sides reached the same content (under the class's comparison). */
  | "identical"
  /** Only one side changed anything that matters since the ancestor. */
  | "sole-writer"
  /** One side's version strictly supersedes the other's (a git fast-forward). */
  | "monotonic"
  /** Inside a `run_on_local` window: the computer ran the command, the cloud reacted to a stale copy. */
  | "handoff"
  /** Follows the winner of the file it moves with (a repository's refs, a database). */
  | "group"
  /** No signal: the cloud's version stays and the other is kept. */
  | "ambient";

export interface PathFacts {
  readonly path: string;
  readonly classified: Classified;
  /**
   * The ancestor's comparable content: null when there was no file, undefined when unknown (an
   * index whose ancestor was never seen here).
   */
  readonly ancestor: string | null | undefined;
  readonly local: string | null;
  readonly cloud: string | null;
  /** The side whose version supersedes the other's, when the class orders versions. */
  readonly newer: FwaiSyncSide | null;
}

export interface Decision {
  readonly path: string;
  readonly winner: FwaiSyncSide;
  readonly rule: Rule;
  /** Nothing is lost: the loser is dropped and no one is told. */
  readonly silent: boolean;
}

const decideOne = (facts: PathFacts, handoff: boolean): Decision => {
  const { path } = facts;
  if (facts.local === facts.cloud)
    return { path, winner: "cloud", rule: "identical", silent: true };
  if (facts.ancestor !== undefined) {
    if (facts.local === facts.ancestor) {
      return { path, winner: "cloud", rule: "sole-writer", silent: true };
    }
    if (facts.cloud === facts.ancestor) {
      return { path, winner: "local", rule: "sole-writer", silent: true };
    }
  }
  if (facts.newer !== null) return { path, winner: facts.newer, rule: "monotonic", silent: true };
  if (handoff) return { path, winner: "local", rule: "handoff", silent: false };
  return { path, winner: "cloud", rule: "ambient", silent: false };
};

/** The member a group follows, in this order: HEAD, refs, the index, merge state; a database first. */
const PRIMARY_ORDER: Record<FileClass, number> = {
  "git-ref": 0,
  "git-index": 1,
  "git-state": 2,
  sqlite: 0,
  authored: 9,
  derived: 9,
};

const primaryRank = (facts: PathFacts, decision: Decision) => {
  const isHead = facts.classified.group === facts.path ? -1 : 0;
  return [isHead + PRIMARY_ORDER[facts.classified.class], decision.rule === "ambient" ? 1 : 0];
};

const before = (left: ReadonlyArray<number>, right: ReadonlyArray<number>) =>
  left[0]! !== right[0]! ? left[0]! < right[0]! : left[1]! < right[1]!;

/**
 * Decides every conflicting path of one settlement. Files that move together (a repository's
 * index, HEAD, refs and merge state; a database and its journals) all follow their primary's
 * winner, so neither side ends up with an index from one history and refs from another.
 */
export const decide = (
  facts: ReadonlyArray<PathFacts>,
  handoff: boolean,
): ReadonlyArray<Decision> => {
  const own = facts.map((entry) => decideOne(entry, handoff));
  const primaries = new Map<string, { rank: ReadonlyArray<number>; decision: Decision }>();
  facts.forEach((entry, index) => {
    const group = entry.classified.group;
    if (group === null) return;
    const decision = own[index]!;
    const rank = primaryRank(entry, decision);
    const current = primaries.get(group);
    if (current === undefined || before(rank, current.rank))
      primaries.set(group, { rank, decision });
  });
  return facts.map((entry, index) => {
    const decision = own[index]!;
    const group = entry.classified.group;
    const primary = group === null ? undefined : primaries.get(group)?.decision;
    if (primary === undefined || primary.path === entry.path) return decision;
    if (primary.winner === decision.winner) return decision;
    return { path: entry.path, winner: primary.winner, rule: "group", silent: false };
  });
};
