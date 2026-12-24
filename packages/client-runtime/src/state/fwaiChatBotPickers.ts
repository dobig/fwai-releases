// fwai: what the "Add AI" sheets offer on web and mobile: an environment's threads an AI could
// work in (a shared or already bound one greyed with its reason) and its projects.
import {
  type EnvironmentId,
  type FwaiChatBotCandidateLineage,
  fwaiChatBotThreadBlocker,
  type ProjectId,
} from "@t3tools/contracts";
import { threadRecentUse } from "@t3tools/shared/paletteSearch";
import { mSource, msg } from "gt-i18n";
import type { M } from "gt-i18n";

import type { EnvironmentProject } from "./models.ts";
import { SCRATCH_PROJECT_TITLE, selectGroupDefaultProject } from "./projectGrouping.ts";
import { isScratchProject } from "./projects.ts";
import {
  threadSearchRecency,
  threadTitleMatchesQuery,
  type ThreadSearchShell,
} from "./threadSearch.ts";

/** A thread as the environment's shell lists it, enough to tell if it may become a group AI. */
export interface ChatBotCandidateThread {
  readonly id: string;
  readonly archivedAt?: unknown;
  readonly deletedAt?: unknown;
  readonly lineage: FwaiChatBotCandidateLineage;
  readonly delegatedFrom?: unknown;
  readonly shareCount?: number | undefined;
}

/** Why a listed thread cannot be chosen; the environment refuses it the same way. */
export type ChatBotThreadBlock = "thread_shared" | "thread_bound";

export interface ChatBotThreadOption<T> {
  readonly thread: T;
  readonly blocked: ChatBotThreadBlock | null;
}

/**
 * The threads of one environment the add sheets list for an existing-thread AI, most recently
 * used first. Shared threads and threads already a group's AI show greyed; archived, deleted,
 * subagent, side chat, workflow step, delegated and personal agent threads are left out.
 */
export function chatBotThreadOptions<T extends ChatBotCandidateThread & ThreadSearchShell>(
  threads: ReadonlyArray<T>,
  input: {
    readonly environmentId: EnvironmentId;
    readonly boundThreadIds: ReadonlySet<string>;
    readonly query: string;
  },
): ReadonlyArray<ChatBotThreadOption<T>> {
  const options: Array<ChatBotThreadOption<T> & { readonly usedAt: number }> = [];
  for (const thread of threads) {
    if (thread.environmentId !== input.environmentId || thread.deletedAt != null) continue;
    const blocker = fwaiChatBotThreadBlocker({
      id: thread.id,
      archived: thread.archivedAt != null,
      lineage: thread.lineage,
      delegatedFrom: thread.delegatedFrom,
      liveShareCount: thread.shareCount ?? 0,
    });
    if (blocker !== null && blocker !== "thread_shared") continue;
    if (!threadTitleMatchesQuery(thread.title, input.query)) continue;
    options.push({
      thread,
      blocked: input.boundThreadIds.has(thread.id) ? "thread_bound" : blocker,
      usedAt: threadRecentUse(threadSearchRecency(thread)),
    });
  }
  return options
    .sort(
      (left, right) => right.usedAt - left.usedAt || left.thread.id.localeCompare(right.thread.id),
    )
    .map(({ thread, blocked }) => ({ thread, blocked }));
}

/** The chosen thread while it can still be chosen, else the first that can; null when none. */
export function chatBotThreadChoice<T extends { readonly id: string }>(
  options: ReadonlyArray<ChatBotThreadOption<T>>,
  choice: string | null,
): T | null {
  const chosen = options.find((option) => option.thread.id === choice && option.blocked === null);
  return (chosen ?? options.find((option) => option.blocked === null))?.thread ?? null;
}

/** Pinned projects first, each part in the order given. */
export function chatBotProjectOrder<T extends { readonly pinned: boolean }>(
  projects: ReadonlyArray<T>,
): ReadonlyArray<T> {
  return [
    ...projects.filter((project) => project.pinned),
    ...projects.filter((project) => !project.pinned),
  ];
}

