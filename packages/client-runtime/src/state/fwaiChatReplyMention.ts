import { type ChatMentionCandidate, chatMentionRanges, chatMentionsIn } from "./chatMentions.ts";
import type { ChatDraft, ChatDraftReply, ChatDraftReplyMention } from "./fwaiChatDrafts.ts";

// fwai: an AI wakes only when named, so answering one puts `@it ` at the start of the composer,
// where the writer sees it and can delete it. Answering something else takes it back if it is
// still where it was put; an `@` the writer typed is never touched.

/**
 * Where the auto `@name` still stands at the start, with the one space after it; else null. Text
 * typed onto it that makes a longer name (`@PR` + `Writer`) is someone else's mention now.
 */
const standingLength = (
  text: string,
  mention: ChatDraftReplyMention,
  candidates: ReadonlyArray<ChatMentionCandidate>,
): number | null => {
  if (!text.startsWith(mention.text)) return null;
  const after = text.charAt(mention.text.length);
  if (after !== "" && !/\s/u.test(after)) return null;
  const longer = chatMentionRanges(text, candidates).some(
    (range) => range.start === 0 && range.end > mention.text.length,
  );
  if (longer) return null;
  return after === "" ? mention.text.length : mention.text.length + 1;
};

/** The draft with new text, keeping the auto `@` mark only while it still stands. */
export function chatDraftWithText(
  draft: ChatDraft,
  text: string,
  candidates: ReadonlyArray<ChatMentionCandidate>,
  mention: ChatDraftReplyMention | undefined = draft.replyMention,
): ChatDraft {
  const { replyMention: _replaced, ...rest } = draft;
  const kept =
    mention !== undefined && standingLength(text, mention, candidates) !== null
      ? mention
      : undefined;
  return kept === undefined ? { ...rest, text } : { ...rest, text, replyMention: kept };
}

/**
 * The composer's text once the draft answers `reply` (or nothing): the `@` put for the last
 * answer goes if it still stands, and an AI that can take requests is named at the start, unless
 * the text names it already. `caret` follows the text; after a new `@name ` it sits behind it.
 */
export function chatReplyMentionDraft(input: {
  readonly text: string;
  readonly caret: number;
  readonly mention: ChatDraftReplyMention | undefined;
  readonly reply: Pick<ChatDraftReply, "seq" | "botId"> | undefined;
  readonly candidates: ReadonlyArray<ChatMentionCandidate>;
}): {
  readonly text: string;
  readonly caret: number;
  readonly mention: ChatDraftReplyMention | undefined;
} {
  let { text, caret } = input;
  const standing =
    input.mention === undefined ? null : standingLength(text, input.mention, input.candidates);
  if (standing !== null) {
    text = text.slice(standing);
    caret = Math.max(0, caret - standing);
  }
  const botId = input.reply?.botId;
  const bot = input.candidates.find(
    (candidate) =>
      candidate.kind === "bot" && candidate.userId === botId && candidate.disabled !== true,
  );
  // Read with everyone who can be named, so `@PR Writer` is not taken for `@PR`, as on send.
  const named = chatMentionsIn(text, input.candidates).some(
    (mention) => mention.kind === "bot" && mention.id === botId,
  );
  if (input.reply === undefined || bot === undefined || named) {
    return { text, caret, mention: undefined };
  }
  // As the @ picker puts a name: `@name ` and the caret after it. The text after is kept as it
  // was, so taking the name back leaves exactly what the writer had.
  const name = `@${bot.username}`;
  return {
    text: `${name} ${text}`,
    caret: name.length + 1,
    mention: { seq: input.reply.seq, botId: bot.userId, text: name },
  };
}

/**
 * What a composer does as the answer or the group's AIs change. `handled` is the answer it last
 * settled; `chosen` says this answer was picked in this session and its `@` not put yet (one read
 * back from the phone or browser was settled before, and an `@` deleted then stays deleted).
 * Until the group's AIs are known (`ready`), a picked answer only takes the old `@` back.
 */
export function chatReplyMentionStep(input: {
  readonly handled: number | undefined;
  readonly replySeq: number | undefined;
  readonly chosen: boolean;
  readonly ready: boolean;
}): "none" | "takeBack" | "apply" {
  if (input.replySeq !== undefined && input.chosen) return input.ready ? "apply" : "takeBack";
  return input.replySeq === input.handled ? "none" : "takeBack";
}
