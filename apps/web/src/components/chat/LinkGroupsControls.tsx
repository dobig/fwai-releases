import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  activeLinkTask,
  linkGroupsForThread,
  linkTaskDisplayStatus,
  type LinkTaskDisplayStatus,
} from "@t3tools/client-runtime/state/link-groups";
import {
  isAtomCommandInterrupted,
  settlePromise,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  type EnvironmentId,
  LINK_MAX_MEMBERS,
  type LinkGroup,
  type LinkMember,
  type LinkTaskRecord,
  type OrchestrationV2Run,
  type OrchestrationV2Subagent,
  type RunId,
  type ScopedThreadRef,
  type ThreadId,
} from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { Link2Icon, MoreHorizontalIcon, PlusIcon } from "lucide-react";
import { useState } from "react";

import { cn } from "~/lib/utils";
import { useProjectTitle } from "~/fwai/generalMode/assistantProject";
import { useAssistantThreadTitle } from "~/fwai/generalMode/assistantThread";
import { failureCopy } from "~/fwai/knownCopy";
import type { MessageResolver } from "~/i18n/messages";
import { readLocalApi } from "~/localApi";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { useQuietThreadShell } from "~/state/entities";
import { useEnvironmentQuery } from "~/state/query";
import { serverEnvironment } from "~/state/server";
import { sharedThreads } from "~/state/sharing";
import { environmentThreadDetails } from "~/state/threads";
import { useAtomCommand } from "~/state/use-atom-command";
import { buildThreadRouteParams } from "~/threadRoutes";
import { Badge } from "../ui/badge";
import { Button, InlineButton } from "../ui/button";
import {
  Dialog,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Menu, MenuGroup, MenuGroupLabel, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { toastManager } from "../ui/toast";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { isLiveLinkRun, linkPeerThreadIds } from "@t3tools/client-runtime/link-groups";
import { T, Var, msg, part, plural, useGT, useMessages } from "gt-react";
import { openLinkChainDialog, openLinkThreadsDialog } from "./linkGroupsDialogState";
import { ThreadDetailsControl } from "./ThreadDetailsControl";
import { ThreadDetailsSection } from "./ThreadDetailsSection";
import { WorkLogRow } from "./WorkLog";
import { THREAD_DETAILS_PANEL_ICON_CLASS } from "./threadDetailsPanelStyles";

function useLinkGroupsSnapshot(environmentId: EnvironmentId) {
  return useEnvironmentQuery(serverEnvironment.linkGroupsLive({ environmentId, input: {} })).data;
}

function useThreadTitle(
  environmentId: EnvironmentId,
  threadId: ThreadId | null,
  /** What the group recorded for a member in another environment, which may not be connected. */
  fallback?: string,
): string {
  const gt = useGT();
  const shell = useQuietThreadShell(
    threadId === null ? null : scopeThreadRef(environmentId, threadId),
  );
  return shell?.title.trim() || fallback?.trim() || gt`Unknown thread`;
}

const memberKey = (member: Pick<LinkMember, "environmentId" | "threadId">) =>
  `${member.environmentId}:${member.threadId}`;

const isSelf = (member: LinkMember, environmentId: EnvironmentId, threadId: ThreadId) =>
  member.environmentId === environmentId && member.threadId === threadId;

/** Where a member runs, for one in another environment: its owner, or "Another environment". */
function remoteMemberLabel(
  member: LinkMember,
  environmentId: EnvironmentId,
  m: MessageResolver,
): string | null {
  if (member.environmentId === environmentId) return null;
  return member.owner === undefined ? m(msg("Another environment")) : member.owner;
}

/** `environmentId` only for a member in another environment, as the link commands expect. */
const memberTarget = (member: LinkMember, environmentId: EnvironmentId) => ({
  threadId: member.threadId,
  ...(member.environmentId === environmentId ? {} : { environmentId: member.environmentId }),
});

/**
 * Opens a member's thread. A colleague's thread is opened through their share, which connects
 * to their environment; one of my own environments is already connected.
 */
function useOpenLinkMember() {
  const m = useMessages();
  const gt = useGT();
  const navigate = useNavigate();
  const openShared = useAtomCommand(sharedThreads.open, { reportFailure: false });
  return async (member: LinkMember) => {
    const shared = appAtomRegistry
      .get(sharedThreads.stateValueAtom)
      .threads.some(
        (thread) =>
          thread.environmentId === member.environmentId && thread.threadId === member.threadId,
      );
    if (shared) {
      const result = await openShared({
        environmentId: member.environmentId,
        label:
          member.owner === undefined
            ? // oxlint-disable-next-line t3code/no-untranslated-copy -- saved as the connection's name
              "A colleague's environment"
            : // oxlint-disable-next-line t3code/no-untranslated-copy -- saved as the connection's name
              `${member.owner}'s environment`,
      });
      if (result._tag === "Failure") {
        if (isAtomCommandInterrupted(result)) return;
        const error = squashAtomCommandFailure(result);
        toastManager.add({
          type: "error",
          title: gt`Could not open the linked thread`,
          description: failureCopy(error, m, gt`Try again.`),
        });
        return;
      }
    }
    await navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(scopeThreadRef(member.environmentId, member.threadId)),
    });
  };
}

