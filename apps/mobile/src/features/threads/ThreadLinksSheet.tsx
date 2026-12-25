import { useAtomValue } from "@effect/atom-react";
import { StackActions, useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { isLiveLinkRun } from "@t3tools/client-runtime/link-groups";
import {
  isLinkTask,
  linkGroupsForThread,
  linkTaskDisplayStatus,
  type LinkTaskDisplayStatus,
} from "@t3tools/client-runtime/state/link-groups";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  type EnvironmentId,
  LINK_MAX_MEMBERS,
  type LinkGroup,
  type LinkMember,
  type ThreadId,
} from "@t3tools/contracts";
import type { MenuAction } from "@react-native-menu/menu";
import { Platform, ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text } from "../../components/ui/AppText";
import { SymbolView } from "../../components/ui/AppSymbol";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { ListRow } from "../../components/ui/ListRow";
import { ListRowLayout } from "../../components/ui/ListRowLayout";
import { ListSection } from "../../components/ui/ListSection";
import { Menu } from "../../components/ui/Menu";
import { ScreenContent } from "../../components/ui/ScreenContent";
import { SheetHeader } from "../../components/ui/SheetHeader";
import { appAtomRegistry } from "../../state/atom-registry";
import { useQuietThreadShell } from "../../state/entities";
import { serverEnvironment } from "../../state/server";
import { sharedThreads } from "../../state/sharing";
import { useAtomCommand } from "../../state/use-atom-command";
import { useThreadProjection } from "../../state/use-thread-detail";
import { useAdaptiveWorkspaceLayout } from "../layout/AdaptiveWorkspaceLayout";
import { useLinkGroupsSnapshot, useOpenLinkPicker } from "./thread-links";

type LinksTarget = { readonly environmentId: EnvironmentId; readonly threadId: ThreadId };

const LINK_TASK_STATUS_LABEL: Record<LinkTaskDisplayStatus, string> = {
  queued: "Queued",
  running: "Running",
  completed: "Completed",
  failed: "Failed",
  stopped: "Stopped",
};

const memberKey = (member: Pick<LinkMember, "environmentId" | "threadId">) =>
  `${member.environmentId}:${member.threadId}`;

const isSelf = (member: LinkMember, target: LinksTarget) =>
  member.environmentId === target.environmentId && member.threadId === target.threadId;

/** Where a member runs, for one in another environment: its owner, or "Another environment". */
function remoteMemberLabel(member: LinkMember, environmentId: EnvironmentId): string | null {
  if (member.environmentId === environmentId) return null;
  return member.owner === undefined ? "Another environment" : member.owner;
}

/** `environmentId` only for a member in another environment, as the link commands expect. */
const memberTarget = (member: LinkMember, environmentId: EnvironmentId) => ({
  threadId: member.threadId,
  ...(member.environmentId === environmentId ? {} : { environmentId: member.environmentId }),
});

function useThreadTitle(
  environmentId: EnvironmentId,
  threadId: ThreadId | null,
  fallback?: string,
) {
  const shell = useQuietThreadShell(threadId === null ? null : { environmentId, threadId });
  return shell?.title.trim() || fallback?.trim() || "Unknown thread";
}

const failureText = (error: unknown) =>
  error instanceof Error && error.message ? error.message : "Try again.";

/**
 * Opens a linked thread. A colleague's thread opens through their share, which connects to their
 * environment; the account's own environments are already connected.
 */
function useOpenLinkedThread() {
  const navigation = useNavigation();
  const openShared = useAtomCommand(sharedThreads.open, { reportFailure: false });
  return async (member: Pick<LinkMember, "environmentId" | "threadId" | "owner">) => {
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
            ? "A colleague's environment"
            : `${member.owner}'s environment`,
      });
      if (result._tag === "Failure") {
        if (isAtomCommandInterrupted(result)) return;
        Dialog.alert(
          "Could not open the linked thread",
          failureText(squashAtomCommandFailure(result)),
        );
        return;
      }
    }
    navigation.dispatch(
      StackActions.replace("Thread", {
        environmentId: String(member.environmentId),
        threadId: String(member.threadId),
      }),
    );
  };
}

