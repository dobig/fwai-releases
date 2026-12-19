// oxlint-disable effecttsgo/node-builtin-import -- Reads and replaces files in the synced folder with node:fs, inside the sync manager's plain Node state machine.
// fwai: settles the conflicts Mutagen reports. For each file the precedence chain picks
// a winner; its bytes replace the loser's in one rename on the losing side (the computer here,
// or the cloud through `fwai.sync.settle`), so the folder never shows the file missing. The
// loser is kept outside the folder, as a branch, or dropped, as its class says.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import type {
  FwaiSyncConflictCopy,
  FwaiSyncSettleApplied,
  FwaiSyncSettleFile,
  FwaiSyncSettleWrite,
  FwaiSyncSide,
} from "@t3tools/contracts";
import { FWAI_SYNC_SETTLE_MAX_FILE_BYTES } from "@t3tools/contracts";

import {
  readFileState,
  replaceFile,
  resolveInside,
  sha1Hex,
  stillMatches,
} from "../../sync/settle/atomicFile.ts";
import type { ConflictCopyStore } from "../../sync/settle/conflictCopies.ts";
import {
  type Classified,
  classify,
  gitDirPath,
  gitStateEntries,
  loserHandling,
  sqliteMembers,
} from "../../sync/settle/fileClasses.ts";
import {
  canonicalIndexHash,
  isAncestor,
  peelCommit,
  refCommit,
} from "../../sync/settle/gitAdapter.ts";
import { copyOrder, keepLoser } from "../../sync/settle/sideSettle.ts";
import type { SafetyEventInput } from "../bindingSafety.ts";
import type { MutagenSession } from "../sessionStatus.ts";
import type { AncestorCache } from "./ancestorCache.ts";
import { decide, type Decision, type PathFacts } from "./precedence.ts";

export type MutagenConflict = NonNullable<MutagenSession["conflicts"]>[number];
type MutagenEntry = NonNullable<NonNullable<MutagenConflict["alphaChanges"]>[number]["new"]>;

/** The environment has no `fwai.sync.settle` (a server from before it): settle the old way. */
// oxlint-disable-next-line effecttsgo/extends-native-error -- thrown through plain promises, never an Effect failure.
export class CloudSettleUnsupported extends Error {}

/** The cloud's half, over the local server's link to the environment. Throws when unreachable. */
export interface CloudSide {
  readonly read: (paths: ReadonlyArray<string>) => Promise<ReadonlyArray<FwaiSyncSettleFile>>;
  readonly apply: (
    writes: ReadonlyArray<FwaiSyncSettleWrite>,
  ) => Promise<ReadonlyArray<FwaiSyncSettleApplied>>;
}

export interface SettleContext {
  readonly root: string;
  readonly bindingId: string;
  readonly device: string;
  readonly copies: ConflictCopyStore;
  readonly cache: AncestorCache;
  readonly now: () => Date;
  /** Null when the environment cannot settle (not linked, or an older environment server). */
  readonly cloud: CloudSide | null;
}

export interface RootOutcome {
  readonly root: string;
  /** Settled without loss and without telling anyone; does not count against retries. */
  readonly silent: boolean;
}

export interface SettleOutcome {
  /** Roots settled here; the rest are left for the old way or the next cycle. */
  readonly settled: ReadonlyArray<RootOutcome>;
  /** Roots this cannot settle: a folder on either side, a file too large, no cloud side. */
  readonly unsupported: ReadonlyArray<MutagenConflict>;
  readonly events: ReadonlyArray<SafetyEventInput>;
  /** Files removed here on the cloud's word, so the deletion guard does not count them. */
  readonly removedLocally: ReadonlyArray<string>;
}

interface Candidate {
  readonly conflict: MutagenConflict;
  readonly path: string;
  readonly classified: Classified;
  readonly ancestor: MutagenEntry | null;
  readonly localExpected: string | null;
  readonly cloudExpected: string | null;
}

const digestOf = (entry: MutagenEntry | null | undefined) =>
  entry === null || entry === undefined ? null : (entry.digest ?? null);

