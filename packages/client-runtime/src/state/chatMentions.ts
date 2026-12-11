import { CHAT_MENTIONS_MAX, type ChatMention } from "@t3tools/contracts";

/**
 * Someone a group message can mention: a member, or with `kind: "bot"` an AI (its id and name
 * in `userId` and `username`). A `disabled` AI is shown but cannot be picked: it is paused or
 * out of order.
 */
export interface ChatMentionCandidate {
  readonly userId: string;
  readonly username: string;
  readonly kind?: "user" | "bot";
  readonly disabled?: boolean;
}

/**
 * Characters that continue an email-like word: an `@` right after one is not a mention, so
 * `mail@alice` stays text while `请@alice` and `(@alice` mention.
 */
const WORD_CHAR = /[A-Za-z0-9._+-]/u;
/** What a username stops before: space, the end, or punctuation, Latin or CJK. */
const QUERY_CHARS = /[^\s@,.!?;:)\]}，。！？；：、）】」』》]*$/u;

/** The `@query` the caret ends, when its `@` starts a word; `start` is the `@`. */
export function chatMentionQueryAt(
  text: string,
  caret: number,
): { readonly start: number; readonly text: string } | null {
  const before = text.slice(0, caret);
  const query = QUERY_CHARS.exec(before)?.[0] ?? "";
  const at = caret - query.length - 1;
  if (at < 0 || before[at] !== "@") return null;
  if (at > 0 && WORD_CHAR.test(before[at - 1]!)) return null;
  return { start: at, text: query };
}

/** Candidates whose username starts with the query, ignoring case. */
export function chatMentionMatches<C extends ChatMentionCandidate>(
  candidates: ReadonlyArray<C>,
  query: string,
): ReadonlyArray<C> {
  const needle = query.toLowerCase();
  return candidates.filter((candidate) => candidate.username.toLowerCase().startsWith(needle));
}

