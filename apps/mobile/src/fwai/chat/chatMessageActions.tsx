import { useAtomValue } from "@effect/atom-react";
import type { MenuAction } from "@react-native-menu/menu";
import {
  CHAT_COPY,
  CHAT_MESSAGE_ACTION_COPY,
  chatCanReply,
  chatFailureText,
  chatMentionsIn,
  chatMessageActions,
  chatRecallText,
  type ChatMentionCandidate,
} from "@t3tools/client-runtime/state/chat";
import type { ChatConversationSummary, ChatMessage } from "@t3tools/contracts";
import { useMessages } from "gt-react-native";
import { type ReactNode, useRef, useState } from "react";
import { Alert, Pressable, View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { SymbolView } from "../../components/ui/AppSymbol";
import { ComposerSurface, useComposerChrome } from "../../components/ComposerSurface";
import { ComposerInlineControl } from "../../components/ComposerToolbar";
import { Menu } from "../../components/ui/Menu";
import { copyTextWithHaptic } from "../../lib/copyTextWithHaptic";
import { cn } from "../../lib/cn";
import { chat } from "../../state/chat";
import { useAtomCommand } from "../../state/use-atom-command";
import { ChatComposerPill } from "./chatComposerPill";
import { setChatDraftReply } from "./chatDrafts";
import { reportChatResult } from "./chatPeople";
import { chatDraftReplyOf } from "./chatReplies";
import { chatRowTouchMoved } from "./chatRowTouch";
import { chatFullTime } from "./chatTime";

/** The note a message taken back leaves, centred like a system message. */
export function RecalledNote(props: {
  readonly message: ChatMessage;
  readonly selfId: string | null;
}) {
  const m = useMessages();
  if (props.message.recalled === undefined) return null;
  return (
    <Text
      textRole="footnote"
      className="self-center px-4 pt-3 pb-1 text-center text-foreground-muted"
    >
      {chatRecallText(props.message.recalled, props.message.authorId, props.selfId, m)}
    </Text>
  );
}

/**
 * Long-press anywhere on a message's row: copy it, edit or recall one's own, delete as a group's
 * owner or admin. The menu's title is the message's date and time, which joined rows do not
 * show. What the time still allows is read when the finger goes down.
 */
export function MessageActionsMenu(props: {
  readonly summary: ChatConversationSummary;
  readonly message: ChatMessage;
  readonly selfId: string | null;
  readonly onEdit: (message: ChatMessage) => void;
  /** The composer answers it: marked as a pressed row is. */
  readonly replying?: boolean;
  /** A tap, which answers it (see `useChatReplyTap`). */
  readonly onTap?: () => void;
  /** fwai: after Reply set the composer to answer it, as a sheet showing the message closes. */
  readonly onReply?: () => void;
  readonly children: ReactNode;
}) {
  const m = useMessages();
  const remove = useAtomCommand(chat.deleteMessage, { reportFailure: false });
  const [touchedAt, setTouchedAt] = useState<number | null>(null);
  const touchStart = useRef({ pageX: 0, pageY: 0 });
  const { summary, message, selfId } = props;
  // Removed AIs are listed too, so an owner still deletes what one wrote.
  const groupBots = useAtomValue(chat.groupAtom(summary.id)).bots;
  const botOwnerId =
    message.authorKind === "bot"
      ? (groupBots.find((bot) => bot.id === message.authorId)?.ownerUserId ?? null)
      : null;
  const now = chatMessageActions({
    message,
    summary,
    selfUserId: selfId,
    nowMs: touchedAt ?? Date.parse(message.createdAt),
    botOwnerId,
  });
  const ever =
    touchedAt === null
      ? now
      : chatMessageActions({
          message,
          summary,
          selfUserId: selfId,
          nowMs: Date.parse(message.createdAt),
          botOwnerId,
        });
  const input = { conversationId: summary.id, seq: message.seq };
  const canReply = chatCanReply({ summary, message, selfUserId: selfId });
  const actions: Array<MenuAction> = [
    ...(canReply
      ? [{ id: "reply", title: m(CHAT_COPY.reply), image: "arrowshape.turn.up.left" }]
      : []),
    { id: "copy", title: m(CHAT_MESSAGE_ACTION_COPY.copy), image: "doc.on.doc" },
    ...(now.edit ? [{ id: "edit", title: m(CHAT_MESSAGE_ACTION_COPY.edit), image: "pencil" }] : []),
    ...(now.recall
      ? [
          {
            id: "recall",
            title: m(CHAT_MESSAGE_ACTION_COPY.recall),
            image: "arrow.uturn.backward",
          },
        ]
      : []),
    ...(now.delete
      ? [
          {
            id: "delete",
            title: m(CHAT_MESSAGE_ACTION_COPY.delete),
            image: "trash",
            attributes: { destructive: true },
          },
        ]
      : []),
    ...((ever.edit || ever.recall || ever.delete) && !now.edit && !now.recall && !now.delete
      ? [
          {
            id: "late",
            title: chatFailureText("too_late", m),
            attributes: { disabled: true },
          },
        ]
      : []),
  ];
  return (
    <Menu
      actions={actions}
      title={chatFullTime(message.createdAt)}
      shouldOpenOnLongPress
      onPressAction={({ nativeEvent }) => {
        switch (nativeEvent.event) {
          case "reply":
            if (selfId !== null) {
              setChatDraftReply(selfId, summary.id, chatDraftReplyOf(message, groupBots, m));
            }
            props.onReply?.();
            return;
          case "copy":
            copyTextWithHaptic(message.body);
            return;
          case "edit":
            props.onEdit(message);
            return;
          case "recall":
            void remove(input).then(reportChatResult);
            return;
          case "delete":
            Alert.alert(
              m(CHAT_MESSAGE_ACTION_COPY.deleteConfirmTitle),
              m(CHAT_MESSAGE_ACTION_COPY.deleteConfirmDetail),
              [
                { text: m(CHAT_COPY.cancel), style: "cancel" },
                {
                  text: m(CHAT_MESSAGE_ACTION_COPY.delete),
                  style: "destructive",
                  onPress: () => void remove(input).then(reportChatResult),
                },
              ],
            );
        }
      }}
    >
      <Pressable
        accessibilityLabel={m(CHAT_MESSAGE_ACTION_COPY.messageActions)}
        onTouchStart={(event) => {
          setTouchedAt(Date.now());
          touchStart.current = { pageX: event.nativeEvent.pageX, pageY: event.nativeEvent.pageY };
        }}
        onPress={(event) => {
          if (!chatRowTouchMoved(touchStart.current, event.nativeEvent)) props.onTap?.();
        }}
        // The long press is the menu's: without this the release would tap too.
        onLongPress={() => undefined}
        className={cn(
          "w-full rounded-xl px-2 py-1 active:bg-subtle",
          props.replying && "bg-subtle",
        )}
      >
        {props.children}
      </Pressable>
    </Menu>
  );
}

/**
 * The pill while a message is edited: a banner naming it, its text, and a save button. The draft
 * of a new message waits in the composer underneath.
 */
export function EditPill(props: {
  readonly summary: ChatConversationSummary;
  readonly message: ChatMessage;
  readonly candidates: ReadonlyArray<ChatMentionCandidate>;
  readonly onDone: () => void;
}) {
  const m = useMessages();
  const chrome = useComposerChrome();
  const edit = useAtomCommand(chat.editMessage, { reportFailure: false });
  const [draft, setDraft] = useState(props.message.body);
  const [busy, setBusy] = useState(false);
  const body = draft.trim();
  const canSave = body.length > 0 && !busy;
  const save = () => {
    if (!canSave) return;
    if (body === props.message.body) {
      props.onDone();
      return;
    }
    const mentions = chatMentionsIn(body, props.candidates);
    setBusy(true);
    void edit({
      conversationId: props.summary.id,
      seq: props.message.seq,
      body,
      ...(mentions.length > 0 ? { mentions } : {}),
    }).then((result) => {
      setBusy(false);
      reportChatResult(result);
      if (result._tag === "Success") props.onDone();
    });
  };
  return (
    <View>
      <View className="mb-2">
        <ComposerSurface
          animateLayout={false}
          style={{
            borderRadius: chrome.borderRadius,
            borderCurve: "circular",
            paddingVertical: chrome.paddingVertical,
            paddingLeft: 16,
            flexDirection: "row",
            alignItems: "center",
            gap: 8,
          }}
        >
          <SymbolView
            name="pencil"
            size={13}
            tintColorClassName="accent-icon-muted"
            type="monochrome"
          />
          <Text
            textRole="footnote"
            numberOfLines={1}
            className="min-w-0 flex-1 text-foreground-muted"
          >
            {m(CHAT_MESSAGE_ACTION_COPY.editingMessage)}
          </Text>
          <ComposerInlineControl
            size={chrome.controlSize}
            icon="xmark"
            iconOnly
            showChevron={false}
            label={m(CHAT_MESSAGE_ACTION_COPY.cancelEdit)}
            onPress={props.onDone}
          />
        </ComposerSurface>
      </View>
      <ChatComposerPill
        value={draft}
        onChangeText={setDraft}
        autoFocus
        mentionable={props.candidates}
        confirmTrailingInitial
        placeholder={m(CHAT_MESSAGE_ACTION_COPY.editingMessage)}
        sendLabel={m(CHAT_MESSAGE_ACTION_COPY.saveEdit)}
        sendIcon="checkmark"
        canSend={canSave}
        onSend={save}
      />
    </View>
  );
}
