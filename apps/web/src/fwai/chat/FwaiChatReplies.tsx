import {
  CHAT_COPY,
  type ChatDraftReply,
  chatPersonName,
  chatReplyPreviewText,
} from "@t3tools/client-runtime/state/chat";
import type { ChatBot, ChatConversationSummary, ChatMessage } from "@t3tools/contracts";
import { useMessages } from "gt-react";
import { QuoteIcon, XIcon } from "lucide-react";

import { appAtomRegistry } from "~/rpc/atomRegistry";
import { textDirection } from "~/textDirection";
import { ContextChip, ContextChipAction, ContextChipLabel } from "../../components/ContextChip";
import { chatJumpAtom } from "./chatSearchState";

// fwai: answering a message, as a thread replies to a response: a chip over the composer, and a
// card on the sent message that goes to the one it answers.

type Resolve = ReturnType<typeof useMessages>;

/** Who wrote a message, as a reply names them. */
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
});

const jumpTo = (conversationId: string, seq: number) =>
  appAtomRegistry.set(chatJumpAtom, { conversationId, seq, at: Date.now() });

/** The composer's "replying to" chip, like a thread's citation chip: goes to it, or drops it. */
export function ChatReplyChip(props: {
  readonly conversationId: string;
  readonly reply: ChatDraftReply;
  readonly onCancel: () => void;
}) {
  const m = useMessages();
  const name = props.reply.authorName ?? chatPersonName(null, m);
  const label = `${m(CHAT_COPY.replyingTo(name))}: ${props.reply.preview}`;
  return (
    <div className="mb-2 flex min-w-0">
      <ContextChip kind="citation" data-chat-reply-chip={props.reply.seq}>
        <button
          type="button"
          className="inline-flex min-w-0 items-center gap-[0.2em] self-baseline rounded-sm text-inherit focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-current"
          aria-label={m(CHAT_COPY.goToRepliedMessage(name))}
          onClick={() => jumpTo(props.conversationId, props.reply.seq)}
        >
          <QuoteIcon aria-hidden="true" />
          <ContextChipLabel className="max-w-[24em]" dir={textDirection(label)}>
            {label}
          </ContextChipLabel>
        </button>
        <ContextChipAction aria-label={m(CHAT_COPY.cancelReply)} onClick={props.onCancel}>
          <XIcon aria-hidden="true" />
        </ContextChipAction>
      </ContextChip>
    </div>
  );
}

const CARD_CLASS_NAME =
  "mb-1.5 block w-full max-w-md min-w-0 rounded-lg bg-black/10 px-2.5 py-1.5 text-start text-sm text-muted-foreground wrap-break-word dark:bg-black/35";

/**
 * The message a sent one answers, shown as a thread shows the response a message replies to;
 * one recalled, deleted or from before the reader joined says it is not there.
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
      <div className={CARD_CLASS_NAME} data-chat-reply-quote="gone">
        {m(CHAT_COPY.repliedMessageGone)}
      </div>
    );
  }
  const name = original === undefined ? null : chatAuthorName(original, props.bots, m);
  const preview =
    original === undefined ? m(CHAT_COPY.repliedEarlierMessage) : chatReplyPreviewText(original, m);
  return (
    <button
      type="button"
      className={`${CARD_CLASS_NAME} hover:bg-black/14 focus-visible:outline-2 focus-visible:outline-ring dark:hover:bg-black/50`}
      aria-label={m(CHAT_COPY.goToRepliedMessage(name ?? chatPersonName(null, m)))}
      data-chat-reply-quote={props.seq}
      onClick={() => jumpTo(props.summary.id, props.seq)}
    >
      {name !== null ? (
        <span className="block truncate text-xs font-medium text-foreground/80" dir="auto">
          {name}
        </span>
      ) : null}
      <span className="line-clamp-2" dir={textDirection(preview)}>
        {preview}
      </span>
    </button>
  );
}
