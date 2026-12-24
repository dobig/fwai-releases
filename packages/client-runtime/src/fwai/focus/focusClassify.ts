// fwai: Focus sorts every top-level task on every computer into what needs the user, what finished
// with a result the user has not seen, and what is still running. It reads thread shells
// only; request details come later, for the few threads the screen expands (focusDecisions.ts).
import {
  isListedThreadLineage,
  type EnvironmentId,
  type OrchestrationV2PendingRuntimeRequestSummary,
  type ProjectId,
  type ScopedThreadRef,
} from "@t3tools/contracts";

import * as DateTime from "effect/DateTime";

import { threadKey } from "../../state/entities.ts";
import type { EnvironmentProject, EnvironmentThreadShell } from "../../state/models.ts";
import { threadLimitRecoveryOwnsSnooze } from "../../state/threadExecution.ts";
import { isThreadWorking } from "../../state/threadInbox.ts";
import { effectiveSnoozed } from "../../state/threadSettled.ts";
import { hasUnseenCompletion, resolveThreadListRowStatus } from "../../state/threadStatus.ts";
import {
  focusApprovalAccess,
  focusQuestionAccess,
  type FocusThreadAccess,
} from "./focusApprovals.ts";

/** A running thread whose shell has not moved for this long reads as possibly stuck. */
export const FOCUS_STUCK_AFTER_MS = 20 * 60 * 1_000;

const PERSONAL_AGENT_REQUEST_THREAD_PREFIX = "personal-agent-req-";

export interface FocusEnvironment {
  readonly environmentId: EnvironmentId;
  /** The computer's name as the client shows it. */
  readonly name: string;
  /** Its shells are live. A disconnected computer's tasks are counted, never classified. */
  readonly connected: boolean;
}

/**
 * Why a task needs the user. Requests come from the asking thread (the task or a descendant);
 * the rest are about the task itself.
 */
export type FocusReason =
  | "approval"
  | "question"
  | "asyncQuestion"
  | "userOnlyInput"
  | "userAction"
  /** A request with no card in clients (a dynamic tool call): the user opens the thread. */
  | "openThread"
  | "plan"
  | "signIn"
  | "ownerReview"
  | "failed"
  | "stuck"
  | "rateLimited";

/** Shown, but neither blocks the task nor counts toward the badge. */
const UNCOUNTED_REASONS: ReadonlySet<FocusReason> = new Set(["asyncQuestion", "rateLimited"]);

/**
 * A task as plain data, so an unchanged Focus compares equal across shell pushes. A screen that
 * shows more of the thread reads its shell by `ref`.
 */
export interface FocusTask {
  readonly ref: ScopedThreadRef;
  readonly key: string;
  readonly title: string;
  readonly projectId: ProjectId;
}

export interface FocusAttention {
  readonly key: string;
  readonly task: FocusTask;
  /** The thread to answer: the task itself, or the subagent or delegated task that asks. */
  readonly asker: ScopedThreadRef;
  /** The task's title, then the asking descendant's ("parent › child") when it is one. */
  readonly titlePath: ReadonlyArray<string>;
  readonly reason: FocusReason;
  /** The asker's pending request, for request reasons. */
  readonly request: OrchestrationV2PendingRuntimeRequestSummary | null;
  /** Since when it waits, in epoch milliseconds. */
  readonly since: number;
  /** Counts toward the badge: it blocks the task and this account can answer it. */
  readonly counted: boolean;
}

export interface FocusCompleted {
  readonly task: FocusTask;
  readonly completedAt: number;
  /** The latest visible message, when the shell carries one. */
  readonly summary: string | null;
}

