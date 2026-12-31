import { useAtomValue } from "@effect/atom-react";
import { useNavigation } from "@react-navigation/native";
import {
  CHAT_COPY,
  CHAT_SEARCH_COPY,
  chatBotCopy,
  chatContactRequestCard,
  chatConversationTitle,
  chatCopy,
  chatPeer,
  chatPersonName,
  chatPreviewText,
} from "@t3tools/client-runtime/state/chat";
import type { ChatConversationSummary, ChatInvitation } from "@t3tools/contracts";
import { useMessages } from "gt-react-native";
import { useState } from "react";
import { Alert, View } from "react-native";

import { RelativeTime } from "../../components/RelativeTime";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { EmptyState } from "../../components/ui/EmptyState";
import { Menu } from "../../components/ui/Menu";
import { Notice } from "../../components/ui/Notice";
import { RowPressable } from "../../components/ui/RowPressable";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { SettingsScreen } from "../../features/settings/components/SettingsScreen";
import { SymbolView } from "../../components/ui/AppSymbol";
import { chat } from "../../state/chat";
import { useAtomCommand } from "../../state/use-atom-command";
import { ContactRequestCardView } from "./ChatContactRequestSheets";
import { useInvitationActions } from "./ChatInvitationPreviewSheet";
import { dismissChatNotice, useChatNotice } from "./chatNotice";
import {
  ChatAvatar,
  ChatGroupAvatar,
  ChatLoadFailed,
  reportChatResult,
  useChatSelfId,
} from "./chatPeople";

export function ChatUnreadBadge(props: { readonly count: number }) {
  if (props.count <= 0) return null;
  return (
    <View className="h-5 min-w-5 items-center justify-center rounded-full bg-primary px-1.5">
      <Text className="font-t3-medium text-2xs text-primary-foreground">
        {props.count > 99 ? "99+" : String(props.count)}
      </Text>
    </View>
  );
}

/** A conversation as a flat row: avatar, title and time, then the last message and unread count. */
function ConversationRow(props: {
  readonly summary: ChatConversationSummary;
  readonly unsent: boolean;
}) {
  const m = useMessages();
  const navigation = useNavigation();
  const selfId = useChatSelfId();
  const { summary } = props;
  const peer = chatPeer(summary, selfId);
  const title = chatConversationTitle(summary, selfId, m);
  const preview = chatPreviewText(summary, selfId, m);
  const unread = summary.muted ? 0 : summary.unreadCount;
  const setHidden = useAtomCommand(chat.setHidden, { reportFailure: false });
  const clear = useAtomCommand(chat.clearConversation, { reportFailure: false });
  return (
    // Long press: hide it until the next message, or delete it on this side (asked first).
    <Menu
      shouldOpenOnLongPress
      actions={[
        { id: "hide", title: m(CHAT_COPY.hideConversation), image: "eye.slash" },
        {
          id: "delete",
          title: m(CHAT_COPY.deleteConversation),
          image: "trash",
          attributes: { destructive: true },
        },
      ]}
      onPressAction={({ nativeEvent }) => {
        if (nativeEvent.event === "hide") {
          void setHidden({ conversationId: summary.id, hidden: true }).then(reportChatResult);
        }
        if (nativeEvent.event === "delete") {
          Alert.alert(
            m(CHAT_COPY.deleteConversationConfirmTitle),
            m(CHAT_COPY.deleteConversationConfirmDetail),
            [
              { text: m(CHAT_COPY.cancel), style: "cancel" },
              {
                text: m(CHAT_COPY.deleteConversation),
                style: "destructive",
                onPress: () => void clear(summary.id).then(reportChatResult),
              },
            ],
          );
        }
      }}
    >
      <RowPressable
        accessibilityRole="button"
        accessibilityLabel={[
          title,
          summary.muted ? m(CHAT_COPY.muted) : "",
          props.unsent ? m(CHAT_COPY.notSent) : "",
          preview,
        ]
          .filter(Boolean)
          .join(", ")}
        onPress={() => navigation.navigate("ChatConversation", { conversationId: summary.id })}
        className="flex-row items-center gap-3 px-5 py-3"
      >
        {peer !== undefined ? (
          <ChatAvatar userId={peer.userId} name={title} size="lg" />
        ) : (
          <ChatGroupAvatar conversationId={summary.id} title={title} size="lg" />
        )}
        <View className="min-w-0 flex-1 gap-0.5 border-b border-border-subtle pb-3">
          <View className="flex-row items-baseline gap-2">
            <Text
              textRole="body"
              numberOfLines={1}
              className={
                unread > 0
                  ? "min-w-0 flex-1 font-t3-semibold text-foreground"
                  : "min-w-0 flex-1 text-foreground"
              }
            >
              {title}
            </Text>
            {summary.muted ? (
              <SymbolView
                name="bell.slash"
                size={12}
                tintColorClassName="accent-icon-muted"
                accessibilityLabel={m(CHAT_COPY.muted)}
              />
            ) : null}
            <Text textRole="footnote" className="text-foreground-muted">
              <RelativeTime timestamp={summary.updatedAt} />
            </Text>
          </View>
          <View className="flex-row items-center gap-2">
            <Text
              textRole="footnote"
              numberOfLines={1}
              className={
                unread > 0
                  ? "min-w-0 flex-1 text-foreground"
                  : "min-w-0 flex-1 text-foreground-muted"
              }
            >
              {props.unsent ? (
                <Text className="text-danger-foreground">{`${m(CHAT_COPY.notSent)} · `}</Text>
              ) : null}
              {preview}
            </Text>
            <ChatUnreadBadge count={unread} />
          </View>
        </View>
      </RowPressable>
    </Menu>
  );
}

