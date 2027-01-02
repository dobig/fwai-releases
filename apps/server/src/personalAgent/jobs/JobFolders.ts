// fwai: the folders a job's code is in: what is in one now, to tell whether a review still speaks
// of it, and keeping the owner's worktree while the job is open.
import type { OrchestrationV2ThreadShell, ThreadId } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import * as DelegatedWorktreeReclaim from "../../fwai/delegatedWorktreeReclaim.ts";
import { isSecretFile } from "../../fwai/secretFiles.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../../orchestration-v2/ProjectStore.ts";
import * as GitVcsDriver from "../../vcs/GitVcsDriver.ts";
import { isOpen, type JobDetail, ownerThread } from "./jobModel.ts";
import * as JobStore from "./JobStore.ts";

/** An open job nobody touched for this long gives its folder back, once its code is pushed. */
const FOLDER_IDLE_MS = 7 * 24 * 60 * 60_000;
/** One that was dropped or parked keeps it so long: the user may want to go on after all. */
const ENDED_KEEPS_MS = 24 * 60 * 60_000;

const FILES_LOOKED_AT = 200;
const FILES_MADE_MAX = 10;
/** Of larger ones the size tells. */
const COMPARED_MAX_BYTES = 5_000_000;
/** More new files than this that the report does not name are the work's, not its result. */
const FILES_UNNAMED_MAX = 3;

/** Left over from working: what tools, builds and editors write, and anything hidden. */
const SCRATCH =
  /(?:^|\/)(?:\.[^/]+|node_modules|te?mp|cache|dist|build|out|target|coverage|logs?|__pycache__)(?:\/|$)|\.(?:log|tmp|temp|bak|orig|rej|swp|pid|lock|pyc|part|crdownload)$|~$|(?:^|\/)(?:~\$|Thumbs\.db$|package-lock\.json$|npm-debug)/iu;
const isScratch = (file: string) => SCRATCH.test(file.replaceAll("\\", "/")) || isSecretFile(file);
/** What is left of a path when its folder is taken off; the folder may be called `build`. */
const withinFolder = (root: string, folder: string, file: string) => {
  const outer = [folder, root].find((one) => file.startsWith(one));
  return outer === undefined ? file : file.slice(outer.length);
};

/** "I did not touch web/a.txt", "web/a.txt is another agent's". */
const NOT_MINE =
  /(?:没有?|不|未)[^\n]{0,3}(?:碰|改动|动过|归我|是我|我负责|我的)|(?:另一个|另外的|其他|其它|别的)(?:负责人|任务|智能体)|\b(?:not|never|didn.t|without)\b[^\n]{0,12}\b(?:touch(?:ed|ing)?|chang(?:ed|ing)|mine|my)\b|\b(?:an)?other (?:agent|task|job|owner)\b/iu;
/** "Nothing changed besides docs/a.md." */
const BESIDES = /除|以外|之外|\b(?:except|besides|other than|apart from|only)\b/iu;
const clausesOf = (report: string) =>
  report.split(/[，,。；;！？!?\n]+|\.(?=\s|$)/u).filter((clause) => clause.trim() !== "");

/** By its path in the folder, or by its name alone, as something the run made. */
const isNamedIn = (report: string, file: string): boolean => {
  const name = file.split(/[\\/]/u).at(-1)!;
  // A name may hold a comma or what else ends a clause.
  const clauses = clausesOf(report).some((clause) => clause.includes(name))
    ? clausesOf(report)
    : [report];
  return clauses.some((clause) => {
    if (NOT_MINE.test(clause) && !BESIDES.test(clause)) return false;
    for (let at = clause.indexOf(name); at !== -1; at = clause.indexOf(name, at + 1)) {
      const before = clause[at - 1] ?? " ";
      const after = clause.slice(at + name.length);
      if (!/[\w.-]/u.test(before) && !/^(?:[\w-]|\.\w)/u.test(after)) return true;
    }
    return false;
  });
};

export const keepsFolder = (detail: JobDetail, threadId: string, now: number) =>
  (isOpen(detail) || (detail.job.body.ending?.at ?? -Infinity) + ENDED_KEEPS_MS >= now) &&
  ownerThread(detail) === threadId &&
  now - detail.job.lastActiveAt < FOLDER_IDLE_MS;

/** What git says of commits that are to be on the main branch of a job's repository. */
export type MergedCommits =
  /** The job's folder is in no repository. */
  | { readonly kind: "none" }
  /** Nor can it be told which branch is the main one. */
  | { readonly kind: "unreadable" }
  | { readonly kind: "read"; readonly branch: string; readonly commits: ReadonlyArray<string> };