/**
 * The project a group's row stands for: the chosen one when it is a member (a second folder of
 * the same repository, say), else the group's default checkout.
 */
export function chatBotGroupTarget<
  P extends Pick<EnvironmentProject, "id" | "workspaceRoot" | "repositoryIdentity">,
>(members: ReadonlyArray<P>, chosenProjectId: string | null): P | undefined {
  return (
    members.find((member) => member.id === chosenProjectId) ?? selectGroupDefaultProject(members)
  );
}

/** What a new AI thread starts in: a project, or no project (the environment's scratch folder). */
export type ChatBotProjectChoice =
  | { readonly kind: "project"; readonly projectId: ProjectId }
  | { readonly kind: "scratch" };

/**
 * The choice to bind with: the user's while it is still offered, else the first project. A project
 * just handed back from "Add project" is kept until it reaches this client.
 */
export function resolveChatBotProjectChoice(
  choice: ChatBotProjectChoice | null,
  available: {
    readonly projectIds: ReadonlySet<string>;
    readonly firstProjectId: ProjectId | null;
    readonly scratchAvailable: boolean;
  },
  handedBackProjectId: ProjectId | null,
): ChatBotProjectChoice | null {
  if (
    choice?.kind === "project" &&
    (available.projectIds.has(choice.projectId) || choice.projectId === handedBackProjectId)
  ) {
    return choice;
  }
  if (choice?.kind === "scratch" && available.scratchAvailable) return choice;
  if (available.firstProjectId !== null) {
    return { kind: "project", projectId: available.firstProjectId };
  }
  return available.scratchAvailable ? { kind: "scratch" } : null;
}

export const CHAT_BOT_ADD_PICKER_COPY = {
  noProject: msg({ context: "option, a new thread that belongs to no project" })`No project`,
  addProject: msg({ context: "option, add a project to this environment" })`Add project`,
  searchProjects: msg("Search projects"),
  searchThreads: msg("Search threads, including older ones"),
  noMatchingProjects: msg("No matching projects"),
  noMatchingThreads: msg("No matching threads"),
  showMore: msg({ context: "button, list older threads" })`Show more`,
  loading: msg("Loading…"),
  retry: msg({ context: "button, load older threads again" })`Retry`,
  chooseProject: msg({ context: "placeholder, no project chosen yet" })`Choose a project`,
  chooseThread: msg({ context: "placeholder, no thread chosen yet" })`Choose a thread`,
  untitled: msg("Untitled thread"),
};

/** The short reason a greyed thread shows in the list. */
function chatBotThreadBlockText(block: ChatBotThreadBlock, resolve: M = mSource): string {
  return block === "thread_shared"
    ? resolve(msg({ context: "reason a thread cannot become a group AI" })`Shared`)
    : resolve(
        msg({ context: "reason a thread cannot become a group AI" })`Already an AI in this group`,
      );
}

/** A thread's project as its row names it: the scratch folder as "No project", unknown as "". */
export function chatBotThreadProjectTitle(
  project:
    | Pick<EnvironmentProject, "title" | "workspaceRoot" | "isScratch" | "hasCustomTitle">
    | undefined,
  scratchRoot: string | null,
  resolve: M = mSource,
): string {
  if (project === undefined) return "";
  if (
    isScratchProject(project, scratchRoot) &&
    (project.hasCustomTitle !== true || project.title === SCRATCH_PROJECT_TITLE)
  ) {
    return resolve(CHAT_BOT_ADD_PICKER_COPY.noProject);
  }
  return project.title.trim();
}

/** The line under a thread row: its project and why it is greyed, the parts that are known. */
export function chatBotThreadRowDetail(
  projectTitle: string,
  block: ChatBotThreadBlock | null,
  resolve: M = mSource,
): string {
  return [projectTitle, block === null ? "" : chatBotThreadBlockText(block, resolve)]
    .filter((part) => part.length > 0)
    .join(" · ");
}
