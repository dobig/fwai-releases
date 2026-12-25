import { useAtomValue } from "@effect/atom-react";
import { type StaticScreenProps, useNavigation } from "@react-navigation/native";
import {
  CHAT_BOT_COPY,
  CHAT_COPY,
  chatActiveMembers,
  chatBotCopy,
  chatBotOwnerText,
  chatBotStatusText,
  chatBotTakesRequests,
  chatCanConfirmSchedule,
  chatCanEditBot,
  chatCanManageSchedule,
  chatCanRemoveBot,
  chatLiveBots,
  chatCanRevokeInvitation,
  type ChatGroupAccess,
  chatGroupAccess,
  chatGroupAllows,
  chatConversationTitle,
  chatCopy,
  type ChatMemberAction,
  chatMemberActions,
  chatPersonName,
  chatReadonlyText,
  chatRoleText,
  chatSelfRole,
  RelayChatConversations,
} from "@t3tools/client-runtime/state/chat";
import {
  type ChatBot,
  type ChatBotSchedule,
  type ChatConversationSummary,
  type ChatGroupPermission,
  type ChatInvitation,
  type ChatParticipant,
  chatScheduleIsPending,
} from "@t3tools/contracts";
import { useMessages } from "gt-react-native";
import { View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import * as Dialog from "../../components/ui/Dialog";
import { EmptyState } from "../../components/ui/EmptyState";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListRowLayout } from "../../components/ui/ListRowLayout";
import { ListSection } from "../../components/ui/ListSection";
import { ListToggleRow } from "../../components/ui/ListToggleRow";
import { Menu } from "../../components/ui/Menu";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { SettingsScreen } from "../../features/settings/components/SettingsScreen";
import { chat } from "../../state/chat";
import { useAtomCommand } from "../../state/use-atom-command";
import { ChatBotCapRow } from "./ChatBotCapSheet";
import { useChatBotModelLabel } from "./ChatBotModel";
import { BotAvatar, reportBotChange, useConfirmRemoveBot } from "./chatBots";
import {
  ChatAvatar,
  ChatGroupAvatar,
  ChatLoadFailed,
  reportChatResult,
  useChatSelfId,
  useExternalCheck,
} from "./chatPeople";

function MemberRow(props: {
  readonly member: ChatParticipant;
  readonly self: boolean;
  readonly external: boolean;
  readonly actions: ReadonlyArray<ChatMemberAction>;
  readonly onAction: (action: ChatMemberAction) => void;
}) {
  const m = useMessages();
  const name = chatPersonName(props.member.username, m);
  const label = props.self ? `${name} (${m(CHAT_COPY.you)})` : name;
  const titles: Record<ChatMemberAction, string> = {
    makeAdmin: m(CHAT_COPY.makeAdmin),
    makeMember: m(CHAT_COPY.makeMember),
    makeOwner: m(CHAT_COPY.makeOwner),
    remove: m(CHAT_COPY.removeFromGroup),
  };
  const row = (
    <ListRowLayout
      leading={<ChatAvatar userId={props.member.userId} name={name} />}
      label={label}
      {...(props.external ? { description: m(CHAT_COPY.external) } : {})}
      {...(props.member.role === "member" ? {} : { detail: chatRoleText(props.member.role, m) })}
      accessory={
        props.actions.length === 0 ? undefined : (
          <SymbolView name="ellipsis" size={16} tintColorClassName="accent-foreground-muted" />
        )
      }
    />
  );
  if (props.actions.length === 0) return row;
  return (
    <Menu
      accessibilityLabel={`${m(CHAT_COPY.memberActions)}, ${name}`}
      title={name}
      actions={props.actions.map((action) => ({
        id: action,
        title: titles[action],
        ...(action === "remove" ? { attributes: { destructive: true } } : {}),
      }))}
      onPressAction={({ nativeEvent }) => props.onAction(nativeEvent.event as ChatMemberAction)}
    >
      {row}
    </Menu>
  );
}

function InvitationRow(props: {
  readonly invitation: ChatInvitation;
  readonly canRevoke: boolean;
  readonly onRevoke: () => void;
}) {
  const m = useMessages();
  const name = chatPersonName(props.invitation.inviteeUsername, m);
  const leading = <ChatAvatar userId={props.invitation.inviteeUserId} name={name} />;
  if (!props.canRevoke) return <ListRowLayout leading={leading} label={name} />;
  return (
    <Menu
      accessibilityLabel={`${name}, ${m(CHAT_COPY.waitingToAccept)}`}
      title={name}
      actions={[{ id: "revoke", title: m(CHAT_COPY.revoke), attributes: { destructive: true } }]}
      onPressAction={() => props.onRevoke()}
    >
      <ListRowLayout
        leading={leading}
        label={name}
        accessory={
          <SymbolView name="ellipsis" size={16} tintColorClassName="accent-foreground-muted" />
        }
      />
    </Menu>
  );
}