/** A finished task's conclusion: the last sentence of its latest message, on one line. */
export function focusLastSentence(text: string | null): string | null {
  if (text === null) return null;
  const lines = text
    .split("\n")
    .map((line) => line.replace(/^[\s>*#-]+/, "").trim())
    .filter((line) => line !== "");
  const line = lines.at(-1);
  if (line === undefined) return null;
  // "0.2 s" and "1.0.33" are not sentence ends; CJK stops need no space after them.
  const sentences = line
    .split(/(?<=[.!?])\s+|(?<=[。！？])\s*/)
    .filter((part) => part.trim() !== "");
  return sentences.at(-1)?.trim() ?? line;
}

export interface FocusRunningProject {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly projectTitle: string | null;
  readonly count: number;
}

export interface FocusOfflineEnvironment {
  readonly environmentId: EnvironmentId;
  readonly name: string;
  /** Tasks whose state is unknown while the computer is disconnected. */
  readonly taskCount: number;
}

export interface FocusClassification {
  /** Oldest wait first. */
  readonly attention: ReadonlyArray<FocusAttention>;
  /** Newest first. */
  readonly completed: ReadonlyArray<FocusCompleted>;
  readonly running: ReadonlyArray<FocusRunningProject>;
  readonly offline: ReadonlyArray<FocusOfflineEnvironment>;
  /** Every task Focus lists on a connected computer. */
  readonly tasks: ReadonlyArray<FocusTask>;
  /**
   * When Focus next changes without a new shell: a running task reads as stuck, or a snoozed one
   * wakes. A client sets a one-shot local timer for it and re-reads Focus then.
   */
  readonly nextDueAt: number | null;
}

export interface FocusClassifyInput {
  /** Every thread shell on every listed computer, top-level and nested. */
  readonly shells: ReadonlyArray<EnvironmentThreadShell>;
  readonly projects: ReadonlyArray<EnvironmentProject>;
  readonly environments: ReadonlyArray<FocusEnvironment>;
  /** A task's descendants that ask for something (`childThreadInputsAtom`). */
  readonly childInputs: (task: ScopedThreadRef) => ReadonlyArray<EnvironmentThreadShell>;
  readonly access: (thread: ScopedThreadRef) => FocusThreadAccess;
  readonly nowMs: number;
  /** Since when a running thread made no progress; defaults to its `updatedAt`. */
  readonly progressSince?: (thread: EnvironmentThreadShell) => number;
}

const projectKey = (environmentId: EnvironmentId, projectId: ProjectId) =>
  JSON.stringify([environmentId, projectId]);

const refOf = (shell: EnvironmentThreadShell): ScopedThreadRef => ({
  environmentId: shell.environmentId,
  threadId: shell.id,
});

const timeOf = (iso: string | null | undefined, fallback: number) => {
  const ms = iso == null ? Number.NaN : Date.parse(iso);
  return Number.isNaN(ms) ? fallback : ms;
};

function isExcluded(shell: EnvironmentThreadShell): boolean {
  if (shell.archivedAt !== null || shell.deletedAt !== null) return true;
  if (shell.settledOverride === "settled") return true;
  if (shell.fwaiGroupBot !== undefined) return true;
  return shell.id.startsWith(PERSONAL_AGENT_REQUEST_THREAD_PREFIX);
}

/** When a snoozed task wakes, or null when it is not snoozed out of Focus. */
function snoozedUntil(shell: EnvironmentThreadShell, now: string): number | null {
  // A usage limit snoozes its thread until the reset; Focus still shows that it waits.
  if (!effectiveSnoozed(shell, { now }) || threadLimitRecoveryOwnsSnooze(shell)) return null;
  return timeOf(shell.snoozedUntil, Number.POSITIVE_INFINITY);
}

function isTopLevel(shell: EnvironmentThreadShell, present: ReadonlySet<string>): boolean {
  if (!isListedThreadLineage(shell.lineage)) return false;
  // A task delegated from another computer lists under its parent while that one is here.
  return shell.delegatedFrom == null || !present.has(threadKey(shell.delegatedFrom));
}

function requestReason(request: OrchestrationV2PendingRuntimeRequestSummary): FocusReason {
  // A secret or link card, also when a collaborator's vault request arrives as a permission.
  if (request.userOnly === true) return "userOnlyInput";
  if (request.kind === "auth_refresh") return "signIn";
  if (request.kind === "dynamic_tool_call") return "openThread";
  if (request.kind !== "user_input") return "approval";
  return request.blocking === false ? "asyncQuestion" : "question";
}

function needsUserAction(shell: EnvironmentThreadShell): boolean {
  return (
    shell.source.pendingRuntimeRequest?.kind !== "user_input" &&
    shell.pendingBackgroundTasks.some((task) => task.needsUserAction === true)
  );
}

function isStuckCandidate(shell: EnvironmentThreadShell): boolean {
  return (
    shell.runtime?.status === "running" &&
    shell.blockedOnThreadWait !== true &&
    shell.remoteWorking !== true &&
    (shell.runningSubagentCount ?? 0) === 0 &&
    shell.pendingBackgroundTasks.length === 0
  );
}

export function classifyFocus(input: FocusClassifyInput): FocusClassification {
  const { nowMs } = input;
  const now = DateTime.formatIso(DateTime.makeUnsafe(nowMs));
  const environments = new Map(input.environments.map((env) => [env.environmentId, env]));
  const projectTitles = new Map(
    input.projects.map((project) => [projectKey(project.environmentId, project.id), project.title]),
  );
  const present = new Set(input.shells.map((shell) => threadKey(refOf(shell))));
  const attention: FocusAttention[] = [];
  const completed: FocusCompleted[] = [];
  const running = new Map<string, FocusRunningProject>();
  const offlineCounts = new Map<EnvironmentId, number>();
  const tasks: FocusTask[] = [];
  let nextDueAt: number | null = null;
  const due = (at: number) => {
    nextDueAt = nextDueAt === null ? at : Math.min(nextDueAt, at);
  };

  for (const shell of input.shells) {
    if (!isTopLevel(shell, present) || isExcluded(shell)) continue;
    const wakesAt = snoozedUntil(shell, now);
    if (wakesAt !== null) {
      if (Number.isFinite(wakesAt)) due(wakesAt);
      continue;
    }
    const environment = environments.get(shell.environmentId);
    const offline = environment === undefined || !environment.connected;
    const ref = refOf(shell);
    const task: FocusTask = {
      ref,
      key: threadKey(ref),
      title: shell.title,
      projectId: shell.projectId,
    };
    const items: FocusAttention[] = [];
    const add = (
      reason: FocusReason,
      since: number,
      asker: EnvironmentThreadShell = shell,
      request: OrchestrationV2PendingRuntimeRequestSummary | null = null,
    ) => {
      const askerRef = refOf(asker);
      const access = input.access(askerRef);
      const answerable =
        reason === "approval" && request !== null
          ? focusApprovalAccess(access, request.id).canRespond
          : reason === "question" || reason === "userOnlyInput"
            ? focusQuestionAccess(access)
            : access.canOperate;
      items.push({
        key: JSON.stringify([threadKey(askerRef), reason, request?.id ?? null]),
        task,
        asker: askerRef,
        titlePath: asker === shell ? [shell.title] : [shell.title, asker.title],
        reason,
        request,
        since,
        counted: answerable && !UNCOUNTED_REASONS.has(reason),
      });
    };
    const addAsks = (asker: EnvironmentThreadShell, questions: boolean) => {
      const request = asker.source.pendingRuntimeRequest;
      if (request !== null) {
        const reason = requestReason(request);
        const isQuestion = request.kind === "user_input";
        if (!isQuestion || questions) {
          add(reason, DateTime.toEpochMillis(request.createdAt), asker, request);
        }
      }
      if (needsUserAction(asker)) add("userAction", timeOf(asker.pendingUserInputAt, nowMs), asker);
    };

    addAsks(shell, true);
    // The shell rolls up what its descendants ask; a live coordinator answers their questions
    // itself, so a task without the flag has nothing below it for the user.
    if (shell.pendingSubagentRequest != null) {
      for (const child of input.childInputs(ref)) addAsks(child, true);
    }

    const working = isThreadWorking(shell);
    const ended = timeOf(shell.latestRun?.completedAt, timeOf(shell.updatedAt, nowMs));
    if (shell.interactionMode === "plan" && shell.hasActionableProposedPlan && !working) {
      add("plan", ended);
    }
    if ((shell.pendingGuestMessageCount ?? 0) > 0 || (shell.proposedShareCount ?? 0) > 0) {
      add("ownerReview", timeOf(shell.updatedAt, nowMs));
    }
    const status = resolveThreadListRowStatus(shell);
    if (status === "failed") add("failed", ended);
    else if (status === "limited") add("rateLimited", ended);
    if (!offline && items.length === 0 && isStuckCandidate(shell)) {
      const since = input.progressSince?.(shell) ?? timeOf(shell.updatedAt, nowMs);
      const dueAt = since + FOCUS_STUCK_AFTER_MS;
      if (dueAt <= nowMs) add("stuck", since);
      else due(dueAt);
    }

    const isRunning = working || shell.runtime?.status === "idle";
    const unseen = !isRunning && hasUnseenCompletion(shell);
    if (items.length === 0 && !isRunning && !unseen) continue;
    if (offline) {
      // Its last known state may be long gone: count it, never show it as waiting or running.
      offlineCounts.set(shell.environmentId, (offlineCounts.get(shell.environmentId) ?? 0) + 1);
      continue;
    }
    tasks.push(task);
    if (items.length > 0) {
      attention.push(...items);
    } else if (isRunning) {
      const key = projectKey(shell.environmentId, shell.projectId);
      const entry = running.get(key);
      running.set(key, {
        environmentId: shell.environmentId,
        projectId: shell.projectId,
        projectTitle: projectTitles.get(key) ?? null,
        count: (entry?.count ?? 0) + 1,
      });
    } else {
      completed.push({
        task,
        completedAt: ended,
        summary: shell.source.latestVisibleMessage?.text ?? null,
      });
    }
  }

  return {
    attention: attention.sort((a, b) => a.since - b.since || a.key.localeCompare(b.key)),
    completed: completed.sort(
      (a, b) => b.completedAt - a.completedAt || a.task.key.localeCompare(b.task.key),
    ),
    running: [...running.values()].sort(
      (a, b) => b.count - a.count || a.projectId.localeCompare(b.projectId),
    ),
    offline: [
      ...input.environments.flatMap((environment) =>
        environment.connected
          ? []
          : [
              {
                environmentId: environment.environmentId,
                name: environment.name,
                taskCount: offlineCounts.get(environment.environmentId) ?? 0,
              },
            ],
      ),
      // Shells of a computer the caller did not list still count, under their id.
      ...[...offlineCounts].flatMap(([environmentId, taskCount]) =>
        environments.has(environmentId) ? [] : [{ environmentId, name: environmentId, taskCount }],
      ),
    ],
    tasks,
    nextDueAt,
  };
}