/** The draft with `@username ` in place of the query at the caret, and the caret after it. */
export function chatInsertMention(
  text: string,
  caret: number,
  query: { readonly start: number },
  username: string,
): { readonly text: string; readonly caret: number } {
  const inserted = `@${username} `;
  const rest = text.slice(caret).replace(/^\s/u, "");
  return {
    text: text.slice(0, query.start) + inserted + rest,
    caret: query.start + inserted.length,
  };
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

interface MentionRange {
  readonly start: number;
  readonly end: number;
  readonly candidate: ChatMentionCandidate;
}

/**
 * Where each candidate's `@username` stands in the body: the `@` starts a word, the name ends
 * before anything that could continue it, and case does not matter, as names are unique without
 * case on the relay. Longer names claim their text first, so `@PR Reviewer` never also names `PR`.
 */
function mentionRanges(
  body: string,
  candidates: ReadonlyArray<ChatMentionCandidate>,
): ReadonlyArray<MentionRange> {
  const claimed: Array<MentionRange> = [];
  const overlaps = (start: number, end: number) =>
    claimed.some((range) => start < range.end && range.start < end);
  const byLength = [...candidates.keys()].sort(
    (a, b) => candidates[b]!.username.length - candidates[a]!.username.length,
  );
  for (const index of byLength) {
    const candidate = candidates[index]!;
    if (candidate.username.length === 0) continue;
    const name = escapeRegExp(candidate.username);
    const pattern = new RegExp(
      `(?:^|[^A-Za-z0-9._+\\-])(@${name})(?=$|[^A-Za-z0-9_+\\-.]|\\.(?![A-Za-z0-9_]))`,
      "giu",
    );
    for (const match of body.matchAll(pattern)) {
      const start = match.index + match[0].length - match[1]!.length;
      const end = start + match[1]!.length;
      if (overlaps(start, end)) continue;
      claimed.push({ start, end, candidate });
    }
  }
  return claimed.sort((a, b) => a.start - b.start);
}

/**
 * Everyone whose `@username` stands in the body, typed or picked, once each and at most as many
 * as one message may carry.
 */
export function chatMentionsIn(
  body: string,
  candidates: ReadonlyArray<ChatMentionCandidate>,
): ReadonlyArray<ChatMention> {
  const found = new Set(
    mentionRanges(body, candidates).map(
      (range) => `${range.candidate.kind ?? "user"}:${range.candidate.userId}`,
    ),
  );
  const mentions: Array<ChatMention> = [];
  for (const candidate of candidates) {
    if (mentions.length >= CHAT_MENTIONS_MAX) break;
    const kind = candidate.kind ?? "user";
    const key = `${kind}:${candidate.userId}`;
    if (!found.has(key) || mentions.some((it) => `${it.kind}:${it.id}` === key)) continue;
    mentions.push({ kind, id: candidate.userId });
  }
  return mentions;
}

/** A `@name` in a draft that will mention someone when sent; `source` is its text. */
export interface ChatMentionRange {
  readonly start: number;
  readonly end: number;
  readonly source: string;
  readonly candidate: ChatMentionCandidate;
}

/** Where the draft names those it will mention when sent, so it marks no more than it sends. */
export function chatMentionRanges(
  body: string,
  candidates: ReadonlyArray<ChatMentionCandidate>,
): ReadonlyArray<ChatMentionRange> {
  const sent = new Set(chatMentionsIn(body, candidates).map((it) => `${it.kind}:${it.id}`));
  return mentionRanges(body, candidates)
    .filter((range) => sent.has(`${range.candidate.kind ?? "user"}:${range.candidate.userId}`))
    .map((range) => ({ ...range, source: body.slice(range.start, range.end) }));
}

/**
 * The ranges a composer draws as mentions. One at the very end is still being typed (`@Ali`
 * may become `@Alice` or `@Alicex`), so it counts only once `confirmed` held it, as when the
 * picker's trailing space was deleted again.
 */
export function chatComposerMentionRanges(
  body: string,
  candidates: ReadonlyArray<ChatMentionCandidate>,
  confirmed: ReadonlyArray<ChatMentionRange>,
): ReadonlyArray<ChatMentionRange> {
  return chatMentionRanges(body, candidates).filter(
    (range) =>
      range.end < body.length ||
      confirmed.some(
        (it) => it.start === range.start && it.end === range.end && it.source === range.source,
      ),
  );
}

/** A piece of a message's text: plain, or someone it mentions, marked when that is the reader. */
export type ChatMentionSpan =
  | { readonly kind: "text"; readonly text: string }
  | {
      readonly kind: "mention";
      readonly text: string;
      readonly mention: ChatMention;
      readonly self: boolean;
    };

/**
 * The people and AIs a message mentions, with the names its text uses for them: members from
 * the conversation, AIs from the group. A mention whose name is not known is left out.
 */
export function chatMentionTargets(
  mentions: ReadonlyArray<ChatMention>,
  members: ReadonlyArray<{ readonly userId: string; readonly username: string | null }>,
  bots: ReadonlyArray<{ readonly id: string; readonly name: string }>,
): ReadonlyArray<ChatMentionCandidate> {
  return mentions.flatMap((mention): Array<ChatMentionCandidate> => {
    const username =
      mention.kind === "bot"
        ? bots.find((bot) => bot.id === mention.id)?.name
        : (members.find((member) => member.userId === mention.id)?.username ?? undefined);
    return username === undefined ? [] : [{ userId: mention.id, username, kind: mention.kind }];
  });
}

/**
 * A message's text cut into plain text and the `@name`s of those it mentions, so both clients
 * mark them alike. Only the message's own mentions count; any other `@word` stays text.
 */
export function chatMentionSpans(
  body: string,
  targets: ReadonlyArray<ChatMentionCandidate>,
  selfUserId: string | null,
): ReadonlyArray<ChatMentionSpan> {
  const spans: Array<ChatMentionSpan> = [];
  let at = 0;
  for (const range of mentionRanges(body, targets)) {
    if (range.start > at) spans.push({ kind: "text", text: body.slice(at, range.start) });
    const kind = range.candidate.kind ?? "user";
    spans.push({
      kind: "mention",
      text: body.slice(range.start, range.end),
      mention: { kind, id: range.candidate.userId },
      self: kind === "user" && range.candidate.userId === selfUserId,
    });
    at = range.end;
  }
  if (at < body.length) spans.push({ kind: "text", text: body.slice(at) });
  return spans;
}
