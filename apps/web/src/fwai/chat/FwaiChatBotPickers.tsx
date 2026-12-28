// fwai: the project and thread pickers of web's "Add AI" dialog: one environment's projects as
// the new-thread picker lists them, and its threads including older settled ones not loaded yet.
import { useWithoutAssistantGroups } from "../generalMode/generalModeSidebar";
import {
  CHAT_BOT_ADD_PICKER_COPY,
  chatBotGroupTarget,
  type ChatBotProjectChoice,
  chatBotProjectOrder,
  chatBotThreadChoice,
  chatBotThreadRowDetail,
  chatBotThreadOptions,
  chatBotThreadProjectTitle,
} from "@t3tools/client-runtime/state/chat";
import {
  groupIconFallbacks,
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
import { useMessages } from "gt-react";
import {
  ChevronDownIcon,
  FolderPlusIcon,
  MessageSquareIcon,
  MessageSquareOffIcon,
} from "lucide-react";
import { Atom } from "effect/reactivity";
import { useState } from "react";

import { useSortedProjectGroups } from "~/components/CommandPaletteLookups";
import { ProjectFavicon } from "~/components/ProjectFavicon";
import { Button } from "~/components/ui/button";
import {
  Combobox,
  ComboboxEmpty,
  ComboboxItem,
  ComboboxList,
  ComboboxPopup,
  ComboboxSearchInput,
  ComboboxTrigger,
} from "~/components/ui/combobox";
import { useScratchProject } from "~/hooks/useScratchProject";
import { useOlderSettledShelf, useOlderSettledShelfGrowth } from "~/state/olderSettledShelf";
import { useProjects, useVisibleThreadShells } from "~/state/entities";
import { useEnvironments } from "~/state/environments";
import { useThreadSearch } from "~/state/queries";
import { threadFamilies } from "~/state/threads";
import { textDirection } from "~/textDirection";

const NO_FAMILY_MOUNT = Atom.make(null).pipe(Atom.withLabel("chat-bot-pick-mount:empty"));

const NO_PROJECT = "no-project";
const ADD_PROJECT = "add-project";
// Rows per "Show more", one page of older settled threads.
const OLDER_STEP = 25;

/**
 * The environment's projects in the new-thread picker's order, pinned first, scratch apart. Each
 * group stands for the chosen project when it is one of its folders, else its default checkout.
 */
export function useChatBotProjects(
  environmentId: EnvironmentId,
  chosenProjectId: ProjectId | null,
) {
  const { environments } = useEnvironments();
  const groups = useWithoutAssistantGroups(
    useSortedProjectGroups(
      new Map(environments.map((environment) => [environment.environmentId, environment.label])),
    ),
  );
  const { scratchWorkspaceRootFor } = useScratchProject();
  const scratchRoot = scratchWorkspaceRootFor(environmentId);
  const projectIds = new Set<string>();
  const projects = chatBotProjectOrder(
    pickableProjectGroups(groups).flatMap((group) => {
      const members = group.memberProjects.filter(
        (project) =>
          project.environmentId === environmentId &&
          isPickableProjectMember(project) &&
          !isScratchProject(project, scratchRoot),
      );
      for (const member of members) projectIds.add(member.id);
      const target = chatBotGroupTarget(members, chosenProjectId);
      return target === undefined
        ? []
        : [{ project: target, group, pinned: group.pinned, title: group.displayName }];
    }),
  );
  return {
    projects,
    projectIds,
    firstProjectId: projects[0]?.project.id ?? null,
    scratchAvailable: scratchRoot !== null,
  };
}

function PickerTrigger(props: {
  readonly label: string;
  readonly muted?: boolean;
  readonly icon: React.ReactNode;
  readonly ariaLabel: string;
}) {
  return (
    <ComboboxTrigger
      aria-label={props.ariaLabel}
      render={<Button variant="outline" size="sm" />}
      className="w-full justify-between"
    >
      {props.icon}
      <span
        className={`min-w-0 flex-1 truncate text-left ${props.muted ? "text-muted-foreground" : ""}`}
        dir={textDirection(props.label)}
      >
        {props.label}
      </span>
      <ChevronDownIcon className="size-3.5 shrink-0 text-muted-foreground" />
    </ComboboxTrigger>
  );
}

export function ChatBotProjectPicker(props: {
  readonly available: ReturnType<typeof useChatBotProjects>;
  readonly value: ChatBotProjectChoice | null;
  readonly onChange: (choice: ChatBotProjectChoice) => void;
  readonly onAddProject: () => void;
  readonly ariaLabel: string;
  /** Its popup, owned by the dialog around it, whose Escape closes the popup first. */
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
}) {
  const m = useMessages();
  const { open } = props;
  const [query, setQuery] = useState("");
  const { projects, scratchAvailable } = props.available;
  const needle = query.trim().normalize("NFC").toLocaleLowerCase();
  const matching = projects.filter(
    (entry) =>
      needle.length === 0 || entry.title.normalize("NFC").toLocaleLowerCase().includes(needle),
  );
  const noProjectLabel = m(CHAT_BOT_ADD_PICKER_COPY.noProject);
  const showNoProject =
    scratchAvailable &&
    (needle.length === 0 || noProjectLabel.toLocaleLowerCase().includes(needle));
  const items = [
    ...(showNoProject ? [NO_PROJECT] : []),
    ...matching.map((entry) => entry.project.id as string),
    ADD_PROJECT,
  ];
  const value =
    props.value === null
      ? null
      : props.value.kind === "scratch"
        ? NO_PROJECT
        : props.value.projectId;
  const chosenId = props.value?.kind === "project" ? props.value.projectId : null;
  const chosen = projects.find((entry) => entry.project.id === chosenId);
  const label =
    props.value === null
      ? m(CHAT_BOT_ADD_PICKER_COPY.chooseProject)
      : props.value.kind === "scratch"
        ? noProjectLabel
        : (chosen?.title ?? m(CHAT_BOT_ADD_PICKER_COPY.loading));
  const close = () => {
    props.onOpenChange(false);
    setQuery("");
  };
  return (
    <Combobox
      items={items}
      filteredItems={items}
      filter={null}
      autoHighlight
      open={open}
      onOpenChange={(next) => (next ? props.onOpenChange(true) : close())}
      value={value}
      onValueChange={(next) => {
        close();
        if (next === null) return;
        if (next === ADD_PROJECT) props.onAddProject();
        else if (next === NO_PROJECT) props.onChange({ kind: "scratch" });
        else props.onChange({ kind: "project", projectId: next as ProjectId });
      }}
    >
      <PickerTrigger
        ariaLabel={props.ariaLabel}
        label={label}
        muted={props.value === null || (props.value.kind === "project" && chosen === undefined)}
        icon={
          chosen !== undefined ? (
            <ProjectFavicon
              project={chosen.project}
              fallbackProjects={groupIconFallbacks(chosen.group.memberProjects, chosen.group)}
              className="size-3.5 shrink-0"
            />
          ) : (
            <MessageSquareOffIcon className="size-3.5 shrink-0 text-muted-foreground" />
          )
        }
      />
      <ComboboxPopup align="start" side="bottom" className="w-80">
        <ComboboxSearchInput
          aria-label={m(CHAT_BOT_ADD_PICKER_COPY.searchProjects)}
          placeholder={m(CHAT_BOT_ADD_PICKER_COPY.searchProjects)}
          value={query}
          onChange={(event) => setQuery(event.target.value)}
        />
        <ComboboxEmpty>{m(CHAT_BOT_ADD_PICKER_COPY.noMatchingProjects)}</ComboboxEmpty>
        <ComboboxList scrollAreaClassName="max-h-72">
          {items.map((item, index) => {
            const entry = matching.find((candidate) => candidate.project.id === item);
            return (
              <ComboboxItem
                key={item}
                index={index}
                value={item}
                hideIndicator={item === ADD_PROJECT}
              >
                {item === NO_PROJECT ? (
                  <MessageSquareOffIcon className="size-4 shrink-0 text-muted-foreground" />
                ) : item === ADD_PROJECT ? (
                  <FolderPlusIcon className="size-4 shrink-0" />
                ) : entry !== undefined ? (
                  <ProjectFavicon
                    project={entry.project}
                    fallbackProjects={groupIconFallbacks(entry.group.memberProjects, entry.group)}
                    className="size-4 shrink-0"
                    defer
                  />
                ) : null}
                <span className="min-w-0 flex-1 truncate" dir={textDirection(entry?.title ?? "")}>
                  {item === NO_PROJECT
                    ? noProjectLabel
                    : item === ADD_PROJECT
                      ? m(CHAT_BOT_ADD_PICKER_COPY.addProject)
                      : entry?.title}
                </span>
              </ComboboxItem>
            );
          })}
        </ComboboxList>
      </ComboboxPopup>
    </Combobox>
  );
}

/**
 * One environment's threads an AI could work in, most recently used first. Searching reads older
 * settled threads the shell left out, and "Show more" loads them a page at a time.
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
  const shells = useVisibleThreadShells(input.active);
  useThreadSearch(input.active ? [input.environmentId] : [], input.query, { titlesOnly: true });
  const [olderTarget, setOlderTarget] = useState({ environmentId: input.environmentId, count: 0 });
  const target = olderTarget.environmentId === input.environmentId ? olderTarget.count : 0;
  const shelf = useOlderSettledShelf({
    scopes: [{ environmentId: input.environmentId, projectIds: null }],
    expanded: input.active && target > 0,
    visibleCount: target,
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
  return {
    all,
    listed:
      input.query.trim().length === 0
        ? all
        : chatBotThreadOptions(environmentShells, {
            environmentId: input.environmentId,
            boundThreadIds: input.boundThreadIds,
            query: input.query,
          }),
    chosen: chatBotThreadChoice(all, input.choice),
    // Searching reads older threads itself.
    more: input.query.trim().length === 0 && shelf.unloadedCount(environmentShells) > 0,
    loading: shelf.loading,
    failed,
    showMore: () => {
      if (failed) {
        shelf.retry();
        return;
      }
      setOlderTarget({
        environmentId: input.environmentId,
        count: loadedOlder.length + OLDER_STEP,
      });
    },
  };
}

export function ChatBotThreadPicker(props: {
  readonly environmentId: EnvironmentId;
  readonly threads: ReturnType<typeof useChatBotThreads>;
  readonly query: string;
  readonly onQueryChange: (query: string) => void;
  readonly onChange: (threadId: ThreadId) => void;
  readonly ariaLabel: string;
  /** Its popup, owned by the dialog around it, whose Escape closes the popup first. */
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly emptyText: string;
}) {
  const m = useMessages();
  const { open } = props;
  const { threads, query } = props;
  const projects = useProjects();
  const { scratchWorkspaceRootFor } = useScratchProject();
  const scratchRoot = scratchWorkspaceRootFor(props.environmentId);
  const projectTitle = (projectId: ProjectId) =>
    chatBotThreadProjectTitle(
      projects.find(
        (project) => project.environmentId === props.environmentId && project.id === projectId,
      ),
      scratchRoot,
      m,
    );
  const items = threads.listed.map((option) => option.thread.id as string);
  const untitled = m(CHAT_BOT_ADD_PICKER_COPY.untitled);
  const titleOf = (title: string) => title.trim() || untitled;
  const close = () => {
    props.onOpenChange(false);
    props.onQueryChange("");
  };
  if (threads.all.length === 0 && !threads.more) {
    return <span className="text-xs text-muted-foreground">{props.emptyText}</span>;
  }
  const chosen = threads.chosen;
  return (
    <Combobox
      items={items}
      filteredItems={items}
      filter={null}
      autoHighlight
      open={open}
      onOpenChange={(next) => (next ? props.onOpenChange(true) : close())}
      value={chosen?.id ?? null}
      onValueChange={(next) => {
        close();
        if (next !== null) props.onChange(next as ThreadId);
      }}
    >
      <PickerTrigger
        ariaLabel={props.ariaLabel}
        label={chosen === null ? m(CHAT_BOT_ADD_PICKER_COPY.chooseThread) : titleOf(chosen.title)}
        muted={chosen === null}
        icon={<MessageSquareIcon className="size-3.5 shrink-0 text-muted-foreground" />}
      />
      <ComboboxPopup align="start" side="bottom" className="w-96">
        <ComboboxSearchInput
          aria-label={m(CHAT_BOT_ADD_PICKER_COPY.searchThreads)}
          placeholder={m(CHAT_BOT_ADD_PICKER_COPY.searchThreads)}
          value={query}
          onChange={(event) => props.onQueryChange(event.target.value)}
        />
        <ComboboxEmpty>{m(CHAT_BOT_ADD_PICKER_COPY.noMatchingThreads)}</ComboboxEmpty>
        <ComboboxList scrollAreaClassName="max-h-80">
          {threads.listed.map(({ thread, blocked }, index) => (
            <ComboboxItem
              key={thread.id}
              index={index}
              value={thread.id}
              disabled={blocked !== null}
            >
              <span className="flex min-w-0 flex-1 flex-col">
                <span className="truncate" dir={textDirection(thread.title)}>
                  {titleOf(thread.title)}
                </span>
                <span className="truncate text-xs text-muted-foreground">
                  {chatBotThreadRowDetail(projectTitle(thread.projectId), blocked, m)}
                </span>
              </span>
            </ComboboxItem>
          ))}
        </ComboboxList>
        {threads.more || threads.failed ? (
          <div className="border-t px-1 py-1">
            <Button
              variant="ghost-muted"
              size="sm"
              className="w-full justify-center"
              disabled={threads.loading}
              onClick={threads.showMore}
            >
              {m(
                threads.loading
                  ? CHAT_BOT_ADD_PICKER_COPY.loading
                  : threads.failed
                    ? CHAT_BOT_ADD_PICKER_COPY.retry
                    : CHAT_BOT_ADD_PICKER_COPY.showMore,
              )}
            </Button>
          </div>
        ) : null}
      </ComboboxPopup>
    </Combobox>
  );
}
