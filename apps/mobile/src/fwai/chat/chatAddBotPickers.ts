// fwai: what the mobile "Add AI" sheet lists: one environment's projects as the new-task picker
// orders them, and its threads, including older settled ones the shell left out.
import { useWithoutAgentProjects } from "../personalAgent/agentProjects"; // fwai:
import {
  chatBotGroupTarget,
  chatBotProjectOrder,
  chatBotThreadChoice,
  chatBotThreadOptions,
  chatBotThreadProjectTitle,
} from "@t3tools/client-runtime/state/chat";
import {
  buildHomeProjectScopes,
  sortHomeProjectScopes,
} from "@t3tools/client-runtime/state/home-project-scopes";
import { availableScratchWorkspaceRoot } from "@t3tools/client-runtime/operations/projects";
import {
  isPickableProjectMember,
  pickableProjectGroups,
} from "@t3tools/client-runtime/state/project-grouping";
import { isScratchProject } from "@t3tools/client-runtime/state/projects";
import {
  type EnvironmentId,
  isOlderSettledThreadShell,
  type ProjectId,
  type ThreadId,
} from "@t3tools/contracts";
import { useAtomMount } from "@effect/atom-react";
import { useMessages } from "gt-react-native";
import { Atom } from "effect/reactivity";
import { useState } from "react";

import { filterProjectScopes } from "../../features/threads/new-task-project-selection";
import { useProjects, useServerConfigs, useVisibleThreadShells } from "../../state/entities";
import { useOlderSettledShelf, useOlderSettledShelfGrowth } from "../../state/olderSettledShelf";
import { useMobileProjectGroupingSettings } from "../../state/project-grouping";
import { useThreadSearch } from "../../state/queries";
import { threadFamilies } from "../../state/threads";
import { useRemoteConnectionStatus } from "../../state/use-remote-environment-registry";

const NO_FAMILY_MOUNT = Atom.make(null).pipe(Atom.withLabel("chat-bot-pick-mount:empty"));

// Thread rows the sheet shows at first and adds per "Show more", one page of older ones.
const THREAD_STEP = 25;

/**
 * The environment's projects as the new-task picker orders them, scratch apart. Each group stands
 * for the chosen project when it is one of its folders, else its default checkout.
 */
export function useChatBotProjects(
  environmentId: EnvironmentId,
  query: string,
  chosenProjectId: ProjectId | null,
) {
  const messages = useMessages();
  const projects = useWithoutAgentProjects(useProjects());
  const threads = useVisibleThreadShells();
  const serverConfigs = useServerConfigs();
  const { connectedEnvironments } = useRemoteConnectionStatus();
  const grouping = useMobileProjectGroupingSettings();
  const config = serverConfigs.get(environmentId);
  const scratchRoot = config?.scratchWorkspaceRoot ?? null;
  const allScopes = buildHomeProjectScopes(
    { projects, environmentId, projectGroupingMode: grouping.sidebarProjectGroupingMode },
    messages,
  );
  const projectIds = new Set<string>();
  const scopes = chatBotProjectOrder(
    pickableProjectGroups(
      sortHomeProjectScopes({
        scopes: allScopes,
        threads,
        pendingTasks: [],
        projectSortOrder: "updated_at",
      }),
    ).flatMap((scope) => {
      const members = scope.projects.filter(
        (project) => isPickableProjectMember(project) && !isScratchProject(project, scratchRoot),
      );
      for (const member of members) projectIds.add(member.id);
      const target = chatBotGroupTarget(members, chosenProjectId);
      return target === undefined ? [] : [{ ...scope, target }];
    }),
  );
  const listedKeys = new Set(filterProjectScopes(scopes, query).map((scope) => scope.key));
  const connection = connectedEnvironments.find(
    (environment) => environment.environmentId === environmentId,
  )?.connectionState;
  return {
    all: scopes,
    listed: scopes.filter((scope) => listedKeys.has(scope.key)),
    projectIds,
    firstProjectId: scopes[0]?.target.id ?? null,
    scratchAvailable: availableScratchWorkspaceRoot(connection, config) !== null,
    /** A thread's project as its row names it, archived and "No project" ones included. */
    threadProjectTitle: (projectId: ProjectId) => {
      const project = projects.find(
        (candidate) => candidate.environmentId === environmentId && candidate.id === projectId,
      );
      if (project === undefined || isScratchProject(project, scratchRoot)) {
        return chatBotThreadProjectTitle(project, scratchRoot, messages);
      }
      return (
        allScopes.find((scope) => scope.projects.some((member) => member.id === projectId))
          ?.title ?? chatBotThreadProjectTitle(project, scratchRoot, messages)
      );
    },
  };
}

