import {
  CHAT_COPY,
  type ChatDraftReply,
  type ChatDraftReplyMention,
  type ChatMentionCandidate,
  chatPersonName,
  chatReplyMentionDraft,
  chatReplyMentionStep,
  chatReplyPreviewText,
  chatReplyTap,
} from "@t3tools/client-runtime/state/chat";
import type { ChatBot, ChatConversationSummary, ChatMessage } from "@t3tools/contracts";
import { useMessages } from "gt-react-native";
import { useEffect, useEffectEvent, useRef } from "react";
import { Pressable, View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { SymbolView } from "../../components/ui/AppSymbol";
import { appAtomRegistry } from "../../state/atom-registry";
import {
  chatDraftReplySeq,
  chatReplyChosen,
  setChatDraftReply,
  settleChatReplyChosen,
  useChatDraftReplySeq,
} from "./chatDrafts";
import { useChatSelfId } from "./chatPeople";
import { chatJumpAtom } from "./chatSearchState";

// fwai: answering a message, as on web: a chip over the composer, and a card on the sent message
// that goes to the one it answers (the search jump).

type Resolve = ReturnType<typeof useMessages>;

const chatAuthorName = (message: ChatMessage, bots: ReadonlyArray<ChatBot>, resolve: Resolve) =>
  message.authorKind === "bot"
    ? (bots.find((bot) => bot.id === message.authorId)?.name ?? "AI")
    : chatPersonName(message.authorUsername, resolve);

/** What a draft keeps of the message it answers. */
export const chatDraftReplyOf = (
  message: ChatMessage,
  bots: ReadonlyArray<ChatBot>,
  resolve: Resolve,
): ChatDraftReply => ({
  seq: message.seq,
  authorName: chatAuthorName(message, bots, resolve),
  preview: chatReplyPreviewText(message, resolve),
  ...(message.authorKind === "bot" ? { botId: message.authorId } : {}),
});

const jumpTo = (conversationId: string, seq: number) =>
  appAtomRegistry.set(chatJumpAtom, { conversationId, seq, at: Date.now() });

/**
 * A tap on a message answers it, as its Reply does, without opening the keyboard; a tap on the
 * one answered stops answering it. `replyingTo` is what the list marks. While a message is edited
 * the composer that would show the answer is hidden, so taps answer nothing.
 */
export function useChatReplyTap(
  summary: ChatConversationSummary,
  bots: ReadonlyArray<ChatBot>,
  editing: boolean,
) {
  const m = useMessages();
  const selfId = useChatSelfId();
  const replyingTo = useChatDraftReplySeq(summary.id);
  const tap = (message: ChatMessage) => {
    if (selfId === null || editing) return;
    const action = chatReplyTap({
      summary,
      message,
      selfUserId: selfId,
      replyingTo: chatDraftReplySeq(selfId, summary.id),
    });
    if (action === "none") return;
    setChatDraftReply(
      selfId,
      summary.id,
      action === "reply" ? chatDraftReplyOf(message, bots, m) : undefined,
    );
  };
  return { replyingTo: summary.canSend ? replyingTo : undefined, tap };
}

/** How long a row's tap waits to hear that a link or copy button inside it had the touch. */
const ROW_TAP_DELAY_MS = 120;
/** How long after a link or copy button had a touch a tap on its row is still that touch. */
const INNER_PRESS_MS = 500;

/**
 * An AI reply's native Markdown opens its links and copies its code itself, and the row's
 * Pressable still sees the touch, before or after. So the row waits a moment before it answers,
 * and `innerPress` (from the Markdown's own callbacks) takes the tap back.
 */
export function useChatRowTap(onTap: () => void) {
  const pending = useRef<ReturnType<typeof setTimeout> | null>(null);
  const innerAt = useRef(Number.NEGATIVE_INFINITY);
  const cancel = () => {
    if (pending.current !== null) clearTimeout(pending.current);
    pending.current = null;
  };
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- drops a waiting tap when the row unmounts
  useEffect(
    () => () => {
      if (pending.current !== null) clearTimeout(pending.current);
    },
    [],
  );
  return {
    press: () => {
      cancel();
      if (Date.now() - innerAt.current < INNER_PRESS_MS) return;
      pending.current = setTimeout(() => {
        pending.current = null;
        onTap();
      }, ROW_TAP_DELAY_MS);
    },
    innerPress: () => {
      innerAt.current = Date.now();
      cancel();
    },
  };
}

/**
 * A tap or a message's menu picks the answer outside the composer; once it changes, the `@AI`
 * answering an AI puts at the start goes in or comes out of the composer's text (`onChange`),
 * as on web. The keyboard stays as it was. `ready`: the group's AIs are known; an answer picked
 * before then (or before this composer read its draft) is named once they are.
 */
export function useChatReplyMention(props: {
  readonly conversationId: string;
  readonly replyTo: ChatDraftReply | undefined;
  readonly replyMention: ChatDraftReplyMention | undefined;
  readonly text: string;
  readonly caret: number;
  readonly candidates: ReadonlyArray<ChatMentionCandidate>;
  readonly ready: boolean;
  readonly onChange: (next: ReturnType<typeof chatReplyMentionDraft>) => void;
}) {
  const selfId = useChatSelfId();
  const handled = useRef(props.replyTo?.seq);
  const settle = useEffectEvent((replySeq: number | undefined, ready: boolean) => {
    const chosen =
      selfId !== null &&
      replySeq !== undefined &&
      chatReplyChosen(selfId, props.conversationId, replySeq);
    const step = chatReplyMentionStep({
      handled: handled.current,
      replySeq,
      chosen,
      ready,
    });
    if (step === "none") return;
    if (step === "apply" || !chosen) handled.current = replySeq;
    if (step === "apply" && selfId !== null) settleChatReplyChosen(selfId, props.conversationId);
    const next = chatReplyMentionDraft({
      text: props.text,
      caret: props.caret,
      mention: props.replyMention,
      reply: step === "apply" ? props.replyTo : undefined,
      candidates: props.candidates,
    });
    if (next.text === props.text && next.mention === props.replyMention) return;
    props.onChange(next);
  });
  const seq = props.replyTo?.seq;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the answer is set in the kept draft by the message list, outside this composer, and the group's AIs come from the relay; both edit this composer's text
  useEffect(() => settle(seq, props.ready), [seq, props.ready]);
}

/** "Replying to …" over the composer: tap to see it, ✕ to answer nothing. */
export function ChatReplyChip(props: {
  readonly conversationId: string;
  readonly reply: ChatDraftReply;
  readonly onCancel: () => void;
}) {
  const m = useMessages();
  const name = props.reply.authorName ?? chatPersonName(null, m);
  return (
    <View className="flex-row items-center gap-1.5 px-2 pb-2">
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={m(CHAT_COPY.goToRepliedMessage(name))}
        onPress={() => jumpTo(props.conversationId, props.reply.seq)}
        className="min-w-0 flex-1 flex-row items-center gap-1.5 rounded-xl bg-subtle px-2.5 py-1.5"
      >
        <SymbolView
          name="arrow.turn.left.up"
          size={12}
          tintColorClassName="accent-foreground-muted"
        />
        <Text numberOfLines={1} className="min-w-0 flex-1 text-xs text-foreground">
          {`${m(CHAT_COPY.replyingTo(name))}: ${props.reply.preview}`}
        </Text>
      </Pressable>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={m(CHAT_COPY.cancelReply)}
        hitSlop={8}
        onPress={props.onCancel}
        className="size-7 items-center justify-center rounded-full bg-subtle"
      >
        <SymbolView name="xmark" size={11} tintColorClassName="accent-foreground-muted" />
      </Pressable>
    </View>
  );
}

/**
 * The message a sent one answers; one recalled, deleted or from before the reader joined says it
 * is not there.
 */
export function ChatReplyQuote(props: {
  readonly summary: ChatConversationSummary;
  readonly seq: number;
  readonly messages: ReadonlyMap<number, ChatMessage>;
  readonly bots: ReadonlyArray<ChatBot>;
}) {
  const m = useMessages();
  const original = props.messages.get(props.seq);
  const gone = original?.recalled !== undefined || props.seq < (props.summary.readableFrom ?? 0);
  if (gone) {
    return (
      <View className="mb-1.5 rounded-xl bg-subtle px-2.5 py-1.5">
        <Text className="text-xs text-foreground-muted">{m(CHAT_COPY.repliedMessageGone)}</Text>
      </View>
    );
  }
  const name = original === undefined ? null : chatAuthorName(original, props.bots, m);
  const preview =
    original === undefined ? m(CHAT_COPY.repliedEarlierMessage) : chatReplyPreviewText(original, m);
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={m(CHAT_COPY.goToRepliedMessage(name ?? chatPersonName(null, m)))}
      onPress={() => jumpTo(props.summary.id, props.seq)}
      className="mb-1.5 rounded-xl bg-subtle px-2.5 py-1.5 active:opacity-70"
    >
      {name !== null ? (
        <Text numberOfLines={1} className="text-xs font-medium text-foreground">
          {name}
        </Text>
      ) : null}
      <Text numberOfLines={2} className="text-xs text-foreground-muted">
        {preview}
      </Text>
    </Pressable>
  );
}