export interface MadeFile {
  /** The absolute path to open it by. */
  readonly path: string;
  /** What the same file is called in each folder of the job. */
  readonly known: ReadonlyArray<string>;
}

export class JobFolders extends Context.Service<
  JobFolders,
  {
    /**
     * A name for everything in the owner's folder, committed or not; for a folder that is gone,
     * for what its branch last pushed. Null when neither can be read.
     */
    readonly tree: (detail: JobDetail) => Effect.Effect<string | null>;
    /**
     * Which of `commits`, in hex as someone wrote them, are in the history of the main branch, here
     * or as last fetched. Reads only what is on this computer.
     */
    readonly merged: (
      detail: JobDetail,
      commits: ReadonlyArray<string>,
    ) => Effect.Effect<MergedCommits>;
    /**
     * The files a run made for the user: new since it began, inside the thread's folder and named in
     * its report. When that names none, those it edited itself, unless they are many.
     */
    readonly made: (
      threadId: ThreadId,
      run: {
        /** With its own tools; `files` are what changed in the folder, whoever did it. */
        readonly edited: ReadonlyArray<string>;
        readonly files: ReadonlyArray<string>;
        readonly report: string;
        readonly startedAt: number;
        /** All threads at work on it, each perhaps in a folder of its own. */
        readonly threads: ReadonlyArray<ThreadId>;
      },
    ) => Effect.Effect<ReadonlyArray<MadeFile>>;
    /** Whether the thread's worktree stays although its task ended: it owns an open job. */
    readonly keeps: (threadId: ThreadId) => Effect.Effect<boolean>;
    /** Whether the thread is there and its folder too, so a message to it starts a turn. */
    readonly takesMessages: (threadId: ThreadId) => Effect.Effect<boolean>;
    /** Gives back the worktrees of the job's owners that it no longer keeps. */
    readonly release: (detail: JobDetail) => Effect.Effect<void>;
  }
>()("t3/personalAgent/jobs/JobFolders") {}

