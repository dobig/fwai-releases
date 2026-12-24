// fwai: the Agent tab beside Threads and Messages (dobig/fwai_code#757), for web, desktop and
// mobile. Which threads belong to it, the tasks its sidebar lists, the toggle's badge and whether a
// launch opens it. Shells come from the existing push and reconnect catch-up; nothing here polls.
import {
  isListedThreadLineage,
  isProviderNativeSubagentThread,
  type EnvironmentId,
  type ScopedThreadRef,
  type ThreadId,
} from "@t3tools/contracts";

import { threadKey } from "../../state/entities.ts";
import type { EnvironmentThreadShell } from "../../state/models.ts";
import { resolveThreadListRowStatus, type ThreadListStatus } from "../../state/threadStatus.ts";

type LineageShell = Pick<
  EnvironmentThreadShell,
  "environmentId" | "id" | "lineage" | "delegatedFrom"
>;

/**
 * The thread a thread works for: a subagent's or side chat's parent in its own environment, or
 * the thread that delegated it from another one. Listed threads and forks have none.
 */
function parentOf(thread: LineageShell): ScopedThreadRef | null {
  if (!isListedThreadLineage(thread.lineage)) {
    const parentThreadId = thread.lineage.parentThreadId;
    return parentThreadId === null
      ? null
      : { environmentId: thread.environmentId, threadId: parentThreadId };
  }
  return thread.delegatedFrom == null
    ? null
    : {
        environmentId: thread.delegatedFrom.environmentId,
        threadId: thread.delegatedFrom.threadId,
      };
}

function childrenByParent<T extends LineageShell>(
  shells: ReadonlyArray<T>,
): ReadonlyMap<string, ReadonlyArray<T>> {
  const children = new Map<string, T[]>();
  for (const shell of shells) {
    const parent = parentOf(shell);
    if (parent === null) continue;
    const key = threadKey(parent);
    const siblings = children.get(key);
    if (siblings === undefined) children.set(key, [shell]);
    else siblings.push(shell);
  }
  return children;
}

const shellKey = (shell: Pick<LineageShell, "environmentId" | "id">) =>
  threadKey({ environmentId: shell.environmentId, threadId: shell.id });

/**
 * The agent's window and every thread working for it, at any depth and in any project or
 * environment. Opening one of them keeps the Agent tab selected.
 */
export function agentTabThreadKeys(
  agent: ScopedThreadRef | null,
  shells: ReadonlyArray<LineageShell>,
): ReadonlySet<string> {
  if (agent === null) return new Set();
  const children = childrenByParent(shells);
  const keys = new Set([threadKey(agent)]);
  const pending = [threadKey(agent)];
  for (let key = pending.pop(); key !== undefined; key = pending.pop()) {
    for (const child of children.get(key) ?? []) {
      const childKey = shellKey(child);
      if (keys.has(childKey)) continue;
      keys.add(childKey);
      pending.push(childKey);
    }
  }
  return keys;
}

/**
 * The tasks the agent's window started: its delegated tasks, not its side chats or the
 * subagents its provider runs inside a turn. Archived and deleted tasks drop out.
 */
export function agentDirectTasks<T extends EnvironmentThreadShell>(
  agent: ScopedThreadRef | null,
  shells: ReadonlyArray<T>,
): ReadonlyArray<T> {
  if (agent === null) return [];
  return (childrenByParent(shells).get(threadKey(agent)) ?? []).filter(
    (shell) =>
      shell.lineage.sideChat !== true &&
      !isProviderNativeSubagentThread({
        lineage: shell.lineage,
        creationSource: shell.source.creationSource,
      }) &&
      shell.archivedAt === null &&
      shell.deletedAt === null,
  );
}

/** A confirm card waiting in an environment (`fwaiConfirmCards.cards`), as the Agent tab reads it. */
export interface AgentConfirmCard {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  /** A group bot's request: it waits in the group, not on the agent. */
  readonly deliveryId?: string | undefined;
}

export interface AgentConfirmCardWaits {
  /** Threads under the window, at any depth, that hold a card. */
  readonly holders: ReadonlySet<string>;
  /** The window's own tasks whose subtree (themselves included) holds a card. */
  readonly tasks: ReadonlySet<string>;
}

/**
 * Who waits on a confirm card under the window. A thread that waits only on a card has no
 * pending request on its shell, so its status alone would read running or done.
 */