type BotAction = "settings" | "pause" | "resume" | "remove";

function BotRow(props: {
  readonly bot: ChatBot;
  readonly selfId: string | null;
  readonly actions: ReadonlyArray<BotAction>;
  readonly onAction: (action: BotAction) => void;
}) {
  const m = useMessages();
  const { bot, selfId } = props;
  const model = useChatBotModelLabel(bot, selfId);
  const titles: Record<BotAction, string> = {
    settings: m(CHAT_BOT_COPY.settings),
    pause: m(CHAT_BOT_COPY.pause),
    resume: m(CHAT_BOT_COPY.resume),
    remove: m(CHAT_BOT_COPY.removeFromGroup),
  };
  return (
    <Menu
      accessibilityLabel={`${bot.name}, ${chatBotStatusText(bot.status, m)}`}
      title={bot.name}
      actions={props.actions.map((action) => ({
        id: action,
        title: titles[action],
        ...(action === "remove" ? { attributes: { destructive: true } } : {}),
      }))}
      onPressAction={({ nativeEvent }) => props.onAction(nativeEvent.event as BotAction)}
    >
      <ListRowLayout
        leading={<BotAvatar botId={bot.id} name={bot.name} />}
        label={bot.name}
        description={
          model === null
            ? chatBotOwnerText(bot, selfId, m)
            : `${chatBotOwnerText(bot, selfId, m)} · ${model}`
        }
        detail={chatBotStatusText(bot.status, m)}
        accessory={
          <SymbolView name="ellipsis" size={16} tintColorClassName="accent-foreground-muted" />
        }
      />
    </Menu>
  );
}

function ScheduleRow(props: {
  readonly schedule: ChatBotSchedule;
  readonly botName: string;
  readonly creator: string;
  readonly canManage: boolean;
  /** A group owner or admin may confirm it now. */
  readonly canConfirm: boolean;
  /** A group owner or admin sees Decline for a waiting task. */
  readonly admin: boolean;
  readonly onToggle: () => void;
  readonly onDelete: () => void;
  readonly onConfirm: () => void;
}) {
  const m = useMessages();
  const { schedule } = props;
  const waiting = chatScheduleIsPending(schedule);
  const label =
    schedule.enabled || waiting
      ? schedule.name
      : `${schedule.name} · ${m(CHAT_BOT_COPY.scheduleOff)}`;
  const status = [
    ...(schedule.enabled ? [] : [m(CHAT_BOT_COPY.scheduleOff)]),
    m(CHAT_BOT_COPY.scheduleWaiting),
  ].join(" · ");
  const row = (
    <ListRowLayout
      icon="clock"
      label={label}
      description={chatBotCopy.scheduleLine(props.botName, schedule.schedule, props.creator, m)}
      meta={
        <>
          {waiting ? (
            <Text textRole="footnote" className="text-warning-foreground">
              {status}
            </Text>
          ) : null}
          {schedule.prompt ? (
            <Text textRole="footnote" numberOfLines={2} className="text-foreground-muted">
              {schedule.prompt}
            </Text>
          ) : null}
        </>
      }
      {...(props.canManage || props.canConfirm
        ? {
            accessory: (
              <SymbolView name="ellipsis" size={16} tintColorClassName="accent-foreground-muted" />
            ),
          }
        : {})}
    />
  );
  if (!props.canManage && !props.canConfirm) return row;
  return (
    <Menu
      accessibilityLabel={label}
      title={schedule.name}
      actions={[
        ...(props.canConfirm ? [{ id: "confirm", title: m(CHAT_BOT_COPY.confirmSchedule) }] : []),
        ...(props.canManage
          ? [
              {
                id: "toggle",
                title: m(
                  schedule.enabled ? CHAT_BOT_COPY.pauseSchedule : CHAT_BOT_COPY.resumeSchedule,
                ),
              },
              {
                id: "delete",
                title: m(
                  waiting && props.admin
                    ? CHAT_BOT_COPY.declineSchedule
                    : CHAT_BOT_COPY.deleteSchedule,
                ),
                attributes: { destructive: true },
              },
            ]
          : []),
      ]}
      onPressAction={({ nativeEvent }) =>
        nativeEvent.event === "delete"
          ? props.onDelete()
          : nativeEvent.event === "confirm"
            ? props.onConfirm()
            : props.onToggle()
      }
    >
      {row}
    </Menu>
  );
}

