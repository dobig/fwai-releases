// fwai: a delegated task's own worktree goes away once its result reached the parent, unless
// something in it would be lost. Upstream's storage cleanup is the slower fallback.
import {
  CommandId,
  ThreadId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Subagent,
  type OrchestrationV2ThreadShell,
  type ServerSettings,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as PendingSettleScripts from "../orchestration-v2/PendingSettleScripts.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import { forkParked } from "../serverActivation.ts";
import * as Settings from "../serverSettings.ts";
import { storageCleanupThreadIdle } from "../storageCleanup.ts";
import * as TerminalManager from "../terminal/Manager.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import { isLinkedWorktree } from "../vcs/worktreeRemoval.ts";
import { withWorkspaceLease } from "../workspace/workspaceLease.ts";
import { makeIsManagedWorktreePath } from "../worktreesDirectory.ts";

export type DelegatedWorktreeOutcome =
  | {
      readonly _tag: "Reclaimed";
      readonly worktreePath: string;
      readonly deletedBranches: ReadonlyArray<string>;
    }
  | { readonly _tag: "Kept"; readonly worktreePath: string; readonly reason: string };

type IdleSettings = Pick<ServerSettings, "autoResumeLimitedThreads" | "snoozeLimitedThreads">;

const ENDED = new Set<OrchestrationV2Subagent["status"]>(["completed", "failed", "cancelled"]);
const HANDED_OVER = new Set(["acknowledged", "delivered", "disposed"]);

const plural = (count: number, noun: string) => `${count} ${noun}${count === 1 ? "" : "s"}`;

/**
 * A finished task of a child thread here whose result has reached its parent: delivered into
 * its run, read by a wait or task_status, or disposed because the parent will never read it.
 */
export const reclaimTrigger = (
  event: OrchestrationV2DomainEvent,
): (OrchestrationV2Subagent & { readonly childThreadId: ThreadId }) | null => {
  return event.type === "subagent.updated" ? reclaimableTask(event.payload) : null;
};

/** The task `reclaimTrigger` looks for, from its record. */
export const reclaimableTask = (
  task: OrchestrationV2Subagent,
): (OrchestrationV2Subagent & { readonly childThreadId: ThreadId }) | null => {
  const childThreadId = task.childThreadId;
  if (
    childThreadId === null ||
    task.origin !== "app_owned" ||
    task.remoteChild !== undefined ||
    task.assignee !== undefined ||
    !ENDED.has(task.status) ||
    !HANDED_OVER.has(task.completionDelivery?.state ?? "")
  )
    return null;
  return { ...task, childThreadId };
};

/**
 * The child's own worktree, or null when the task never had one: a shared checkout, a child
 * that is not a delegate, or a task a collaborator's run started: only the owner's own go.
 */
export const ownWorktree = (input: {
  readonly child: OrchestrationV2ThreadShell;
  readonly parent: OrchestrationV2ThreadShell;
  readonly startedByCollaborator: boolean;
}): string | null => {
  const { child, parent } = input;
  if (
    input.startedByCollaborator ||
    child.lineage.relationshipToParent !== "subagent" ||
    child.lineage.parentThreadId !== parent.id ||
    child.worktreePath === null ||
    child.worktreePath === parent.worktreePath
  )
    return null;
  return child.worktreePath;
};

/**
 * Why the worktree must stay although its task ended, before Git is asked. `others` are the
 * other threads recorded in the same folder: only finished subagents of the same tree may be.
 */
export const busyReason = (input: {
  readonly child: OrchestrationV2ThreadShell;
  readonly others: ReadonlyArray<OrchestrationV2ThreadShell>;
  readonly now: number;
  readonly settings: IdleSettings;
  readonly settleScriptPending: boolean;
  readonly terminalOpen: boolean;
}): string | null => {
  const { child } = input;
  if (!storageCleanupThreadIdle(child, input.now, input.settings))
    return "the child thread is still running";
  if (input.settleScriptPending) return "a settle script is still queued";
  if (input.terminalOpen) return "a terminal is open in it";
  const inUse = input.others.filter(
    (other) =>
      other.lineage.relationshipToParent !== "subagent" ||
      other.lineage.rootThreadId !== child.lineage.rootThreadId ||
      !storageCleanupThreadIdle(other, input.now, input.settings),
  );
  return inUse.length === 0 ? null : `another thread uses it (${inUse[0]!.id})`;
};

const RECLAIMED_SEND_REFUSAL = (thread: {
  readonly worktreePath: string;
  readonly branch: string;
}) =>
  `This thread's worktree (${thread.worktreePath}) was removed after its delegated task ended, and its local branch ${thread.branch} was deleted, so it cannot take another message. Start a new delegate_task with isolation "worktree" and have it check out the pull request branch (or the pushed branch) to continue the work.`;

/**
 * A reclaimed child has neither its folder nor its branch. Upstream would recreate the folder on
 * the next turn from whatever the project checkout holds, so the send is refused with the way on.
 */
export const reclaimedSendRefusal = Effect.fn("DelegatedWorktreeReclaim.reclaimedSendRefusal")(
  function* (
    thread: Pick<OrchestrationV2ThreadShell, "lineage" | "worktreePath" | "branch">,
    repositoryCwd: string,
  ) {
    const fileSystem = yield* FileSystem.FileSystem;
    const git = yield* GitVcsDriver.GitVcsDriver;
    const { worktreePath, branch } = thread;
    if (
      thread.lineage.relationshipToParent !== "subagent" ||
      worktreePath === null ||
      branch === null ||
      (yield* fileSystem.exists(worktreePath).pipe(Effect.orElseSucceed(() => true)))
    )
      return null;
    const branchExists = yield* git
      .execute({
        operation: "DelegatedWorktreeReclaim.sendBranchExists",
        cwd: repositoryCwd,
        args: ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`],
        allowNonZeroExit: true,
      })
      .pipe(
        Effect.map((result) => result.exitCode === 0),
        Effect.orElseSucceed(() => true),
      );
    return branchExists ? null : RECLAIMED_SEND_REFUSAL({ worktreePath, branch });
  },
);

/**
 * Checks the worktree in Git and removes it with its branch when nothing would be lost:
 * no uncommitted or untracked file (ignored files such as node_modules do not count) and no
 * commit that is not on a remote. `branches` are the thread's recorded branch names; the
 * branch checked out in the worktree is always one of them.
 */
export const reclaimWorktree = Effect.fn("DelegatedWorktreeReclaim.reclaimWorktree")(
  function* (input: { readonly worktreePath: string; readonly branches: ReadonlyArray<string> }) {
    const git = yield* GitVcsDriver.GitVcsDriver;
    const path = yield* Path.Path;
    const { worktreePath } = input;
    const kept = (reason: string): DelegatedWorktreeOutcome => ({
      _tag: "Kept",
      worktreePath,
      reason,
    });
    if (!(yield* isLinkedWorktree(worktreePath).pipe(Effect.orElseSucceed(() => false))))
      return kept("it is not a Git worktree");
    const run = (operation: string, args: ReadonlyArray<string>, cwd = worktreePath) =>
      git.execute({
        operation: `DelegatedWorktreeReclaim.${operation}`,
        cwd,
        args,
        allowNonZeroExit: true,
        maxOutputBytes: 64 * 1024,
        appendTruncationMarker: true,
      });

    const status = yield* run("status", [
      "-c",
      "status.showUntrackedFiles=normal",
      "status",
      "--porcelain=v1",
      "-z",
      "--ignore-submodules=none",
    ]);
    if (status.exitCode !== 0) return kept("git status failed");
    if (status.stdoutTruncated) return kept("its changes exceed the inspection limit");
    let changed = 0;
    let untracked = 0;
    const records = status.stdout.split("\0").filter(Boolean);
    for (let index = 0; index < records.length; index++) {
      const record = records[index]!;
      if (record.startsWith("??")) untracked++;
      else changed++;
      // A rename or copy is followed by its source path.
      if (/^[RC]|^.[RC]/.test(record)) index++;
    }
    if (changed > 0) return kept(plural(changed, "uncommitted change"));
    if (untracked > 0) return kept(plural(untracked, "untracked file"));

    const unpushedCount = Effect.fnUntraced(function* (revision: string) {
      const result = yield* run("unpushed", [
        "rev-list",
        "--count",
        revision,
        "--not",
        "--remotes",
      ]);
      return result.exitCode === 0 ? Number.parseInt(result.stdout.trim(), 10) : Number.NaN;
    });
    const unpushed = yield* unpushedCount("HEAD");
    if (Number.isNaN(unpushed)) return kept("its commits could not be compared with the remotes");
    if (unpushed > 0) return kept(`${plural(unpushed, "commit")} not pushed`);

    const current = yield* run("currentBranch", ["symbolic-ref", "--quiet", "--short", "HEAD"]);
    const commonDir = yield* run("commonDir", [
      "rev-parse",
      "--path-format=absolute",
      "--git-common-dir",
    ]);
    if (commonDir.exitCode !== 0) return kept("its repository could not be found");
    const gitDir = commonDir.stdout.trim();
    const repository = path.basename(gitDir) === ".git" ? path.dirname(gitDir) : gitDir;
    const branches = [
      ...new Set([...(current.exitCode === 0 ? [current.stdout.trim()] : []), ...input.branches]),
    ].filter((branch) => branch !== "");

    const removed = yield* git.removeWorktree({ cwd: repository, path: worktreePath }).pipe(
      Effect.as(true),
      Effect.catchTags({
        GitCommandError: (error) =>
          Effect.logWarning("delegated worktree removal failed", { worktreePath, error }).pipe(
            Effect.as(false),
          ),
      }),
    );
    if (!removed) return kept("git could not remove it");

    const deletedBranches: Array<string> = [];
    for (const branch of branches) {
      const exists = yield* run(
        "branchExists",
        ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`],
        repository,
      );
      // Another branch the thread recorded may hold work of its own.
      if (exists.exitCode !== 0) continue;
      const behind = yield* run(
        "branchUnpushed",
        ["rev-list", "--count", `refs/heads/${branch}`, "--not", "--remotes"],
        repository,
      );
      if (behind.exitCode !== 0 || behind.stdout.trim() !== "0") continue;
      const deleted = yield* git
        .deleteLocalBranch({ cwd: repository, refName: branch, force: true })
        .pipe(
          Effect.as(true),
          Effect.catchTags({
            GitCommandError: (error) =>
              Effect.logWarning("delegated worktree branch deletion failed", {
                branch,
                error,
              }).pipe(Effect.as(false)),
          }),
        );
      if (deleted) deletedBranches.push(branch);
    }
    return {
      _tag: "Reclaimed",
      worktreePath,
      deletedBranches,
    } satisfies DelegatedWorktreeOutcome;
  },
);