const isFileOrNone = (entry: MutagenEntry | null | undefined) =>
  entry === null || entry === undefined || (entry.kind === "file" && entry.digest !== undefined);

/** A conflict this can settle: one file (or no file) on each side, at the conflict's root. */
const candidateOf = (conflict: MutagenConflict): Candidate | null => {
  const local = conflict.alphaChanges ?? [];
  const cloud = conflict.betaChanges ?? [];
  if (local.length !== 1 || cloud.length !== 1) return null;
  const [mine, theirs] = [local[0]!, cloud[0]!];
  if (mine.path !== conflict.root || theirs.path !== conflict.root) return null;
  if (!isFileOrNone(mine.new) || !isFileOrNone(theirs.new)) return null;
  return {
    conflict,
    path: conflict.root,
    classified: classify(conflict.root),
    ancestor: mine.old ?? theirs.old ?? null,
    localExpected: digestOf(mine.new),
    cloudExpected: digestOf(theirs.new),
  };
};

const gitDirFor = (root: string, classified: Classified) =>
  classified.repo === null ? null : NodePath.join(root, gitDirPath(classified.repo));

const canonicalOf = async (
  root: string,
  classified: Classified,
  bytes: Uint8Array | null,
): Promise<{ raw: string | null; canonical: string | null }> => {
  if (bytes === null) return { raw: null, canonical: null };
  const raw = sha1Hex(bytes);
  const gitDir = gitDirFor(root, classified);
  if (classified.class === "git-index" && gitDir !== null) {
    return { raw, canonical: (await canonicalIndexHash(gitDir, bytes)) ?? `raw:${raw}` };
  }
  return { raw, canonical: `raw:${raw}` };
};

const ancestorCanonical = (
  context: SettleContext,
  candidate: Candidate,
): string | null | undefined => {
  const entry = candidate.ancestor;
  if (entry === null) return null;
  if (entry.kind !== "file" || entry.digest === undefined) return `kind:${entry.kind ?? "?"}`;
  if (candidate.classified.class !== "git-index") return `raw:${entry.digest}`;
  const cached = context.cache.get(candidate.path, entry.digest);
  return cached?.startsWith("index:") === true ? cached : undefined;
};

const newerOf = async (
  root: string,
  classified: Classified,
  path: string,
  local: Uint8Array | null,
  cloud: Uint8Array | null,
): Promise<FwaiSyncSide | null> => {
  const gitDir = gitDirFor(root, classified);
  // Branches move forward; a tag that moved on both sides has no order.
  if (
    classified.class !== "git-ref" ||
    gitDir === null ||
    path.endsWith("/packed-refs") ||
    path.includes("/refs/tags/")
  ) {
    return null;
  }
  const [rawMine, rawTheirs] = [refCommit(local), refCommit(cloud)];
  if (rawMine === null || rawTheirs === null || rawMine === rawTheirs) return null;
  const [mine, theirs] = [await peelCommit(gitDir, rawMine), await peelCommit(gitDir, rawTheirs)];
  if (mine === null || theirs === null) return null;
  if ((await isAncestor(gitDir, mine, theirs)) === true) return "cloud";
  if ((await isAncestor(gitDir, theirs, mine)) === true) return "local";
  return null;
};

type Ready = {
  readonly candidate: Candidate;
  readonly local: ReturnType<typeof readFileState>;
  readonly cloud: { readonly bytes: Buffer | null; readonly executable: boolean };
};

/** One file to change on the losing side. */
interface Write {
  readonly path: string;
  /** The loser's digest now: the write is refused if it changed. */
  readonly expected: string | null;
  readonly bytes: Buffer | null;
  readonly executable: boolean;
  readonly loser: ReturnType<typeof loserHandling>;
  readonly removeTree?: boolean;
  readonly copyGroup?: string;
}