export function agentConfirmCardWaits(
  agent: ScopedThreadRef | null,
  shells: ReadonlyArray<LineageShell & Pick<EnvironmentThreadShell, "archivedAt" | "deletedAt">>,
  cards: ReadonlyArray<AgentConfirmCard>,
): AgentConfirmCardWaits {
  const holders = new Set<string>();
  const tasks = new Set<string>();
  if (agent === null || cards.length === 0) return { holders, tasks };
  const agentKey = threadKey(agent);
  const family = agentTabThreadKeys(agent, shells);
  const byKey = new Map(shells.map((shell) => [shellKey(shell), shell] as const));
  for (const card of cards) {
    if (card.deliveryId !== undefined) continue;
    const key = threadKey({ environmentId: card.environmentId, threadId: card.threadId });
    const holder = byKey.get(key);
    if (key === agentKey || !family.has(key) || holder === undefined) continue;
    if (holder.archivedAt !== null || holder.deletedAt !== null) continue;
    holders.add(key);
    const seen = new Set<string>();
    for (let shell: LineageShell | undefined = holder; shell !== undefined;) {
      const ownKey = shellKey(shell);
      if (seen.has(ownKey)) break;
      seen.add(ownKey);
      const parent = parentOf(shell);
      if (parent === null) break;
      const parentKey = threadKey(parent);
      if (parentKey === agentKey) {
        tasks.add(ownKey);
        break;
      }
      shell = byKey.get(parentKey);
    }
  }
  return { holders, tasks };
}

export type AgentTaskGroup = "waiting" | "running" | "done";

const WAITING: ReadonlySet<ThreadListStatus> = new Set(["approval", "input", "action", "request"]);
const RUNNING: ReadonlySet<ThreadListStatus> = new Set([
  "preparing",
  "working",
  "waiting",
  "connecting",
  "reconnecting",
  "offline",
]);

/** A task's own request rolls up its subtasks' (`pendingSubagentRequest`), so it waits too. */
function agentTaskGroup(status: ThreadListStatus): AgentTaskGroup {
  if (WAITING.has(status)) return "waiting";
  return RUNNING.has(status) ? "running" : "done";
}

export interface AgentTaskItem {
  readonly key: string;
  readonly ref: ScopedThreadRef;
  readonly title: string;
  /** The project it runs in, which need not be the agent's own. */
  readonly projectTitle: string | null;
  readonly status: ThreadListStatus;
  /** Its environment is not connected now: the row is what this client last saw. */
  readonly offline: boolean;
  readonly at: string;
}

export interface AgentTaskGroups<R> {
  /** Colleague requests first, then tasks that need the user. */
  readonly waiting: ReadonlyArray<{ readonly kind: "request"; readonly request: R } | AgentTaskRow>;
  readonly running: ReadonlyArray<AgentTaskRow>;
  readonly done: ReadonlyArray<AgentTaskRow>;
}

export type AgentTaskRow = { readonly kind: "task" } & AgentTaskItem;

/** How many finished tasks the sidebar keeps. */
const AGENT_RECENT_DONE_LIMIT = 10;

/** When it finished, or when its run started: never a streaming tick, so rows hold still. */
function agentTaskTime(task: EnvironmentThreadShell, group: AgentTaskGroup): string {
  const run = task.latestRun;
  if (group === "done") return run?.completedAt ?? task.updatedAt;
  return run?.startedAt ?? run?.requestedAt ?? task.createdAt;
}

const newestFirst = (left: { readonly at: string }, right: { readonly at: string }) =>
  right.at.localeCompare(left.at);