/** The thread's link groups and link tasks, with every way to change or leave them. */
export function ThreadLinksSheet({ route }: StaticScreenProps<LinksTarget>) {
  const target = route.params;
  const { environmentId, threadId } = target;
  const { layout } = useAdaptiveWorkspaceLayout();
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const snapshot = useLinkGroupsSnapshot(environmentId);
  const projection = useThreadProjection(target)?.projection ?? null;
  const canCreate = useAtomValue(serverEnvironment.createLinkGroup.permissionAtom(environmentId));
  const canEdit = useAtomValue(serverEnvironment.setLinkMember.permissionAtom(environmentId));
  const canStop = useAtomValue(serverEnvironment.stopLinkTask.permissionAtom(environmentId));
  const setLinkMember = useAtomCommand(serverEnvironment.setLinkMember, "set link purpose");
  const removeLinkMember = useAtomCommand(serverEnvironment.removeLinkMember, "remove link member");
  const pauseLinkGroup = useAtomCommand(serverEnvironment.pauseLinkGroup, "pause link group");
  const resumeLinkGroup = useAtomCommand(serverEnvironment.resumeLinkGroup, "resume link group");
  const endLinkGroup = useAtomCommand(serverEnvironment.endLinkGroup, "dissolve link group");
  const stopLinkTask = useAtomCommand(serverEnvironment.stopLinkTask, "stop linked task");
  const openLinkPicker = useOpenLinkPicker();
  const openThread = useOpenLinkedThread();
  const groups = linkGroupsForThread(snapshot, threadId);
  const sentTasks = (projection?.subagents ?? []).filter(isLinkTask);
  // The task this thread's live turn is handling for a linked thread.
  const receivedTask =
    projection?.runs.findLast((run) => run.linkTask !== undefined && isLiveLinkRun(run.status))
      ?.linkTask ?? null;

  const openPicker = () => openLinkPicker(target);
  const editPurpose = (
    group: LinkGroup,
    member: { readonly threadId: ThreadId; readonly environmentId?: EnvironmentId },
    title: string,
    purpose: string,
  ) =>
    Dialog.prompt({
      title: `Purpose of ${title}`,
      placeholder: "What this thread works on",
      initialValue: purpose,
      confirmText: "Save",
      onConfirm: (value) =>
        void setLinkMember({
          environmentId,
          input: { linkId: group.linkId, ...member, purpose: value.trim().slice(0, 300) },
        }),
    });
  const dissolve = (group: LinkGroup) =>
    Dialog.confirm({
      title: `Dissolve "${group.name}"?`,
      message: "Its agents can no longer assign each other tasks. Past tasks keep their history.",
      confirmText: "Dissolve",
      destructive: true,
      onConfirm: () => void endLinkGroup({ environmentId, input: { linkId: group.linkId } }),
    });

  const groupActions = (group: LinkGroup): MenuAction[] => [
    ...(group.members.some((member) => isSelf(member, target))
      ? [{ id: "purpose", title: "Edit this thread's purpose" }]
      : []),
    ...(canCreate && group.members.length < LINK_MAX_MEMBERS
      ? [{ id: "add", title: "Add threads…" }]
      : []),
    group.status === "active"
      ? { id: "pause", title: "Pause group" }
      : { id: "resume", title: "Resume group" },
    { id: "leave", title: "Leave group" },
    { id: "dissolve", title: "Dissolve group", attributes: { destructive: true } },
  ];
  const onGroupAction = (group: LinkGroup, action: string) => {
    const input = { linkId: group.linkId };
    switch (action) {
      case "purpose": {
        const self = group.members.find((member) => isSelf(member, target));
        if (self) editPurpose(group, { threadId }, "this thread", self.purpose);
        return;
      }
      case "add":
        openLinkPicker(target, { linkId: group.linkId });
        return;
      case "pause":
        void pauseLinkGroup({ environmentId, input });
        return;
      case "resume":
        void resumeLinkGroup({ environmentId, input });
        return;
      case "leave":
        void removeLinkMember({ environmentId, input: { ...input, threadId } });
        return;
      case "dissolve":
        dissolve(group);
    }
  };

  const content = (
    <ScrollView
      className="flex-1"
      contentInsetAdjustmentBehavior={Platform.OS === "ios" ? "automatic" : "never"}
      contentContainerClassName="gap-6 px-4 pt-2"
      contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 16) + 8 }}
    >
      {groups.length === 0 ? (
        <View className="items-center gap-4 pt-6">
          <Text className="text-center text-sm text-foreground-muted">
            Agents in linked threads hand each other tasks.
          </Text>
          {canCreate ? <Button label="Link with…" icon="link" onPress={openPicker} /> : null}
        </View>
      ) : null}
      {groups.map((group) => (
        <ListSection
          key={group.linkId}
          title={`${group.name}${group.status === "paused" ? " · Paused" : ""}`}
          titleIcon={
            <SymbolView name="link" size={13} tintColorClassName="accent-foreground-muted" />
          }
          trailing={
            canEdit ? (
              <Menu
                accessibilityLabel={`Manage ${group.name}`}
                title={group.name}
                actions={groupActions(group)}
                onPressAction={({ nativeEvent }) => onGroupAction(group, nativeEvent.event)}
              >
                <View className="px-2 py-1">
                  <SymbolView
                    name="ellipsis.circle"
                    size={20}
                    tintColorClassName="accent-foreground-muted"
                  />
                </View>
              </Menu>
            ) : null
          }
        >
          {group.members
            .filter((member) => !isSelf(member, target))
            .map((member) => (
              <LinkPeerRow
                key={memberKey(member)}
                member={member}
                location={remoteMemberLabel(member, environmentId)}
                canEdit={canEdit}
                onOpen={() => void openThread(member)}
                onEditPurpose={(title) =>
                  editPurpose(group, memberTarget(member, environmentId), title, member.purpose)
                }
                onRemove={() =>
                  void removeLinkMember({
                    environmentId,
                    input: { linkId: group.linkId, ...memberTarget(member, environmentId) },
                  })
                }
              />
            ))}
        </ListSection>
      ))}
      {receivedTask === null ? null : (
        <ListSection title="Working on">
          <LinkTaskRow
            label={`Task from ${receivedTask.sender.threadTitle} (${receivedTask.sender.projectTitle})`}
            description="Running"
            onOpen={() => void openThread(receivedTask.requester)}
            onStop={
              canStop
                ? () =>
                    void stopLinkTask({
                      environmentId: receivedTask.requester.environmentId,
                      input: {
                        threadId: receivedTask.requester.threadId,
                        taskId: receivedTask.taskId,
                      },
                    })
                : null
            }
          />
        </ListSection>
      )}
      {sentTasks.length === 0 ? null : (
        <ListSection title="Tasks sent">
          {[...sentTasks].reverse().map((task) => {
            const status = linkTaskDisplayStatus(task);
            const peerThreadId = task.assignee?.threadId ?? task.childThreadId;
            return (
              <SentLinkTaskRow
                key={task.id}
                environmentId={task.assignee?.environmentId ?? environmentId}
                peerThreadId={peerThreadId}
                status={status}
                detail={task.result?.split("\n")[0]?.trim() || null}
                onOpen={
                  peerThreadId === null
                    ? null
                    : () =>
                        void openThread({
                          environmentId: task.assignee?.environmentId ?? environmentId,
                          threadId: peerThreadId,
                        })
                }
                onStop={
                  canStop && (status === "queued" || status === "running")
                    ? () =>
                        void stopLinkTask({
                          environmentId,
                          input: { threadId: task.threadId, taskId: task.id },
                        })
                    : null
                }
              />
            );
          })}
        </ListSection>
      )}
    </ScrollView>
  );

  return (
    <View collapsable={false} className="flex-1 bg-sheet">
      <SheetHeader
        title="Linked"
        onClose={() => navigation.goBack()}
        actions={
          canCreate && groups.length > 0
            ? [{ accessibilityLabel: "Link with…", icon: "plus", onPress: openPicker }]
            : undefined
        }
      />
      <ScreenContent insetHorizontal={layout.usesSplitView}>{content}</ScreenContent>
    </View>
  );
}

