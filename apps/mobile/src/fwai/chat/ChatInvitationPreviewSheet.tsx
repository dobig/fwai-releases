import { StackActions, type StaticScreenProps, useNavigation } from "@react-navigation/native";
import {
  CHAT_BOT_COPY,
  CHAT_COPY,
  chatBotCopy,
  chatCopy,
  chatActionEnd,
  chatPersonName,
  chatRoleText,
  type ChatActionEnd,
} from "@t3tools/client-runtime/state/chat";
import type { ChatInvitation } from "@t3tools/contracts";
import { useMessages } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { ListRowLayout } from "../../components/ui/ListRowLayout";
import { ListSection } from "../../components/ui/ListSection";
import { chat } from "../../state/chat";
import { useAtomCommand } from "../../state/use-atom-command";
import { showChatNotice } from "./chatNotice";
import { ChatAvatar, ChatGroupAvatar, reportChatResult } from "./chatPeople";
import { BotAvatar } from "./chatBots";
import { ChatSheet } from "./ChatSheet";
import { useInvitationPreview } from "./useInvitationPreview";

/** Join or ignore a received group invitation; both the card and the preview sheet use these. */
export function useInvitationActions() {
  const m = useMessages();
  const navigation = useNavigation();
  const acceptInvitation = useAtomCommand(chat.acceptInvitation, { reportFailure: false });
  const declineInvitation = useAtomCommand(chat.declineInvitation, { reportFailure: false });
  return {
    join: async (
      invitationId: string,
      options?: { readonly replace?: boolean },
    ): Promise<ChatActionEnd> => {
      const result = await acceptInvitation(invitationId);
      reportChatResult(result);
      if (result._tag === "Success") {
        const params = { conversationId: result.value.id };
        if (options?.replace) navigation.dispatch(StackActions.replace("ChatConversation", params));
        else navigation.navigate("ChatConversation", params);
      }
      return chatActionEnd(result);
    },
    ignore: async (
      invitation: Pick<ChatInvitation, "id" | "inviterUsername">,
    ): Promise<ChatActionEnd> => {
      const result = await declineInvitation(invitation.id);
      reportChatResult(result);
      if (result._tag === "Success") {
        showChatNotice(
          chatCopy.ignoredInvitation(chatPersonName(invitation.inviterUsername, m), m),
        );
      }
      return chatActionEnd(result);
    },
  };
}

/** `ChatInvitationPreview`: who invited you, who is in the group, then Ignore or Join. */
export function ChatInvitationPreviewSheet(
  props: StaticScreenProps<{ readonly invitationId: string }>,
) {
  const m = useMessages();
  const navigation = useNavigation();
  const { invitationId } = props.route.params;
  const actions = useInvitationActions();
  const state = useInvitationPreview(invitationId);
  const [busy, setBusy] = useState<"join" | "ignore" | null>(null);
  const close = () => navigation.goBack();

  if (state.status !== "ready") {
    return (
      <ChatSheet title={m(CHAT_COPY.groupInvitation)} onClose={close}>
        {state.status === "loading" ? (
          <View className="pt-8">
            <AppActivityIndicator />
          </View>
        ) : (
          <Text textRole="footnote" className="pt-6 text-center text-foreground-muted">
            {m(CHAT_COPY.invitationGone)}
          </Text>
        )}
      </ChatSheet>
    );
  }
  const { invitation, members } = state.preview;
  const bots = state.preview.bots ?? [];
  const title = invitation.title ?? m(CHAT_COPY.group);
  const inviter = chatPersonName(invitation.inviterUsername, m);
  const join = async () => {
    setBusy("join");
    const end = await actions.join(invitation.id, { replace: true });
    if (end === "unknown") close();
    else if (end === "failed") setBusy(null);
  };
  const ignore = async () => {
    setBusy("ignore");
    if ((await actions.ignore(invitation)) !== "failed") close();
    else setBusy(null);
  };
  return (
    <ChatSheet
      title={m(CHAT_COPY.groupInvitation)}
      onClose={close}
      footer={
        <View className="flex-row gap-3">
          <View className="flex-1">
            <Button
              fullWidth
              label={m(CHAT_COPY.ignore)}
              loading={busy === "ignore"}
              disabled={busy !== null}
              onPress={() => void ignore()}
            />
          </View>
          <View className="flex-1">
            <Button
              fullWidth
              tone="primary"
              label={m(CHAT_COPY.joinGroup)}
              loading={busy === "join"}
              disabled={busy !== null}
              onPress={() => void join()}
            />
          </View>
        </View>
      }
    >
      <View className="items-center gap-2 pt-2">
        <ChatGroupAvatar conversationId={invitation.conversationId} title={title} size="lg" />
        <Text textRole="headline" className="text-center text-foreground">
          {title}
        </Text>
        <Text textRole="footnote" className="text-center text-foreground-muted">
          {`${chatCopy.invitedBy(inviter, m)} · ${chatCopy.memberCount(invitation.memberCount, m)}${bots.length > 0 ? ` · ${chatBotCopy.aiCount(bots.length, m)}` : ""}`}
        </Text>
      </View>
      <Text textRole="footnote" className="px-2 text-foreground-muted">
        {[
          m(CHAT_COPY.joinedNote),
          invitation.hasExternalMembers ? m(CHAT_COPY.externalMembersNote) : null,
          bots.length > 0 ? m(CHAT_BOT_COPY.joinAiNote) : null,
        ]
          .filter(Boolean)
          .join(" ")}
      </Text>
      <ListSection title={m(CHAT_COPY.members)}>
        {members.map((member) => {
          const name = chatPersonName(member.username, m);
          return (
            <ListRowLayout
              key={member.userId}
              leading={<ChatAvatar userId={member.userId} name={name} />}
              label={name}
              {...(member.external ? { description: m(CHAT_COPY.external) } : {})}
              {...(member.role === "member" ? {} : { detail: chatRoleText(member.role, m) })}
            />
          );
        })}
      </ListSection>
      {bots.length > 0 ? (
        <ListSection title={m(CHAT_BOT_COPY.ais)}>
          {bots.map((bot) => (
            <ListRowLayout
              key={`${bot.ownerUserId}:${bot.name}`}
              leading={<BotAvatar botId={`${bot.ownerUserId}:${bot.name}`} name={bot.name} />}
              label={bot.name}
              description={chatBotCopy.ownersAi(chatPersonName(bot.ownerUsername, m), m)}
            />
          ))}
        </ListSection>
      ) : null}
    </ChatSheet>
  );
}