const make = Effect.gen(function* () {
  const git = yield* GitVcsDriver.GitVcsDriver;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const reclaim = yield* DelegatedWorktreeReclaim.DelegatedWorktreeReclaim;
  const store = yield* JobStore.JobStore;

  const run = (cwd: string, args: ReadonlyArray<string>, index?: string) =>
    git
      .execute({
        operation: "JobFolders.tree",
        cwd,
        args,
        ...(index === undefined ? {} : { env: { GIT_INDEX_FILE: index } }),
      })
      .pipe(Effect.map((result) => result.stdout.trim()));

  /** Written through an index of its own: the folder's staged files stay as they are. */
  const workingTree = (cwd: string) =>
    Effect.scoped(
      Effect.gen(function* () {
        const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "fwai-job-tree-" });
        const index = path.join(directory, "index");
        yield* run(cwd, ["read-tree", "HEAD"], index);
        yield* run(cwd, ["add", "--all", "."], index);
        return yield* run(cwd, ["write-tree"], index);
      }),
    );

  const sameContent = Effect.fnUntraced(
    function* (left: string, right: string) {
      const [one, other] = [yield* fileSystem.stat(left), yield* fileSystem.stat(right)];
      if (one.size !== other.size || other.type !== "File") return false;
      if (one.size > COMPARED_MAX_BYTES) return true;
      const [a, b] = [yield* fileSystem.readFile(left), yield* fileSystem.readFile(right)];
      return Buffer.compare(a, b) === 0;
    },
    Effect.orElseSucceed(() => false),
  );

  const pushedTree = Effect.fnUntraced(function* (root: string, branch: string) {
    const remote = yield* git.resolvePrimaryRemoteName(root);
    return yield* run(root, ["rev-parse", "--verify", `refs/remotes/${remote}/${branch}^{tree}`]);
  });

  const treeOf = Effect.fnUntraced(function* (shell: OrchestrationV2ThreadShell) {
    const { worktreePath, branch } = shell;
    if (worktreePath !== null && (yield* fileSystem.exists(worktreePath))) {
      return yield* workingTree(worktreePath);
    }
    const project = Option.getOrUndefined(yield* projects.get(shell.projectId));
    if (project === undefined) return null;
    if (worktreePath === null) return yield* workingTree(project.workspaceRoot);
    return branch === null ? null : yield* pushedTree(project.workspaceRoot, branch);
  });

  const ask = (cwd: string, args: ReadonlyArray<string>) =>
    git.execute({ operation: "JobFolders.merged", cwd, args, allowNonZeroExit: true });
  const refExists = (cwd: string, ref: string) =>
    Effect.map(
      ask(cwd, ["show-ref", "--verify", "--quiet", ref]),
      ({ exitCode }) => exitCode === 0,
    );

  /** The main branch: the remote's default, else what a repository without one usually has. */
  const mainBranch = Effect.fnUntraced(function* (cwd: string) {
    const remote = yield* git.resolvePrimaryRemoteName(cwd).pipe(Effect.orElseSucceed(() => null));
    const known = remote === null ? null : yield* git.resolveDefaultBranchName(cwd, remote);
    for (const name of known === null ? ["main", "master"] : [known]) {
      const refs = yield* Effect.filter(
        [`refs/heads/${name}`, ...(remote === null ? [] : [`refs/remotes/${remote}/${name}`])],
        (ref) => refExists(cwd, ref),
      );
      if (refs.length > 0) return { name, refs };
    }
    return null;
  });

  const isMerged = Effect.fnUntraced(function* (
    cwd: string,
    refs: ReadonlyArray<string>,
    commit: string,
  ) {
    // Nothing but hex reaches git, so it is neither an option nor an expression.
    if (!/^[0-9a-f]{7,64}$/u.test(commit)) return false;
    const { exitCode, stdout } = yield* ask(cwd, [
      "rev-parse",
      "--verify",
      "--quiet",
      `${commit}^{commit}`,
    ]);
    const full = stdout.trim();
    // A branch can be called like a commit.
    if (exitCode !== 0 || !full.startsWith(commit)) return false;
    for (const ref of refs) {
      const contains = yield* ask(cwd, ["merge-base", "--is-ancestor", full, ref]);
      if (contains.exitCode === 0) return true;
    }
    return false;
  });

  /**
   * The commits made in this very folder, by its own log. A file that came with another one, by a
   * rebase or a merge of the main branch, is somebody else's work. Null when git cannot tell.
   */
  const madeHere = Effect.fnUntraced(function* (cwd: string) {
    const { exitCode, stdout } = yield* ask(cwd, ["reflog", "show", "--format=%H %gs", "HEAD"]);
    if (exitCode !== 0 || stdout.trim() === "") return null;
    return new Set(
      stdout.split("\n").flatMap((line) => {
        const at = line.indexOf(" ");
        return /^(?:commit|cherry-pick|revert|am|rebase(?: -i)? \((?:pick|continue|squash|fixup|reword|edit)\))/u.test(
          line.slice(at + 1),
        )
          ? [line.slice(0, at)]
          : [];
      }),
    );
  });
  const cameFromElsewhere = Effect.fnUntraced(function* (
    cwd: string,
    file: string,
    own: ReadonlySet<string>,
  ) {
    const { exitCode, stdout } = yield* ask(cwd, [
      "log",
      "-1",
      "--diff-filter=A",
      "--format=%H",
      "HEAD",
      "--",
      file,
    ]);
    const added = stdout.trim();
    return exitCode === 0 && added !== "" && !own.has(added);
  });

  return JobFolders.of({
    merged: Effect.fn("JobFolders.merged")(
      function* (detail, commits) {
        const owner = ownerThread(detail);
        // Also of a thread that was deleted since: its project is still there.
        const thread = owner === null ? null : yield* projections.findThread(owner);
        if (thread === null) return { kind: "none" as const };
        const { worktreePath } = thread;
        const project = Option.getOrUndefined(yield* projects.get(thread.projectId));
        const cwd =
          worktreePath !== null && (yield* fileSystem.exists(worktreePath))
            ? worktreePath
            : project?.workspaceRoot;
        if (cwd === undefined) return { kind: "none" as const };
        const inside = yield* ask(cwd, ["rev-parse", "--git-dir"]);
        if (inside.exitCode !== 0) {
          return /not a git repository/iu.test(inside.stderr)
            ? { kind: "none" as const }
            : { kind: "unreadable" as const };
        }
        const main = yield* mainBranch(cwd);
        if (main === null) return { kind: "unreadable" as const };
        return {
          kind: "read" as const,
          branch: main.name,
          commits: yield* Effect.filter(commits, (commit) => isMerged(cwd, main.refs, commit)),
        };
      },
      Effect.orElseSucceed(() => ({ kind: "unreadable" as const })),
    ),
    made: Effect.fn("JobFolders.made")(
      function* (threadId, { edited, files, report, startedAt, threads }) {
        const all = [...new Set([...edited, ...files])];
        const shell = all.length === 0 ? null : yield* projections.getThreadShell(threadId);
        if (shell === null) return [];
        const project = Option.getOrUndefined(yield* projects.get(shell.projectId));
        const folder = shell.worktreePath ?? project?.workspaceRoot;
        if (folder === undefined || !(yield* fileSystem.exists(folder))) return [];
        const root = yield* fileSystem.realPath(folder);
        const byTool = new Set<string>();
        const found = new Map<string, boolean>();
        // Before the cut, so that what is none of the job's results takes no place of one that is.
        const worth = all.filter((file) => !isScratch(withinFolder(root, folder, file)));
        for (const file of worth.slice(0, FILES_LOOKED_AT)) {
          const at = path.resolve(root, file);
          const real = yield* fileSystem.realPath(at).pipe(Effect.orElseSucceed(() => null));
          if (real === null) continue;
          const inside = path.relative(root, real);
          // Also not through a link that leads out of the folder.
          if (inside === "" || inside.startsWith("..") || path.isAbsolute(inside)) continue;
          if (isScratch(inside)) continue;
          const { type, birthtime, mtime } = yield* fileSystem.stat(real);
          const born = Option.getOrUndefined(Option.orElse(birthtime, () => mtime));
          if (type !== "File" || born === undefined || born.getTime() < startedAt - 2_000) continue;
          found.set(inside, isNamedIn(report, inside));
          if (edited.includes(file)) byTool.add(inside);
        }
        const own = shell.worktreePath == null ? null : yield* madeHere(root);
        for (const file of found.keys()) {
          if (own === null || byTool.has(file)) continue;
          if (yield* cameFromElsewhere(root, file, own)) found.delete(file);
        }
        const named = [...found].flatMap(([file, isNamed]) => (isNamed ? [file] : []));
        const made =
          named.length > 0
            ? named.slice(0, FILES_MADE_MAX)
            : byTool.size <= FILES_UNNAMED_MAX
              ? [...byTool]
              : [];
        if (made.length === 0) return [];
        const folders = new Set([folder]);
        for (const other of threads) {
          const worktree = (yield* projections.getThreadShell(other))?.worktreePath;
          if (worktree != null) folders.add(worktree);
        }
        if (project !== undefined) folders.add(project.workspaceRoot);
        return yield* Effect.forEach(made, (file) =>
          Effect.gen(function* () {
            const own = path.join(folder, file);
            // A task's folder goes once its work is merged, and the merged file stays.
            const merged = path.join(project?.workspaceRoot ?? folder, file);
            const stays = merged !== own && (yield* sameContent(own, merged));
            return {
              path: stays ? merged : own,
              known: [...folders].map((one) => path.join(one, file)),
            };
          }),
        );
      },
      Effect.orElseSucceed(() => []),
    ),
    keeps: Effect.fn("JobFolders.keeps")(
      function* (threadId) {
        const [latest] = yield* store.ofThread(threadId);
        const detail = latest === undefined ? null : yield* store.detail(latest.jobId);
        return detail !== null && keepsFolder(detail, threadId, yield* Clock.currentTimeMillis);
      },
      // Unknown whose it is: a folder too many is better than one too few.
      Effect.orElseSucceed(() => true),
    ),
    tree: Effect.fn("JobFolders.tree")(
      function* (detail) {
        const owner = ownerThread(detail);
        const shell = owner === null ? null : yield* projections.getThreadShell(owner);
        return shell === null ? null : yield* treeOf(shell);
      },
      Effect.orElseSucceed(() => null),
    ),
    takesMessages: Effect.fn("JobFolders.takesMessages")(
      function* (threadId) {
        return (
          (yield* projections.getThreadShell(threadId)) !== null &&
          (yield* reclaim.sendRefusal(threadId)) === null
        );
      },
      Effect.orElseSucceed(() => false),
    ),
    release: Effect.fn("JobFolders.release")(
      function* (detail) {
        const now = yield* Clock.currentTimeMillis;
        const owners = new Set(
          detail.runs.flatMap((entry) => (entry.role === "owner" ? [entry.threadId] : [])),
        );
        for (const threadId of owners) {
          if (keepsFolder(detail, threadId, now)) continue;
          const shell = yield* projections.getThreadShell(threadId);
          const parent = shell?.lineage.parentThreadId ?? null;
          if (parent === null) continue;
          const { subagents } = yield* projections.getThreadRecords(parent, ["subagents"], {
            subagentChildThreadIds: [threadId],
          });
          const task = subagents.at(-1);
          // Only what the usual rules would have given back when the task ended.
          const ended = task === undefined ? null : DelegatedWorktreeReclaim.reclaimableTask(task);
          if (ended !== null) yield* reclaim.reclaim(ended);
        }
      },
      (effect, detail) =>
        Effect.catchCause(effect, (cause) =>
          Effect.logWarning("a job's worktree could not be given back", {
            job: detail.job.id,
            cause,
          }),
        ),
    ),
  });
});

export const layer = Layer.effect(JobFolders, make);