function LinkPeerRow(props: {
  readonly member: LinkMember;
  readonly location: string | null;
  readonly canEdit: boolean;
  readonly onOpen: () => void;
  readonly onEditPurpose: (title: string) => void;
  readonly onRemove: () => void;
}) {
  const title = useThreadTitle(
    props.member.environmentId,
    props.member.threadId,
    props.member.title,
  );
  const detail = [props.location, props.member.purpose].filter(Boolean).join(" · ");
  if (!props.canEdit) {
    return <ListRow label={title} description={detail || undefined} onPress={props.onOpen} />;
  }
  return (
    <Menu
      accessibilityLabel={`Manage ${title}`}
      title={title}
      actions={[
        { id: "open", title: "Open thread" },
        { id: "purpose", title: "Edit purpose" },
        { id: "remove", title: "Remove from group", attributes: { destructive: true } },
      ]}
      onPressAction={({ nativeEvent }) => {
        if (nativeEvent.event === "open") props.onOpen();
        else if (nativeEvent.event === "purpose") props.onEditPurpose(title);
        else if (nativeEvent.event === "remove") props.onRemove();
      }}
    >
      <ListRowLayout label={title} description={detail || undefined} accessory={<MenuGlyph />} />
    </Menu>
  );
}

function SentLinkTaskRow(props: {
  readonly environmentId: EnvironmentId;
  readonly peerThreadId: ThreadId | null;
  readonly status: LinkTaskDisplayStatus;
  readonly detail: string | null;
  readonly onOpen: (() => void) | null;
  readonly onStop: (() => void) | null;
}) {
  const title = useThreadTitle(props.environmentId, props.peerThreadId);
  return (
    <LinkTaskRow
      label={`Task for ${title}`}
      description={[LINK_TASK_STATUS_LABEL[props.status], props.detail].filter(Boolean).join(" · ")}
      onOpen={props.onOpen}
      onStop={props.onStop}
    />
  );
}

function LinkTaskRow(props: {
  readonly label: string;
  readonly description: string;
  readonly onOpen: (() => void) | null;
  readonly onStop: (() => void) | null;
}) {
  const actions: MenuAction[] = [
    ...(props.onOpen === null ? [] : [{ id: "open", title: "Open thread" }]),
    ...(props.onStop === null
      ? []
      : [{ id: "stop", title: "Stop", attributes: { destructive: true } }]),
  ];
  const row = (
    <ListRowLayout
      icon="link"
      label={props.label}
      description={props.description}
      accessory={actions.length === 0 ? undefined : <MenuGlyph />}
    />
  );
  if (actions.length === 0) return row;
  return (
    <Menu
      accessibilityLabel={props.label}
      title={props.label}
      actions={actions}
      onPressAction={({ nativeEvent }) => {
        if (nativeEvent.event === "open") props.onOpen?.();
        else if (nativeEvent.event === "stop") props.onStop?.();
      }}
    >
      {row}
    </Menu>
  );
}

function MenuGlyph() {
  return <SymbolView name="ellipsis" size={16} tintColorClassName="accent-foreground-muted" />;
}
