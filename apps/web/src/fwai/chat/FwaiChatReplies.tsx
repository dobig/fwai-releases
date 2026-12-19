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
import { useMessages } from "gt-react";
import { QuoteIcon, XIcon } from "lucide-react";
import {
  type MouseEvent,
  type RefObject,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
} from "react";

import { appAtomRegistry } from "~/rpc/atomRegistry";
import { textDirection } from "~/textDirection";
import { ContextChip, ContextChipAction, ContextChipLabel } from "../../components/ContextChip";
import {
  chatDraftReplySeq,
  chatReplyChosen,
  setChatDraftReply,
  settleChatReplyChosen,
  useChatDraftReplySeq,
} from "./chatDrafts";
import { useChatSelfId } from "./chatPeople";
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
  ...(message.authorKind === "bot" ? { botId: message.authorId } : {}),
});

const jumpTo = (conversationId: string, seq: number) =>
  appAtomRegistry.set(chatJumpAtom, { conversationId, seq, at: Date.now() });

/** What inside a message does a click of its own: links, buttons, media, mentions. */
const OWN_CLICK =
  "a, button, input, textarea, select, label, summary, video, audio, [role='button'], [data-chat-mention]";

/**
 * A plain click on a message row: not on something in it with a click of its own, not one that
 * ended a text selection, and not from a popup the row opened (React events cross portals).
 */
const chatRowClickAnswers = (event: MouseEvent<HTMLElement>) => {
  const target = event.target;
  if (!(target instanceof Element) || !event.currentTarget.contains(target)) return false;
  if (event.button !== 0 || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) {
    return false;
  }
  if (target.closest(OWN_CLICK) !== null) return false;
  return window.getSelection()?.isCollapsed ?? true;
};

/**
 * A click on a message answers it, as its Reply does, and typing goes on in the composer; a click
 * on the one answered stops answering it. `replyingTo` is what the timeline marks. While a message
 * is edited the composer that would show the answer is hidden, so clicks answer nothing.
 */
export function useChatReplyTap(
  summary: ChatConversationSummary,
  bots: ReadonlyArray<ChatBot>,
  editing: boolean,
) {
  const m = useMessages();
  const selfId = useChatSelfId();
  const replyingTo = useChatDraftReplySeq(summary.id);
  const tap = (message: ChatMessage, event: MouseEvent<HTMLElement>) => {
    if (selfId === null || editing || !chatRowClickAnswers(event)) return;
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
    if (action === "reply") {
      document.querySelector<HTMLTextAreaElement>("[data-chat-composer-body] textarea")?.focus();
    }
  };
  return { replyingTo: summary.canSend ? replyingTo : undefined, tap };
}

/**
 * A click or a message's menu picks the answer outside the composer; once it changes, the `@AI`
 * answering an AI puts at the start goes in or comes out of the composer's text (`onChange`), and
 * the caret lands after a new one. `ready`: the group's AIs are known, so whether the answer is
 * an AI's that can be named is too; an answer picked before then is named once they are.
 */
export function useChatReplyMention(props: {
  readonly conversationId: string;
  readonly replyTo: ChatDraftReply | undefined;
  readonly replyMention: ChatDraftReplyMention | undefined;
  readonly text: string;
  readonly caret: number;
  readonly candidates: ReadonlyArray<ChatMentionCandidate>;
  readonly ready: boolean;
  readonly textareaRef: RefObject<HTMLTextAreaElement | null>;
  readonly onChange: (next: ReturnType<typeof chatReplyMentionDraft>) => void;
}) {
  const selfId = useChatSelfId();
  const handled = useRef(props.replyTo?.seq);
  /** Where the caret goes once the new text is in the DOM; `cancel`: no answer is left. */
  const placeCaret = useRef<{ readonly at: number; readonly cancel: boolean } | null>(null);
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
    if (next.text !== props.text) {
      placeCaret.current = { at: next.caret, cancel: props.replyTo === undefined };
    }
    props.onChange(next);
  });
  const seq = props.replyTo?.seq;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the answer is set in the kept draft by the message list, outside this composer, and the group's AIs come from the relay; both edit this composer's text
  useEffect(() => settle(seq, props.ready), [seq, props.ready]);
  // No dependency list: the caret waits for the render that puts the new text in the DOM, which
  // the ref alone marks (a `[props.text]` list is refused by the effect-dependency lint).
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a new value puts the textarea's caret at the end; once it is in the DOM this moves it behind the `@AI `
  useLayoutEffect(() => {
    const place = placeCaret.current;
    if (place === null) return;
    placeCaret.current = null;
    const textarea = props.textareaRef.current;
    if (textarea === null) return;
    // A cancel leaves an unfocused textarea alone: moving its caret can focus it (WebKit) and open
    // a keyboard. A menu's Reply hands focus back only after the menu closes, so it still moves.
    if (place.cancel && textarea.ownerDocument.activeElement !== textarea) return;
    textarea.setSelectionRange(place.at, place.at);
  });
}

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