export class DelegatedWorktreeReclaim extends Context.Service<
  DelegatedWorktreeReclaim,
  {
    /**
     * Reclaims the worktree of a task `reclaimTrigger` returned; null when it had none, or it is
     * kept for more work (`keepWhile`).
     */
    readonly reclaim: (
      task: OrchestrationV2Subagent & { readonly childThreadId: ThreadId },
    ) => Effect.Effect<DelegatedWorktreeOutcome | null>;
    /** Leaves a child's worktree alone while `keeps` says so: a job of fwai Bot's still needs it. */
    readonly keepWhile: (
      keeps: (threadId: ThreadId) => Effect.Effect<boolean>,
    ) => Effect.Effect<void>;
    /** The error a send to a reclaimed child gets, or null when the thread can take it. */
    readonly sendRefusal: (threadId: ThreadId) => Effect.Effect<string | null>;
  }
>()("t3/fwai/delegatedWorktreeReclaim") {}

const make = Effect.gen(function* () {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const projectStore = yield* ProjectStore.ProjectStoreV2;
  const settingsService = yield* Settings.ServerSettingsService;
  const pendingSettleScripts = yield* PendingSettleScripts.PendingSettleScripts;
  const terminals = yield* TerminalManager.TerminalManager;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const isManagedWorktreePath = yield* makeIsManagedWorktreePath;
  const context = yield* Effect.context<
    GitVcsDriver.GitVcsDriver | FileSystem.FileSystem | Path.Path
  >();
  // One at a time: removals in the same repository take Git's worktree lock.
  const serial = yield* Semaphore.make(1);

  let keeps: (threadId: ThreadId) => Effect.Effect<boolean> = () => Effect.succeed(false);

  const inside = (root: string, target: string) => {
    const relative = path.relative(path.resolve(root), path.resolve(target));
    return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
  };
  const terminalOpenIn = Effect.fnUntraced(function* (worktreePath: string) {
    for (const terminal of yield* terminals.listMetadata) {
      if (terminal.status !== "starting" && terminal.status !== "running") continue;
      if (
        (terminal.worktreePath !== null && inside(worktreePath, terminal.worktreePath)) ||
        inside(worktreePath, terminal.cwd)
      )
        return true;
    }
    return false;
  });

  const startedByCollaborator = Effect.fnUntraced(function* (task: OrchestrationV2Subagent) {
    if (task.runId === null) return false;
    const { runs } = yield* projections.getThreadRecords(task.threadId, ["runs"], {
      runIds: [task.runId],
    });
    return runs.some((run) => run.id === task.runId && run.actingAccountId !== undefined);
  });

  const reclaim = Effect.fn("DelegatedWorktreeReclaim.reclaim")(
    function* (task: OrchestrationV2Subagent & { readonly childThreadId: ThreadId }) {
      const child = yield* projections.getThreadShell(task.childThreadId);
      const parent = yield* projections.getThreadShell(task.threadId);
      if (child === null || parent === null || (yield* keeps(child.id))) return null;
      const worktreePath = ownWorktree({
        child,
        parent,
        startedByCollaborator: yield* startedByCollaborator(task),
      });
      if (worktreePath === null || !(yield* fileSystem.exists(worktreePath))) return null;
      const kept = (reason: string): DelegatedWorktreeOutcome => ({
        _tag: "Kept",
        worktreePath,
        reason,
      });
      if (!(yield* isManagedWorktreePath(worktreePath)))
        return kept("it is outside the managed worktrees folder");
      const inspect = Effect.fnUntraced(function* () {
        const sharing = yield* projections.getShellSnapshot({ worktreePath });
        const others = [...sharing.threads, ...sharing.archivedThreads].filter(
          (thread) => thread.id !== child.id,
        );
        return busyReason({
          child: (yield* projections.getThreadShell(child.id)) ?? child,
          others,
          now: yield* Clock.currentTimeMillis,
          settings: yield* settingsService.getSettings,
          settleScriptPending: pendingSettleScripts.has(child.id),
          terminalOpen: yield* terminalOpenIn(worktreePath),
        });
      });
      const busy = yield* inspect();
      if (busy !== null) return kept(busy);
      // A turn starting now would recreate the folder; the lease holds it off until removal ends.
      return yield* withWorkspaceLease(
        worktreePath,
        Effect.gen(function* () {
          const stillBusy = yield* inspect();
          if (stillBusy !== null) return kept(stillBusy);
          return yield* reclaimWorktree({
            worktreePath,
            branches: child.branch === null ? [] : [child.branch],
          });
        }),
      );
    },
    (effect, task) =>
      effect.pipe(
        Effect.provide(context),
        serial.withPermits(1),
        Effect.catchCause((cause) =>
          Effect.logWarning("delegated worktree reclaim failed", { taskId: task.id, cause }).pipe(
            Effect.as(null),
          ),
        ),
      ),
  );

  const sendRefusal = Effect.fn("DelegatedWorktreeReclaim.sendRefusal")(
    function* (threadId: ThreadId) {
      const thread = yield* projections.getThreadShell(threadId);
      if (thread === null || thread.worktreePath === null) return null;
      const project = yield* projectStore.get(thread.projectId);
      if (Option.isNone(project)) return null;
      return yield* reclaimedSendRefusal(thread, project.value.workspaceRoot);
    },
    Effect.provide(context),
    Effect.orElseSucceed(() => null),
  );

  const keepWhile = Effect.fn("DelegatedWorktreeReclaim.keepWhile")((next: typeof keeps) =>
    Effect.sync(() => {
      keeps = next;
    }),
  );

  return DelegatedWorktreeReclaim.of({ reclaim, keepWhile, sendRefusal });
});