/** The foot of the list: conversations the person hid, read when opened, each with "Show in list". */
function HiddenConversations() {
  const m = useMessages();
  const navigation = useNavigation();
  const selfId = useChatSelfId();
  const state = useAtomValue(chat.hiddenConversationsValueAtom);
  const loadHidden = useAtomCommand(chat.loadHidden, { reportFailure: false });
  const setHidden = useAtomCommand(chat.setHidden, { reportFailure: false });
  const [open, setOpen] = useState(false);
  return (
    <View className="px-5 pt-3 pb-6">
      <RowPressable
        accessibilityRole="button"
        accessibilityState={{ expanded: open }}
        onPress={() => {
          if (!open) void loadHidden();
          setOpen(!open);
        }}
        className="flex-row items-center gap-2 py-2"
      >
        <SymbolView name="eye.slash" size={14} tintColorClassName="accent-icon-muted" />
        <Text textRole="footnote" className="flex-1 text-foreground-muted">
          {m(CHAT_COPY.hiddenConversations)}
        </Text>
        <SymbolView
          name={open ? "chevron.down" : "chevron.right"}
          size={12}
          tintColorClassName="accent-icon-muted"
        />
      </RowPressable>
      {open ? (
        state.conversations.length === 0 ? (
          <Text textRole="footnote" className="py-2 text-foreground-muted">
            {state.error._tag === "Some"
              ? m(CHAT_COPY.hiddenConversationsFailed)
              : state.loaded && !state.loading
                ? m(CHAT_COPY.noHiddenConversations)
                : m(CHAT_COPY.loading)}
          </Text>
        ) : (
          state.conversations.map((summary) => (
            <View key={summary.id} className="flex-row items-center gap-2 py-1">
              <RowPressable
                accessibilityRole="button"
                onPress={() =>
                  navigation.navigate("ChatConversation", { conversationId: summary.id })
                }
                className="min-w-0 flex-1 py-2"
              >
                <Text textRole="body" numberOfLines={1} className="text-foreground">
                  {chatConversationTitle(summary, selfId, m)}
                </Text>
              </RowPressable>
              <Button
                size="compact"
                label={m(CHAT_COPY.unhideConversation)}
                onPress={() =>
                  void setHidden({ conversationId: summary.id, hidden: false }).then(
                    reportChatResult,
                  )
                }
              />
            </View>
          ))
        )
      ) : null}
    </View>
  );
}