/** A settled unit: one conflicting file, a database with its journals, or a git state cleanup. */
interface Unit {
  readonly roots: ReadonlyArray<string>;
  readonly winner: FwaiSyncSide;
  readonly decision: Decision;
  readonly classified: Classified;
  /** The event's path: the file, or the database. */
  readonly path: string;
  readonly writes: ReadonlyArray<Write>;
}

/**
 * Settles what it can of `conflicts`. `handoff`: inside a `run_on_local` window, where the
 * computer's version wins whatever the class.
 */
export const settleConflicts = async (
  context: SettleContext,
  conflicts: ReadonlyArray<MutagenConflict>,
  handoff: boolean,
): Promise<SettleOutcome> => {
  const unsupported: Array<MutagenConflict> = [];
  const candidates: Array<Candidate> = [];
  const outcome = {
    settled: [] as Array<RootOutcome>,
    unsupported,
    events: [] as Array<SafetyEventInput>,
    removedLocally: [] as Array<string>,
  };
  for (const conflict of conflicts) {
    // Escaping the folder (a symlinked folder on the way): never touched, not even the old way.
    if (resolveInside(context.root, conflict.root) === null) continue;
    const candidate = context.cloud === null ? null : candidateOf(conflict);
    if (candidate === null) unsupported.push(conflict);
    else candidates.push(candidate);
  }
  if (candidates.length === 0 || context.cloud === null) return outcome;

  // Files that move with a conflicting one: a database's journals, a repository's merge state.
  const databases = new Set<string>();
  const repos = new Set<string>();
  for (const { classified } of candidates) {
    if (classified.class === "sqlite" && classified.group !== null) databases.add(classified.group);
    if (
      classified.repo !== null &&
      classified.class !== "derived" &&
      classified.class !== "authored"
    ) {
      repos.add(classified.repo);
    }
  }
  const companions = [
    ...[...databases].flatMap(sqliteMembers),
    ...[...repos].flatMap((repo) => {
      const state = gitStateEntries(repo);
      return [...state.files, ...state.folders];
    }),
  ];
  const wanted = [...new Set([...candidates.map((candidate) => candidate.path), ...companions])];
  let read: ReadonlyArray<FwaiSyncSettleFile>;
  try {
    read = await context.cloud.read(wanted);
  } catch (error) {
    // An environment that cannot settle in place: the old way. Anything else (the link dropped):
    // the conflicts stay for the next cycle; the cloud's version must not win by default.
    if (error instanceof CloudSettleUnsupported)
      unsupported.push(...candidates.map((c) => c.conflict));
    else throw error;
    return outcome;
  }
  const cloudFiles = new Map(read.map((file) => [file.path, file]));
  const localState = (path: string) => {
    const absolute = resolveInside(context.root, path);
    return absolute === null ? null : readFileState(absolute);
  };

  const ready: Array<Ready> = [];
  // A database settles only when every conflicting member of it can: one left out (changed
  // again, too large) would otherwise be overwritten under another member's decision.
  const staleDatabases = new Set<string>();
  const unsupportedDatabases = new Set<string>();
  const databaseOf = ({ classified }: Candidate) =>
    classified.class === "sqlite" ? classified.group : null;
  for (const candidate of candidates) {
    const local = localState(candidate.path);
    const remote = cloudFiles.get(candidate.path);
    const database = databaseOf(candidate);
    // Either side changed again since Mutagen looked: its next cycle reports the conflict anew.
    if (
      (local?.digest ?? null) !== candidate.localExpected ||
      remote === undefined ||
      remote.digest !== candidate.cloudExpected
    ) {
      if (database !== null) staleDatabases.add(database);
      continue;
    }
    if (remote.digest !== null && remote.content === null) {
      unsupported.push(candidate.conflict);
      if (database !== null) unsupportedDatabases.add(database);
      continue;
    }
    ready.push({
      candidate,
      local,
      cloud: {
        bytes: remote.content === null ? null : Buffer.from(remote.content, "base64"),
        executable: remote.executable === true,
      },
    });
  }

  const facts: Array<PathFacts> = [];
  for (const { candidate, local, cloud } of ready) {
    const { classified, path } = candidate;
    const mine = await canonicalOf(context.root, classified, local?.bytes ?? null);
    const theirs = await canonicalOf(context.root, classified, cloud.bytes);
    // What is seen here now may be an ancestor later; only a real index comparison is worth it.
    if (classified.class === "git-index") {
      for (const seen of [mine, theirs]) {
        if (seen.raw !== null && seen.canonical?.startsWith("index:") === true) {
          context.cache.set(path, seen.raw, seen.canonical);
        }
      }
    }
    facts.push({
      path,
      classified,
      ancestor: ancestorCanonical(context, candidate),
      local: mine.canonical,
      cloud: theirs.canonical,
      newer: await newerOf(context.root, classified, path, local?.bytes ?? null, cloud.bytes),
    });
  }
  const decisions = decide(facts, handoff);

  const units: Array<Unit> = [];
  const databaseUnits = new Map<string, { roots: Array<string>; decision: Decision }>();
  const repoWinners = new Map<string, FwaiSyncSide>();
  for (const [index, item] of ready.entries()) {
    const decision = decisions[index]!;
    const { classified, path } = item.candidate;
    if (classified.class === "sqlite" && classified.group !== null) {
      const unit = databaseUnits.get(classified.group);
      if (unit === undefined) databaseUnits.set(classified.group, { roots: [path], decision });
      else {
        unit.roots.push(path);
        // The group follows one winner; it is news if any member's settlement is.
        if (!decision.silent) unit.decision = decision;
      }
      continue;
    }
    if (
      classified.repo !== null &&
      classified.class !== "derived" &&
      classified.class !== "authored"
    ) {
      repoWinners.set(classified.repo, decision.winner);
    }
    units.push({
      roots: [path],
      winner: decision.winner,
      decision,
      classified,
      path,
      writes: [
        {
          path,
          expected:
            decision.winner === "local"
              ? item.candidate.cloudExpected
              : item.candidate.localExpected,
          bytes: decision.winner === "local" ? (item.local?.bytes ?? null) : item.cloud.bytes,
          executable:
            decision.winner === "local" ? (item.local?.executable ?? false) : item.cloud.executable,
          loser: decision.silent ? "drop" : loserHandling(classified),
        },
      ],
    });
  }

  const cloudState = (path: string) => {
    const file = cloudFiles.get(path);
    return {
      digest: file?.digest ?? null,
      bytes:
        file?.content === null || file?.content === undefined
          ? null
          : Buffer.from(file.content, "base64"),
      executable: file?.executable === true,
      kind: file?.kind ?? null,
    };
  };
  // A database settles with its journals: the winner's three files replace the loser's three,
  // and the loser's are kept together, so a WAL never replays onto another database.
  for (const [database, { roots, decision }] of databaseUnits) {
    if (staleDatabases.has(database)) continue;
    const members = sqliteMembers(database);
    const writes: Array<Write> = [];
    let complete = !unsupportedDatabases.has(database);
    let current = true;
    for (const member of members) {
      const absolute = resolveInside(context.root, member);
      const mine = absolute === null ? null : readFileState(absolute);
      const theirs = cloudState(member);
      // Only regular files (or none) that fit through the settle call on both sides.
      if (absolute === null || (mine === null && notAFile(absolute))) complete = false;
      if (mine !== null && mine.bytes.byteLength > FWAI_SYNC_SETTLE_MAX_FILE_BYTES)
        complete = false;
      if (theirs.kind !== null || (theirs.digest !== null && theirs.bytes === null)) {
        complete = false;
      }
      const reported = candidates.find((candidate) => candidate.path === member);
      if (
        reported !== undefined &&
        ((mine?.digest ?? null) !== reported.localExpected ||
          theirs.digest !== reported.cloudExpected)
      ) {
        current = false;
      }
      const winnerBytes = decision.winner === "local" ? (mine?.bytes ?? null) : theirs.bytes;
      writes.push({
        path: member,
        expected: decision.winner === "local" ? theirs.digest : (mine?.digest ?? null),
        bytes: winnerBytes,
        executable: decision.winner === "local" ? (mine?.executable ?? false) : theirs.executable,
        loser: decision.silent ? "drop" : "copy",
        copyGroup: database,
      });
    }
    if (!current) continue;
    if (!complete) {
      for (const root of roots) {
        const conflict = candidates.find((candidate) => candidate.path === root)?.conflict;
        if (conflict !== undefined) unsupported.push(conflict);
      }
      continue;
    }
    units.push({
      roots,
      winner: decision.winner,
      decision,
      classified: classify(database),
      path: database,
      // Journals first, the database last: a refusal part way never leaves the database matching
      // on both sides beside a journal that does not (Mutagen would carry that journal over).
      writes: [...writes.slice(1), writes[0]!],
    });
  }
  // A merge, rebase or cherry-pick only the losing side was in has no place on the winner's HEAD.
  const settling = new Set(ready.map((item) => item.candidate.path));
  for (const [repo, winner] of repoWinners) {
    const state = gitStateEntries(repo);
    const writes: Array<Write> = [];
    for (const path of [...state.files, ...state.folders]) {
      // Itself a conflict: settled above, as its own unit.
      if (settling.has(path)) continue;
      const folder = state.folders.includes(path);
      const local = localState(path);
      const localKind = folder ? localFolder(context.root, path) : local !== null;
      const theirs = cloudState(path);
      const cloudHas = folder ? theirs.kind === "directory" : theirs.digest !== null;
      const loserHas = winner === "local" ? cloudHas : localKind;
      const winnerHas = winner === "local" ? localKind : cloudHas;
      if (!loserHas || winnerHas) continue;
      writes.push({
        path,
        expected: folder ? null : winner === "local" ? theirs.digest : (local?.digest ?? null),
        bytes: null,
        executable: false,
        loser: "drop",
        ...(folder ? { removeTree: true } : {}),
      });
    }
    if (writes.length > 0) {
      units.push({
        roots: [],
        winner,
        decision: { path: gitDirPath(repo), winner, rule: "group", silent: true },
        classified: classify(`${gitDirPath(repo)}/MERGE_HEAD`),
        path: gitDirPath(repo),
        writes,
      });
    }
  }

  const localSide = {
    side: "local" as const,
    root: context.root,
    bindingId: context.bindingId,
    copies: context.copies,
    now: context.now,
  };
  const branchesByRepo = new Map<
    string,
    { paths: Array<string>; saved: Array<{ branch: string; commit: string }>; winner: FwaiSyncSide }
  >();
  const finish = (
    unit: Unit,
    copy: FwaiSyncConflictCopy | undefined,
    savedBranches: ReadonlyArray<{ branch: string; commit: string }> | undefined,
  ) => {
    for (const root of unit.roots) outcome.settled.push({ root, silent: unit.decision.silent });
    const { classified, decision } = unit;
    if (decision.silent) return;
    if (
      (classified.class === "git-ref" || classified.class === "git-index") &&
      classified.repo !== null
    ) {
      const entry = branchesByRepo.get(classified.repo) ?? {
        paths: [],
        saved: [],
        winner: unit.winner,
      };
      entry.paths.push(unit.path);
      entry.saved.push(...(savedBranches ?? []));
      branchesByRepo.set(classified.repo, entry);
      return;
    }
    if (classified.class === "authored" || classified.class === "sqlite") {
      outcome.events.push({
        type: "conflict-resolved",
        path: unit.path,
        savedAs: null,
        device: context.device,
        winner: unit.winner,
        ...(copy === undefined ? {} : { copy }),
        ...(classified.class === "sqlite" ? { database: true } : {}),
      });
    }
  };

  // The computer loses: swap here.
  for (const unit of units.filter((entry) => entry.winner === "cloud")) {
    let copy: FwaiSyncConflictCopy | undefined;
    let savedBranches: ReadonlyArray<{ branch: string; commit: string }> | undefined;
    const grouped = unit.writes.some((write) => write.copyGroup !== undefined);
    // A group changes all together or not at all: every member must still be as read.
    if (
      grouped &&
      !unit.writes.every((write) => {
        const absolute = resolveInside(context.root, write.path);
        return absolute !== null && stillMatches(absolute, write.expected);
      })
    ) {
      continue;
    }
    if (grouped && unit.writes.some((write) => write.loser === "copy")) {
      const files = copyOrder(unit.writes).map((write) => {
        const state = localState(write.path);
        return { path: write.path, bytes: state?.bytes ?? null, executable: state?.executable };
      });
      if (files.some((file) => file.bytes !== null)) {
        copy = {
          side: "local",
          id: context.copies.save({ bindingId: context.bindingId, files }),
        };
      }
    }
    let applied = true;
    for (const write of unit.writes) {
      const absolute = resolveInside(context.root, write.path);
      if (absolute === null) {
        applied = false;
        break;
      }
      if (write.removeTree === true) {
        if (localFolder(context.root, write.path)) {
          NodeFS.rmSync(absolute, { recursive: true, force: true });
        }
        continue;
      }
      if (!grouped) {
        const kept = await keepLoser(localSide, {
          path: write.path,
          handling: write.loser,
          loser: localState(write.path)?.bytes ?? null,
          winner: write.bytes,
          executable: localState(write.path)?.executable,
          device: context.device,
        });
        copy = kept.copy;
        savedBranches = kept.savedBranches;
      }
      try {
        replaceFile({
          absolutePath: absolute,
          expectedDigest: write.expected,
          bytes: write.bytes,
          executable: write.executable,
        });
      } catch {
        applied = false;
        break;
      }
      if (write.bytes === null && write.expected !== null) outcome.removedLocally.push(write.path);
    }
    if (applied) finish(unit, copy, savedBranches);
  }

  // The cloud loses: one call swaps there, in order.
  const pushes = units.filter((entry) => entry.winner === "local");
  if (pushes.length > 0) {
    const writes = pushes.flatMap((unit) =>
      unit.writes.map((write): FwaiSyncSettleWrite => ({
        path: write.path,
        expectedDigest: write.expected,
        content: write.bytes === null ? null : write.bytes.toString("base64"),
        ...(write.bytes === null ? {} : { executable: write.executable }),
        loser: write.loser,
        device: context.device,
        ...(write.copyGroup === undefined ? {} : { copyGroup: write.copyGroup }),
        ...(write.removeTree === true ? { removeTree: true } : {}),
      })),
    );
    // A dropped link leaves these for the next cycle; what was swapped here above stays settled.
    const results = await context.cloud.apply(writes).catch(() => null);
    if (results !== null) {
      const byPath = new Map(results.map((result) => [result.path, result]));
      for (const unit of pushes) {
        const answers = unit.writes.map((write) => byPath.get(write.path));
        // Refused (changed again, objects not there yet): the next cycle reports it again.
        if (answers.some((answer) => answer === undefined || !answer.applied)) continue;
        finish(
          unit,
          answers.find((answer) => answer?.copy !== undefined)?.copy,
          answers.flatMap((answer) => answer?.savedBranches ?? []),
        );
      }
    }
  }

  for (const [repo, { paths, saved, winner }] of branchesByRepo) {
    // Only a real clash keeps history aside; a lossless settlement is not news.
    if (saved.length === 0) continue;
    outcome.events.push({
      type: "git-diverged",
      repo,
      savedBranches: saved,
      paths: paths.toSorted(),
      winner,
    });
  }
  return outcome;
};

const notAFile = (absolute: string) => {
  try {
    return !NodeFS.lstatSync(absolute).isFile();
  } catch {
    return false;
  }
};

const localFolder = (root: string, path: string) => {
  const absolute = resolveInside(root, path);
  if (absolute === null) return false;
  try {
    return NodeFS.lstatSync(absolute).isDirectory();
  } catch {
    return false;
  }
};