export const layer = Layer.effect(DelegatedWorktreeReclaim, make);

const KEPT_COMMAND_PREFIX = "fwai:delegated-worktree-kept:";

/** Watches tasks end and reclaims their worktrees, noting on the task why one was kept. */
export const layerWatcher = Layer.effectDiscard(
  Effect.gen(function* () {
    const service = yield* DelegatedWorktreeReclaim;
    const engine = yield* Orchestrator.OrchestratorV2;
    // A task's note is itself a terminal update, and a task is looked at once.
    const seen = new Set<string>();
    const handle = Effect.fnUntraced(function* (event: OrchestrationV2DomainEvent) {
      const task = reclaimTrigger(event);
      if (task === null || seen.has(task.id)) return;
      seen.add(task.id);
      const outcome = yield* service.reclaim(task);
      if (outcome === null) return;
      if (outcome._tag === "Reclaimed") {
        yield* Effect.logInfo("reclaimed delegated worktree", {
          taskId: task.id,
          threadId: task.childThreadId,
          branches: outcome.deletedBranches,
        });
        return;
      }
      yield* engine
        .dispatch({
          type: "delegated_task.worktree-kept",
          commandId: CommandId.make(`${KEPT_COMMAND_PREFIX}${task.id}`),
          threadId: task.threadId,
          taskId: task.id,
          reason: outcome.reason,
        })
        .pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("noting a kept delegated worktree failed", {
              taskId: task.id,
              cause,
            }),
          ),
        );
    });
    yield* forkParked(
      Stream.runForEach(engine.streamDomainEvents, (event) =>
        // Removing a worktree can take a while; the event stream does not wait for it.
        reclaimTrigger(event) === null ? Effect.void : Effect.forkScoped(handle(event)),
      ).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("delegated worktree reclaim event stream failed", { cause }),
        ),
      ),
    );
  }),
);