export function groupAgentTasks<R extends { readonly createdAt: string }>(input: {
  readonly tasks: ReadonlyArray<EnvironmentThreadShell>;
  /** Colleague requests waiting for the owner (`requestsAwaitingDecision`). */
  readonly requests: ReadonlyArray<R>;
  readonly connected: ReadonlySet<EnvironmentId>;
  /** Tasks whose subtree holds a confirm card (`agentConfirmCardWaits(...).tasks`). */
  readonly cardTasks?: ReadonlySet<string>;
  readonly projectTitle?: (task: EnvironmentThreadShell) => string | null;
  readonly doneLimit?: number;
}): AgentTaskGroups<R> {
  const waiting: AgentTaskRow[] = [];
  const running: AgentTaskRow[] = [];
  const done: AgentTaskRow[] = [];
  for (const task of input.tasks) {
    // An approval comes first among a thread's requests; a card is one.
    const status = input.cardTasks?.has(shellKey(task))
      ? "approval"
      : resolveThreadListRowStatus(task);
    const group = agentTaskGroup(status);
    const row: AgentTaskRow = {
      kind: "task",
      key: shellKey(task),
      ref: { environmentId: task.environmentId, threadId: task.id },
      title: task.title,
      projectTitle: input.projectTitle?.(task) ?? null,
      status,
      offline: !input.connected.has(task.environmentId),
      at: agentTaskTime(task, group),
    };
    (group === "waiting" ? waiting : group === "running" ? running : done).push(row);
  }
  const requests = [...input.requests]
    .sort((left, right) => right.createdAt.localeCompare(left.createdAt))
    .map((request) => ({ kind: "request" as const, request }));
  return {
    waiting: [...requests, ...waiting.sort(newestFirst)],
    running: running.sort(newestFirst),
    done: done.sort(newestFirst).slice(0, input.doneLimit ?? AGENT_RECENT_DONE_LIMIT),
  };
}

/**
 * What waits for the user: colleague requests, and each task (at any depth) asking for an
 * approval, a confirm card or an answer, once however many sources name it. Finished tasks
 * never count.
 */
export function agentBadgeCount(input: {
  readonly requests: ReadonlyArray<{ readonly id: string }>;
  readonly askingThreads: ReadonlyArray<Pick<LineageShell, "environmentId" | "id">>;
  /** Keys of threads waiting on a confirm card (`agentConfirmCardWaits(...).holders`). */
  readonly cardHolders?: ReadonlySet<string>;
}): number {
  return (
    new Set(input.requests.map((request) => request.id)).size +
    new Set([...input.askingThreads.map(shellKey), ...(input.cardHolders ?? [])]).size
  );
}

export type AgentTabSide = "agent" | "threads" | "messages";

/**
 * The toggle's tabs: Agent for any signed-in account, whether or not the agent is on, and
 * Messages while messages are on. A single tab is no toggle.
 */
export function agentTabToggleSides(input: {
  readonly signedIn: boolean;
  readonly messagesEnabled: boolean;
}): ReadonlyArray<AgentTabSide> {
  const sides: AgentTabSide[] = [];
  if (input.signedIn) sides.push("agent");
  sides.push("threads");
  if (input.messagesEnabled) sides.push("messages");
  return sides.length > 1 ? sides : [];
}

export type AgentHomeDecision = "wait" | "agent" | "threads";

/**
 * Where a launch at `/` goes with "Use Agent as home page". Anything short of a running agent,
 * including a failed or overdue read, opens Threads as before.
 */
export function agentHomeDecision(input: {
  readonly enabled: boolean;
  /** This launch opened `/` and nothing has settled it yet. */
  readonly indexLaunch: boolean;
  readonly account: "loading" | "signedIn" | "signedOut";
  readonly agentState: {
    readonly agent: unknown;
    readonly loaded: boolean;
    readonly failed: boolean;
  };
  readonly timedOut: boolean;
}): AgentHomeDecision {
  if (!input.enabled || !input.indexLaunch || input.account === "signedOut") return "threads";
  if (input.account === "signedIn" && input.agentState.agent != null) return "agent";
  if (input.agentState.failed || (input.account === "signedIn" && input.agentState.loaded)) {
    return "threads";
  }
  return input.timedOut ? "threads" : "wait";
}

/**
 * The launch's first location, and whether it is still the one a home page may replace. The
 * first move anywhere else, or a home decision, settles it, so later visits to `/` (picking
 * Threads) stay on Threads. Until the app leaves `/`, a decision to open the agent still holds
 * the launch, so another startup navigation from `/` must not replace it.
 */
export function createAgentHomeLaunch(launchPathname: string | null) {
  let pending = launchPathname === "/";
  let openingAgent = false;
  return {
    pending: () => pending,
    /** The launch stays the home page's: undecided, or on its way to the agent. */
    held: () => pending || openingAgent,
    settle: (decision: "agent" | "threads") => {
      pending = false;
      openingAgent = decision === "agent";
    },
    /** A location the app moved to; anything but `/` ends the launch. */
    visited: (pathname: string) => {
      if (pathname === "/") return;
      pending = false;
      openingAgent = false;
    },
  };
}