/** Header chip for a thread in at least one link group; its menu opens the other members. */
export function LinkGroupsHeaderChip({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  const gt = useGT();
  const m = useMessages();
  const openMember = useOpenLinkMember();
  const snapshot = useLinkGroupsSnapshot(threadRef.environmentId);
  const groups = linkGroupsForThread(snapshot, threadRef.threadId);
  if (groups.length === 0) return null;
  const peerCount = linkPeerThreadIds(snapshot, threadRef.threadId).length;
  return (
    <Menu>
      <MenuTrigger
        render={
          <Button
            size="xs"
            variant="ghost-muted"
            aria-label={gt`${plural(
              { count: peerCount },
              {
                one: part`Linked with ${{ count: peerCount }} thread`,
                other: part`Linked with ${{ count: peerCount }} threads`,
              },
            )}`}
          />
        }
      >
        <Link2Icon aria-hidden />
        <span className="@max-md:sr-only">
          <T context="this thread is linked with others">Linked</T>
          {" · "}
        </span>
        {peerCount}
      </MenuTrigger>
      <MenuPopup align="end" className="min-w-60 max-w-(--available-width)">
        {groups.map((group) => (
          <MenuGroup key={group.linkId}>
            <MenuGroupLabel>
              {group.name}
              {group.status === "paused"
                ? ` · ${gt({ context: "a group of linked threads is paused" })`Paused`}`
                : ""}
            </MenuGroupLabel>
            {group.members
              .filter((member) => !isSelf(member, threadRef.environmentId, threadRef.threadId))
              .map((member) => (
                <LinkMemberMenuItem
                  key={memberKey(member)}
                  member={member}
                  location={remoteMemberLabel(member, threadRef.environmentId, m)}
                  onOpen={() => void openMember(member)}
                />
              ))}
          </MenuGroup>
        ))}
      </MenuPopup>
    </Menu>
  );
}

function LinkMemberMenuItem({
  member,
  location,
  onOpen,
}: {
  readonly member: LinkMember;
  readonly location: string | null;
  readonly onOpen: () => void;
}) {
  const title = useThreadTitle(member.environmentId, member.threadId, member.title);
  const detail = [location, member.purpose].filter((part) => part !== null && part !== "");
  return (
    <MenuItem onClick={onOpen}>
      <span className="flex min-w-0 flex-col">
        <span className="truncate">{title}</span>
        {detail.length === 0 ? null : (
          <span className="truncate text-muted-foreground text-xs">{detail.join(" · ")}</span>
        )}
      </span>
    </MenuItem>
  );
}

interface PurposeEdit {
  readonly linkId: LinkGroup["linkId"];
  readonly member: { readonly threadId: ThreadId; readonly environmentId?: EnvironmentId };
  /** Null for the open thread. */
  readonly title: string | null;
  readonly purpose: string;
}

/** The thread's link groups in its details panel, with every way to change or leave them. */
export function ThreadLinkGroupsSection({
  environmentId,
  threadId,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}) {
  const gt = useGT();
  const snapshot = useLinkGroupsSnapshot(environmentId);
  const canCreate = useAtomValue(serverEnvironment.createLinkGroup.permissionAtom(environmentId));
  const canEdit = useAtomValue(serverEnvironment.setLinkMember.permissionAtom(environmentId));
  const setLinkMember = useAtomCommand(serverEnvironment.setLinkMember, "set link purpose");
  const removeLinkMember = useAtomCommand(serverEnvironment.removeLinkMember, "remove link member");
  const pauseLinkGroup = useAtomCommand(serverEnvironment.pauseLinkGroup, "pause link group");
  const resumeLinkGroup = useAtomCommand(serverEnvironment.resumeLinkGroup, "resume link group");
  const endLinkGroup = useAtomCommand(serverEnvironment.endLinkGroup, "dissolve link group");
  const m = useMessages();
  const openMember = useOpenLinkMember();
  const [busyLinkId, setBusyLinkId] = useState<string | null>(null);
  const [editing, setEditing] = useState<PurposeEdit | null>(null);
  const groups = linkGroupsForThread(snapshot, threadId);
  if (groups.length === 0) return null;

  const run = async (linkId: string, action: () => Promise<unknown>) => {
    if (busyLinkId !== null) return;
    setBusyLinkId(linkId);
    await action();
    setBusyLinkId(null);
  };
  const dissolve = async (group: LinkGroup) => {
    const api = readLocalApi();
    if (!api) return;
    const confirmed = await settlePromise(() =>
      api.dialogs.confirm(
        [
          gt`Dissolve "${{ group: group.name }}"?`,
          gt`Its agents can no longer assign each other tasks. Past tasks keep their history.`,
        ].join("\n"),
        { variant: "destructive" },
      ),
    );
    if (confirmed._tag === "Failure" || !confirmed.value) return;
    await run(group.linkId, () => endLinkGroup({ environmentId, input: { linkId: group.linkId } }));
  };
  const savePurpose = async (edit: PurposeEdit, purpose: string) => {
    setEditing(null);
    await run(edit.linkId, () =>
      setLinkMember({
        environmentId,
        input: { linkId: edit.linkId, ...edit.member, purpose: purpose.trim() },
      }),
    );
  };

  return (
    <ThreadDetailsSection
      headingId="thread-details-links-heading"
      title={gt({ context: "this thread is linked with others" })`Linked`}
      data-thread-link-groups-panel
      actions={
        canCreate ? (
          <Tooltip>
            <TooltipTrigger
              render={
                <ThreadDetailsControl
                  size="icon-xs"
                  variant="ghost"
                  part="icon"
                  aria-label={gt`Link with…`}
                  onClick={() => openLinkThreadsDialog(scopeThreadRef(environmentId, threadId))}
                />
              }
            >
              <PlusIcon className="size-3.5" />
            </TooltipTrigger>
            <TooltipPopup>
              <T>Link with…</T>
            </TooltipPopup>
          </Tooltip>
        ) : null
      }
    >
      {groups.map((group) => {
        const self = group.members.find((member) => isSelf(member, environmentId, threadId));
        const busy = busyLinkId === group.linkId;
        return (
          <div key={group.linkId}>
            <div className="flex h-8 min-w-0 items-center gap-2.5 px-2.5">
              <Link2Icon aria-hidden className={THREAD_DETAILS_PANEL_ICON_CLASS} />
              <span className="min-w-0 flex-1 truncate text-xs font-medium text-muted-foreground">
                {group.name}
              </span>
              {group.status === "paused" ? (
                <Badge variant="warning">
                  <T context="a group of linked threads is paused">Paused</T>
                </Badge>
              ) : null}
              {canEdit ? (
                <Menu>
                  <MenuTrigger
                    render={
                      <ThreadDetailsControl
                        size="icon-xs"
                        variant="ghost"
                        part="icon"
                        aria-label={gt`Manage ${{ name: group.name }}`}
                        disabled={busy}
                      />
                    }
                  >
                    <MoreHorizontalIcon className="size-3.5" />
                  </MenuTrigger>
                  <MenuPopup align="end">
                    {self ? (
                      <MenuItem
                        onClick={() =>
                          setEditing({
                            linkId: group.linkId,
                            member: { threadId },
                            title: null,
                            purpose: self.purpose,
                          })
                        }
                      >
                        <T>Edit this thread's purpose</T>
                      </MenuItem>
                    ) : null}
                    {canCreate && group.members.length < LINK_MAX_MEMBERS ? (
                      <MenuItem
                        onClick={() =>
                          openLinkThreadsDialog(scopeThreadRef(environmentId, threadId), {
                            linkId: group.linkId,
                          })
                        }
                      >
                        <T>Add threads…</T>
                      </MenuItem>
                    ) : null}
                    {group.status === "active" ? (
                      <MenuItem
                        onClick={() =>
                          void run(group.linkId, () =>
                            pauseLinkGroup({ environmentId, input: { linkId: group.linkId } }),
                          )
                        }
                      >
                        <T>Pause group</T>
                      </MenuItem>
                    ) : (
                      <MenuItem
                        onClick={() =>
                          void run(group.linkId, () =>
                            resumeLinkGroup({ environmentId, input: { linkId: group.linkId } }),
                          )
                        }
                      >
                        <T>Resume group</T>
                      </MenuItem>
                    )}
                    <MenuItem
                      onClick={() =>
                        void run(group.linkId, () =>
                          removeLinkMember({
                            environmentId,
                            input: { linkId: group.linkId, threadId },
                          }),
                        )
                      }
                    >
                      <T>Leave group</T>
                    </MenuItem>
                    <MenuItem variant="destructive" onClick={() => void dissolve(group)}>
                      <T>Dissolve group</T>
                    </MenuItem>
                  </MenuPopup>
                </Menu>
              ) : null}
            </div>
            <ul aria-label={gt`Members of ${{ name: group.name }}`} className="m-0 list-none p-0">
              {group.members
                .filter((member) => !isSelf(member, environmentId, threadId))
                .map((member) => (
                  <LinkPeerRow
                    key={memberKey(member)}
                    member={member}
                    location={remoteMemberLabel(member, environmentId, m)}
                    canEdit={canEdit}
                    disabled={busy}
                    onOpen={() => void openMember(member)}
                    onEditPurpose={(title) =>
                      setEditing({
                        linkId: group.linkId,
                        member: memberTarget(member, environmentId),
                        title,
                        purpose: member.purpose,
                      })
                    }
                    onRemove={() =>
                      void run(group.linkId, () =>
                        removeLinkMember({
                          environmentId,
                          input: { linkId: group.linkId, ...memberTarget(member, environmentId) },
                        }),
                      )
                    }
                  />
                ))}
            </ul>
          </div>
        );
      })}
      {editing === null ? null : (
        <LinkPurposeDialog
          edit={editing}
          onCancel={() => setEditing(null)}
          onSave={(purpose) => void savePurpose(editing, purpose)}
        />
      )}
    </ThreadDetailsSection>
  );
}

function LinkPeerRow({
  member,
  location,
  canEdit,
  disabled,
  onOpen,
  onEditPurpose,
  onRemove,
}: {
  readonly member: LinkMember;
  readonly location: string | null;
  readonly canEdit: boolean;
  readonly disabled: boolean;
  readonly onOpen: () => void;
  readonly onEditPurpose: (title: string) => void;
  readonly onRemove: () => void;
}) {
  const gt = useGT();
  const title = useThreadTitle(member.environmentId, member.threadId, member.title);
  const detail = [location, member.purpose].filter((part) => part !== null && part !== "");
  return (
    <li className="flex min-w-0 items-center gap-1 rounded-lg">
      <ThreadDetailsControl
        size="sm"
        variant="ghost"
        part="row"
        multiline
        aria-label={gt`Open ${{ title }}`}
        className="min-w-0 flex-1"
        onClick={onOpen}
      >
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="truncate text-sm font-medium text-foreground/85">{title}</span>
          {detail.length === 0 ? null : (
            <span className="truncate text-2xs font-normal text-muted-foreground">
              {detail.join(" · ")}
            </span>
          )}
        </span>
      </ThreadDetailsControl>
      {canEdit ? (
        <Menu>
          <MenuTrigger
            render={
              <ThreadDetailsControl
                size="icon-xs"
                variant="ghost"
                part="icon"
                aria-label={gt`Manage ${{ title }}`}
                disabled={disabled}
              />
            }
          >
            <MoreHorizontalIcon className="size-3.5" />
          </MenuTrigger>
          <MenuPopup align="end">
            <MenuItem onClick={() => onEditPurpose(title)}>
              <T>Edit purpose</T>
            </MenuItem>
            <MenuItem variant="destructive" onClick={onRemove}>
              <T>Remove from group</T>
            </MenuItem>
          </MenuPopup>
        </Menu>
      ) : null}
    </li>
  );
}

function LinkPurposeDialog({
  edit,
  onCancel,
  onSave,
}: {
  readonly edit: PurposeEdit;
  readonly onCancel: () => void;
  readonly onSave: (purpose: string) => void;
}) {
  const gt = useGT();
  const [purpose, setPurpose] = useState(edit.purpose);
  return (
    <Dialog open onOpenChange={(open) => (open ? undefined : onCancel())}>
      <DialogPopup className="max-w-md">
        <DialogHeader>
          <DialogTitle>
            {edit.title === null ? (
              <T>Purpose of this thread</T>
            ) : (
              <T>
                Purpose of <Var>{edit.title}</Var>
              </T>
            )}
          </DialogTitle>
        </DialogHeader>
        <DialogPanel>
          <Input
            aria-label={gt`Purpose`}
            autoFocus
            value={purpose}
            maxLength={300}
            placeholder={gt`What this thread works on`}
            onChange={(event) => setPurpose(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter") onSave(purpose);
            }}
          />
        </DialogPanel>
        <DialogFooter>
          <Button variant="outline" size="sm" onClick={onCancel}>
            <T>Cancel</T>
          </Button>
          <Button size="sm" onClick={() => onSave(purpose)}>
            <T>Save</T>
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

const LINK_TASK_STATUS_LABEL: Record<LinkTaskDisplayStatus, string> = {
  queued: msg("Queued"),
  running: msg("Running"),
  completed: msg("Completed"),
  failed: msg("Failed"),
  stopped: msg("Stopped"),
};

/** A task this thread assigned to a linked thread, in place of the subagent card. */
export function LinkTaskSentRow({
  agent,
  environmentId,
  detail,
  onOpenThread,
}: {
  readonly agent: OrchestrationV2Subagent & { readonly link: LinkTaskRecord };
  readonly environmentId: EnvironmentId;
  /** The peer's reply, flattened to one line. */
  readonly detail: string | null;
  readonly onOpenThread: (threadId: ThreadId) => void;
}) {
  const m = useMessages();
  const peerThreadId = agent.assignee?.threadId ?? agent.childThreadId;
  const title = useThreadTitle(agent.assignee?.environmentId ?? environmentId, peerThreadId);
  const canStop = useAtomValue(serverEnvironment.stopLinkTask.permissionAtom(environmentId));
  const stopLinkTask = useAtomCommand(serverEnvironment.stopLinkTask, "stop linked task");
  const [stopping, setStopping] = useState(false);
  const status = linkTaskDisplayStatus(agent);
  const live = status === "queued" || status === "running";

  const stop = async () => {
    setStopping(true);
    await stopLinkTask({ environmentId, input: { threadId: agent.threadId, taskId: agent.id } });
    setStopping(false);
  };

  return (
    <WorkLogRow
      data-v2-item-type="subagent"
      data-link-task="sent"
      icon={<Link2Icon aria-hidden className="size-3.5 text-muted-foreground" />}
      label={
        <>
          <T>
            Task for <Var>{title}</Var>
          </T>
          <span className="text-muted-foreground"> · {m(LINK_TASK_STATUS_LABEL[status])}</span>
        </>
      }
      trailing={
        <LinkTaskActions
          onOpen={peerThreadId === null ? null : () => onOpenThread(peerThreadId)}
          onViewChain={() => openLinkChainDialog({ environmentId, chainId: agent.link.chainId })}
          onStop={live && canStop ? () => void stop() : null}
          stopping={stopping}
        />
      }
    >
      {detail === null ? null : (
        <p
          className={cn(
            "ms-7 truncate text-2xs leading-relaxed",
            status === "failed" ? "text-destructive" : "text-muted-foreground",
          )}
        >
          {detail}
        </p>
      )}
    </WorkLogRow>
  );
}

function LinkTaskActions(props: {
  readonly onOpen: (() => void) | null;
  readonly onViewChain: () => void;
  readonly onStop: (() => void) | null;
  readonly stopping: boolean;
}) {
  return (
    <span className="flex shrink-0 items-center gap-2 text-xs">
      {props.onOpen === null ? null : (
        <InlineButton tone="muted" onClick={props.onOpen}>
          <T>Open thread</T>
        </InlineButton>
      )}
      <InlineButton tone="muted" onClick={props.onViewChain}>
        <T>View chain</T>
      </InlineButton>
      {props.onStop === null ? null : (
        <InlineButton tone="destructive" disabled={props.stopping} onClick={props.onStop}>
          <T>Stop</T>
        </InlineButton>
      )}
    </span>
  );
}

/** Above the message that brought a linked thread's task: who sent it, with the way to stop it. */
export function LinkTaskReceivedRow({
  threadRef,
  runId,
  onOpenThread,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly runId: RunId;
  readonly onOpenThread: (threadId: ThreadId) => void;
}) {
  const run = useAtomValue(
    environmentThreadDetails.quietThreadAtom(threadRef),
    (thread): OrchestrationV2Run | null =>
      thread?.projection.runs.find((candidate) => candidate.id === runId) ?? null,
  );
  const canStop = useAtomValue(
    serverEnvironment.stopLinkTask.permissionAtom(threadRef.environmentId),
  );
  const stopLinkTask = useAtomCommand(serverEnvironment.stopLinkTask, "stop linked task");
  const [stopping, setStopping] = useState(false);
  const linkTask = run?.linkTask;
  const requesterRef = linkTask
    ? scopeThreadRef(linkTask.requester.environmentId, linkTask.requester.threadId)
    : null;
  const requesterThread = useQuietThreadShell(requesterRef);
  const threadTitleOf = useAssistantThreadTitle(requesterRef);
  const projectTitleOf = useProjectTitle();
  if (run === null || linkTask === undefined) return null;
  const { requester, sender } = linkTask;
  const projectTitle = requesterThread
    ? projectTitleOf({
        environmentId: requesterThread.environmentId,
        id: requesterThread.projectId,
      })(sender.projectTitle)
    : sender.projectTitle;

  const stop = async () => {
    setStopping(true);
    await stopLinkTask({
      environmentId: requester.environmentId,
      input: { threadId: requester.threadId, taskId: linkTask.taskId },
    });
    setStopping(false);
  };

  return (
    <div className="flex w-full max-w-[80%] justify-end" data-link-task="received">
      <WorkLogRow
        icon={<Link2Icon aria-hidden className="size-3.5 text-muted-foreground" />}
        label={
          <>
            <T>
              Task from <Var>{threadTitleOf(sender.threadTitle)}</Var>
            </T>
            <span className="text-muted-foreground"> ({projectTitle})</span>
          </>
        }
        trailing={
          <LinkTaskActions
            onOpen={() => onOpenThread(requester.threadId)}
            onViewChain={() =>
              openLinkChainDialog({
                environmentId: threadRef.environmentId,
                chainId: linkTask.chainId,
              })
            }
            onStop={isLiveLinkRun(run.status) && canStop ? () => void stop() : null}
            stopping={stopping}
          />
        }
      />
    </div>
  );
}

/**
 * Stops the link task the thread's live turn is handling, so its requester hears "stopped by the
 * user" and the tasks derived from it stop too. Resolves false when there was none or it failed,
 * and the caller interrupts the turn itself.
 */
export function useStopActiveLinkTask() {
  const stopLinkTask = useAtomCommand(serverEnvironment.stopLinkTask, {
    label: "stop linked task",
    reportFailure: false,
  });
  return async (
    environmentId: EnvironmentId,
    runs: ReadonlyArray<Pick<OrchestrationV2Run, "status" | "linkTask">>,
  ): Promise<boolean> => {
    const task = activeLinkTask(runs);
    if (task === null) return false;
    const result = await stopLinkTask({
      environmentId,
      input: { threadId: task.requesterThreadId, taskId: task.taskId },
    });
    return result._tag === "Success";
  };
}