function GroupInfo(props: { readonly summary: ChatConversationSummary }) {
  const m = useMessages();
  const navigation = useNavigation();
  const selfId = useChatSelfId();
  const isExternal = useExternalCheck();
  const { summary } = props;
  const group = useAtomValue(chat.groupAtom(summary.id));
  const renameGroup = useAtomCommand(chat.renameGroup, { reportFailure: false });
  const setMuted = useAtomCommand(chat.setMuted, { reportFailure: false });
  const setMemberRole = useAtomCommand(chat.setMemberRole, { reportFailure: false });
  const removeMember = useAtomCommand(chat.removeMember, { reportFailure: false });
  const transferGroup = useAtomCommand(chat.transferGroup, { reportFailure: false });
  const leaveGroup = useAtomCommand(chat.leaveGroup, { reportFailure: false });
  const dissolveGroup = useAtomCommand(chat.dissolveGroup, { reportFailure: false });
  const revokeInvitation = useAtomCommand(chat.revokeInvitation, { reportFailure: false });
  const updateBot = useAtomCommand(chat.updateBot, { reportFailure: false });
  const setScheduleEnabled = useAtomCommand(chat.setBotScheduleEnabled, { reportFailure: false });
  const deleteSchedule = useAtomCommand(chat.deleteBotSchedule, { reportFailure: false });
  const confirmSchedule = useAtomCommand(chat.confirmBotSchedule, { reportFailure: false });
  const confirmRemoveBot = useConfirmRemoveBot(summary.id);
  const liveBots = chatLiveBots(group.bots);
  const title = chatConversationTitle(summary, selfId, m);
  const members = chatActiveMembers(summary);
  // A dissolved group keeps everyone's last role, but nobody can act in it any more.
  const role =
    summary.state === "active" && summary.readonlyReason !== "dissolved"
      ? chatSelfRole(summary, selfId)
      : null;
  const access: ChatGroupAccess = role === null ? { role } : chatGroupAccess(summary, selfId);
  const canAddBot = chatGroupAllows(access, "chat.bots.add");
  const manage = (permission: ChatGroupPermission) =>
    RelayChatConversations.chatCanManage(summary, selfId, permission);
  const conversationId = summary.id;

  const onChatMemberAction = (member: ChatParticipant, action: ChatMemberAction) => {
    const userId = member.userId;
    const name = chatPersonName(member.username, m);
    switch (action) {
      case "makeAdmin":
      case "makeMember":
        void setMemberRole({
          conversationId,
          userId,
          role: action === "makeAdmin" ? "admin" : "member",
        }).then(reportChatResult);
        return;
      case "makeOwner":
        Dialog.confirm({
          title: m(CHAT_COPY.transferConfirmTitle),
          message: `${name}\n${m(CHAT_COPY.transferConfirmDetail)}`,
          cancelText: m(CHAT_COPY.cancel),
          confirmText: m(CHAT_COPY.makeOwner),
          onConfirm: () => void transferGroup({ conversationId, userId }).then(reportChatResult),
        });
        return;
      case "remove":
        Dialog.confirm({
          title: m(CHAT_COPY.removeMemberConfirmTitle),
          message: `${name}\n${m(CHAT_COPY.removeMemberConfirmDetail)}`,
          cancelText: m(CHAT_COPY.cancel),
          confirmText: m(CHAT_COPY.removeFromGroup),
          destructive: true,
          onConfirm: () => void removeMember({ conversationId, userId }).then(reportChatResult),
        });
    }
  };
  const rename = () =>
    Dialog.prompt({
      title: m(CHAT_COPY.renameGroupTitle),
      placeholder: m(CHAT_COPY.groupName),
      initialValue: summary.title ?? "",
      cancelText: m(CHAT_COPY.cancel),
      confirmText: m(CHAT_COPY.save),
      onConfirm: (value) => {
        const next = value.trim();
        if (next.length === 0 || next === summary.title) return;
        void renameGroup({ conversationId, title: next }).then(reportChatResult);
      },
    });
  const leave = () =>
    Dialog.confirm({
      title: m(CHAT_COPY.leaveConfirmTitle),
      message: m(CHAT_COPY.leaveConfirmDetail),
      cancelText: m(CHAT_COPY.cancel),
      confirmText: m(CHAT_COPY.leaveGroup),
      destructive: true,
      onConfirm: () =>
        void leaveGroup(conversationId).then((result) => {
          reportChatResult(result);
          if (result._tag === "Success") navigation.goBack();
        }),
    });
  const dissolve = () =>
    Dialog.confirm({
      title: m(CHAT_COPY.dissolveConfirmTitle),
      message: m(CHAT_COPY.dissolveConfirmDetail),
      cancelText: m(CHAT_COPY.cancel),
      confirmText: m(CHAT_COPY.dissolveGroup),
      destructive: true,
      onConfirm: () =>
        void dissolveGroup(conversationId).then((result) => {
          reportChatResult(result);
          if (result._tag === "Success") navigation.goBack();
        }),
    });

  return (
    <SettingsScreen title={m(CHAT_COPY.groupInfo)}>
      <ScreenScrollView contentInsetAdjustmentBehavior="automatic" className="flex-1">
        <View className="gap-6 px-4 pt-2 pb-10">
          <View className="items-center gap-2 pt-2">
            <ChatGroupAvatar conversationId={summary.id} title={title} size="lg" />
            <Text textRole="headline" className="text-center text-foreground">
              {title}
            </Text>
            <Text textRole="footnote" className="text-center text-foreground-muted">
              {summary.readonlyReason !== null && role === null
                ? chatReadonlyText(summary.readonlyReason, m)
                : liveBots.length > 0
                  ? `${chatCopy.memberCount(members.length, m)} · ${chatBotCopy.aiCount(liveBots.length, m)}`
                  : chatCopy.memberCount(members.length, m)}
            </Text>
          </View>
          <ListSection>
            <ListToggleRow
              icon="bell.slash"
              label={m(CHAT_COPY.mute)}
              value={summary.muted}
              onValueChange={(muted) =>
                void setMuted({ conversationId: summary.id, muted }).then(reportChatResult)
              }
            />
          </ListSection>
          <ListSection title={m(CHAT_COPY.members)}>
            {members.map((member) => (
              <MemberRow
                key={member.userId}
                member={member}
                self={member.userId === selfId}
                external={member.userId !== selfId && isExternal(member.userId) === true}
                actions={
                  member.userId === selfId ? [] : chatMemberActions(access, member, summary.canSend)
                }
                onAction={(action) => onChatMemberAction(member, action)}
              />
            ))}
            {summary.canSend && chatGroupAllows(access, "chat.members.invite") ? (
              <ListActionRow
                icon="person.badge.plus"
                label={m(CHAT_COPY.inviteContacts)}
                onPress={() => navigation.navigate("ChatInviteContacts", { conversationId })}
              />
            ) : null}
            {manage("chat.links.manage") && summary.canSend ? (
              <ListActionRow
                icon="link"
                label={m(CHAT_COPY.inviteLink)}
                onPress={() => navigation.navigate("ChatGroupLink", { conversationId })}
              />
            ) : null}
          </ListSection>
          {liveBots.length === 0 && !(canAddBot && summary.canSend) ? null : (
            <ListSection {...(liveBots.length > 0 ? { title: m(CHAT_BOT_COPY.ais) } : {})}>
              {liveBots.map((bot) => {
                const editable = role !== null && chatCanEditBot(bot, selfId);
                const actions: Array<BotAction> = ["settings"];
                if (editable && chatBotTakesRequests(bot.status)) actions.push("pause");
                if (editable && bot.status === "paused") actions.push("resume");
                if (role !== null && chatCanRemoveBot(bot, selfId, access)) actions.push("remove");
                return (
                  <BotRow
                    key={bot.id}
                    bot={bot}
                    selfId={selfId}
                    actions={actions}
                    onAction={(action) => {
                      if (action === "settings") {
                        navigation.navigate("ChatBotSettings", { conversationId, botId: bot.id });
                      } else if (action === "remove") {
                        confirmRemoveBot(bot);
                      } else {
                        void updateBot({
                          conversationId,
                          botId: bot.id,
                          paused: action === "pause",
                        }).then(reportBotChange(bot.environmentId));
                      }
                    }}
                  />
                );
              })}
              {canAddBot && summary.canSend ? (
                <ListActionRow
                  icon="plus"
                  label={m(CHAT_BOT_COPY.addAi)}
                  onPress={() => navigation.navigate("ChatAddBot", { conversationId })}
                />
              ) : null}
            </ListSection>
          )}
          <ChatBotCapRow summary={summary} member={role !== null} />
          {group.schedules.length === 0 ? null : (
            <ListSection title={m(CHAT_BOT_COPY.schedules)}>
              {group.schedules.map((schedule) => {
                const bot = group.bots.find((item) => item.id === schedule.botId);
                const creator = summary.members.find(
                  (member) => member.userId === schedule.creatorUserId,
                );
                const input = { conversationId, botId: schedule.botId, scheduleId: schedule.id };
                const botName = bot?.name ?? "AI";
                const creatorName = chatPersonName(creator?.username ?? null, m);
                return (
                  <ScheduleRow
                    key={`${schedule.botId}:${schedule.id}`}
                    schedule={schedule}
                    botName={botName}
                    creator={creatorName}
                    canManage={
                      role !== null && chatCanManageSchedule(schedule, bot, selfId, access)
                    }
                    canConfirm={role !== null && chatCanConfirmSchedule(schedule, access)}
                    admin={chatGroupAllows(access, "chat.schedules.confirm")}
                    onConfirm={() =>
                      // The whole task, as the relay will run it, before it may.
                      Dialog.confirm({
                        title: m(CHAT_BOT_COPY.confirmScheduleTitle),
                        message: [
                          `${schedule.name} · ${botName}`,
                          `${m(CHAT_BOT_COPY.scheduleWhen)}: ${schedule.schedule}`,
                          `${m(CHAT_BOT_COPY.scheduleMadeBy)}: ${creatorName}`,
                          "",
                          `${m(CHAT_BOT_COPY.schedulePrompt)}:`,
                          schedule.prompt ?? "",
                        ].join("\n"),
                        cancelText: m(CHAT_COPY.cancel),
                        confirmText: m(CHAT_BOT_COPY.confirmSchedule),
                        onConfirm: () =>
                          void confirmSchedule({
                            ...input,
                            updatedAt: schedule.updatedAt,
                          }).then(reportChatResult),
                      })
                    }
                    onToggle={() =>
                      void setScheduleEnabled({ ...input, enabled: !schedule.enabled }).then(
                        reportChatResult,
                      )
                    }
                    onDelete={() => void deleteSchedule(input).then(reportChatResult)}
                  />
                );
              })}
            </ListSection>
          )}
          {group.invitations.length > 0 ? (
            <ListSection title={m(CHAT_COPY.waitingToAccept)}>
              {group.invitations.map((invitation) => (
                <InvitationRow
                  key={invitation.id}
                  invitation={invitation}
                  canRevoke={chatCanRevokeInvitation(invitation, access, selfId)}
                  onRevoke={() =>
                    void revokeInvitation({ conversationId, invitationId: invitation.id }).then(
                      reportChatResult,
                    )
                  }
                />
              ))}
            </ListSection>
          ) : null}
          {!group.loaded && group.error._tag === "Some" ? (
            <ChatLoadFailed failed failedText={m(CHAT_COPY.loadFailed)} />
          ) : null}
          {manage("chat.groups.update") && summary.canSend ? (
            <ListSection>
              <ListActionRow icon="pencil" label={m(CHAT_COPY.rename)} onPress={rename} />
            </ListSection>
          ) : null}
          {role !== null ? (
            <ListSection>
              {role === "owner" ? null : (
                <ListActionRow tone="danger" label={m(CHAT_COPY.leaveGroup)} onPress={leave} />
              )}
              {chatGroupAllows(access, "chat.groups.delete") ? (
                <ListActionRow
                  tone="danger"
                  label={m(CHAT_COPY.dissolveGroup)}
                  onPress={dissolve}
                />
              ) : null}
            </ListSection>
          ) : null}
        </View>
      </ScreenScrollView>
    </SettingsScreen>
  );
}

/** `ChatGroupInfo`: a group's members, waiting invitations and the ways to manage or leave it. */
export function ChatGroupInfoScreen(props: StaticScreenProps<{ readonly conversationId: string }>) {
  const m = useMessages();
  const summary = useAtomValue(chat.conversationAtom(props.route.params.conversationId));
  if (summary === null || summary.kind !== "group") {
    return (
      <SettingsScreen title={m(CHAT_COPY.groupInfo)}>
        <ScreenScrollView
          contentInsetAdjustmentBehavior="automatic"
          contentContainerClassName="flex-grow justify-center"
          className="flex-1"
        >
          <EmptyState
            variant="plain"
            title={m(CHAT_COPY.groupInfo)}
            detail={m(CHAT_COPY.conversationMissing)}
          />
        </ScreenScrollView>
      </SettingsScreen>
    );
  }
  return <GroupInfo summary={summary} />;
}