/**
 * The environment's threads an AI could work in, most recently used first, a page at a time.
 * Searching reads older settled threads the shell left out; "Show more" lists more, loading
 * older ones once the local ones are all shown.
 */
export function useChatBotThreads(input: {
  readonly environmentId: EnvironmentId;
  readonly boundThreadIds: ReadonlySet<string>;
  readonly choice: ThreadId | null;
  readonly query: string;
  readonly active: boolean;
}) {
  // A thread chosen from search results stays listed once the search is cleared.
  useAtomMount(
    input.choice === null
      ? NO_FAMILY_MOUNT
      : threadFamilies.mountAtom(input.environmentId, input.choice, "chat-bot-pick"),
  );
  const shells = useVisibleThreadShells();
  useThreadSearch(input.active ? [input.environmentId] : [], input.query, { titlesOnly: true });
  const [paging, setPaging] = useState({
    environmentId: input.environmentId,
    shown: THREAD_STEP,
    older: 0,
  });
  const page =
    paging.environmentId === input.environmentId
      ? paging
      : { environmentId: input.environmentId, shown: THREAD_STEP, older: 0 };
  const shelf = useOlderSettledShelf({
    scopes: [{ environmentId: input.environmentId, projectIds: null }],
    expanded: input.active && page.older > 0,
    visibleCount: page.older,
  });
  const environmentShells = shells.filter((thread) => thread.environmentId === input.environmentId);
  const beforeMs = shelf.environments.get(input.environmentId)?.older?.beforeMs ?? null;
  const loadedOlder =
    beforeMs === null
      ? []
      : environmentShells.filter((thread) => isOlderSettledThreadShell(thread.source, beforeMs));
  const failed = useOlderSettledShelfGrowth(shelf, loadedOlder);
  const all = chatBotThreadOptions(environmentShells, {
    environmentId: input.environmentId,
    boundThreadIds: input.boundThreadIds,
    query: "",
  });
  const listed =
    input.query.trim().length === 0
      ? all
      : chatBotThreadOptions(environmentShells, {
          environmentId: input.environmentId,
          boundThreadIds: input.boundThreadIds,
          query: input.query,
        });
  const unloaded = shelf.unloadedCount(environmentShells);
  const chosen = chatBotThreadChoice(all, input.choice);
  const shown = listed.slice(0, page.shown);
  const chosenOption = listed.find((option) => option.thread === chosen);
  return {
    all,
    // A chosen thread past the shown rows (one picked from search) leads, so the choice stays seen.
    shown:
      chosenOption === undefined || shown.includes(chosenOption) ? shown : [chosenOption, ...shown],
    more: listed.length > page.shown || (input.query.trim().length === 0 && unloaded > 0),
    loading: shelf.loading,
    failed,
    chosen,
    showMore: () => {
      if (failed) {
        shelf.retry();
        return;
      }
      const shown = page.shown + THREAD_STEP;
      setPaging({
        environmentId: input.environmentId,
        shown,
        // Older rows load once the local ones run short of what is shown.
        older: all.length < shown ? loadedOlder.length + (shown - all.length) : page.older,
      });
    },
  };
}