/** A group invitation above the conversations: open it to preview, or ignore or join here. */
function InvitationCard(props: { readonly invitation: ChatInvitation }) {
  const m = useMessages();
  const navigation = useNavigation();
  const actions = useInvitationActions();
  const [busy, setBusy] = useState<"join" | "ignore" | null>(null);
  const { invitation } = props;
  const title = invitation.title ?? m(CHAT_COPY.group);
  const detail = `${chatCopy.invitedBy(chatPersonName(invitation.inviterUsername, m), m)} · ${chatCopy.memberCount(invitation.memberCount, m)}${(invitation.botCount ?? 0) > 0 ? ` · ${chatBotCopy.aiCount(invitation.botCount!, m)}` : ""}`;
  const run = async (kind: "join" | "ignore") => {
    setBusy(kind);
    const end =
      kind === "join" ? await actions.join(invitation.id) : await actions.ignore(invitation);
    // Unknown leaves the card until the next sync shows what happened.
    if (end !== "done") setBusy(null);
  };
  return (
    <View className="mx-4 mb-3 overflow-hidden rounded-2xl border-continuous bg-grouped-card">
      <RowPressable
        accessibilityRole="button"
        accessibilityLabel={[m(CHAT_COPY.groupInvitation), title, detail].join(", ")}
        onPress={() =>
          navigation.navigate("ChatInvitationPreview", { invitationId: invitation.id })
        }
        className="flex-row items-center gap-3 px-4 pt-3 pb-2"
      >
        <ChatGroupAvatar conversationId={invitation.conversationId} title={title} size="lg" />
        <View className="min-w-0 flex-1 gap-0.5">
          <Text textRole="body" numberOfLines={1} className="font-t3-medium text-foreground">
            {title}
          </Text>
          <Text textRole="footnote" numberOfLines={2} className="text-foreground-muted">
            {detail}
          </Text>
        </View>
        <SymbolView name="chevron.right" size={14} tintColorClassName="accent-icon-muted" />
      </RowPressable>
      <View className="flex-row justify-end gap-2 px-4 pb-3">
        <Button
          size="compact"
          label={m(CHAT_COPY.ignore)}
          loading={busy === "ignore"}
          disabled={busy !== null}
          onPress={() => void run("ignore")}
        />
        <Button
          size="compact"
          tone="primary"
          label={m(CHAT_COPY.join)}
          loading={busy === "join"}
          disabled={busy !== null}
          onPress={() => void run("join")}
        />
      </View>
    </View>
  );
}

/** The Messages tab: conversations as flat rows; contacts in the bar, compose in the toolbar. */
export function FwaiChatTab() {
  const m = useMessages();
  const navigation = useNavigation();
  const state = useAtomValue(chat.conversationsValueAtom);
  const { invitations } = useAtomValue(chat.invitationsValueAtom);
  const { incoming } = useAtomValue(chat.contactRequestsValueAtom);
  const notice = useChatNotice();
  const noticeView =
    notice === null ? null : (
      <View className="px-4 pb-3">
        <Notice message={notice} onDismiss={dismissChatNotice} dismissLabel={m(CHAT_COPY.done)} />
      </View>
    );
  const refresh = useAtomCommand(chat.refresh, { reportFailure: false });
  return (
    <SettingsScreen
      title={m(CHAT_COPY.messagesTab)}
      workspaceRoot
      actions={[
        {
          accessibilityLabel: m(CHAT_SEARCH_COPY.searchMessages),
          icon: "magnifyingglass",
          onPress: () => navigation.navigate("ChatSearch", {}),
        },
        {
          accessibilityLabel: m(CHAT_COPY.contacts),
          icon: "person.2",
          onPress: () => navigation.navigate("ChatContacts"),
        },
      ]}
      refresh={{
        accessibilityLabel: m(CHAT_COPY.loading),
        onPress: () => void refresh(undefined),
      }}
    >
      {state.conversations.length === 0 && invitations.length === 0 && incoming.length === 0 ? (
        <ScreenScrollView
          contentInsetAdjustmentBehavior="automatic"
          contentContainerClassName="flex-grow justify-center"
          className="flex-1"
        >
          {noticeView}
          {state.loaded ? (
            <>
              <EmptyState
                variant="plain"
                title={m(CHAT_COPY.emptyTitle)}
                detail={m(CHAT_COPY.emptyDescription)}
                actionLabel={m(CHAT_COPY.newMessage)}
                onAction={() => navigation.navigate("ChatContacts")}
              />
              <HiddenConversations />
            </>
          ) : (
            <ChatLoadFailed
              failed={state.error._tag === "Some"}
              failedText={m(CHAT_COPY.conversationsFailed)}
            />
          )}
        </ScreenScrollView>
      ) : (
        <ScreenScrollView contentInsetAdjustmentBehavior="automatic" className="flex-1">
          {noticeView}
          {incoming.map((request) => (
            <ContactRequestCardView key={request.id} card={chatContactRequestCard(request, m)} />
          ))}
          {invitations.map((invitation) => (
            <InvitationCard key={invitation.id} invitation={invitation} />
          ))}
          {state.conversations.map((summary) => (
            <ConversationRow
              key={summary.id}
              summary={summary}
              unsent={state.unsent.has(summary.id)}
            />
          ))}
          {state.loaded ? <HiddenConversations /> : null}
        </ScreenScrollView>
      )}
    </SettingsScreen>
  );
}
