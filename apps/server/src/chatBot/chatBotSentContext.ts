import type { ChatBotEnvelope } from "@t3tools/contracts";

// fwai: what a group AI's side chat already holds, so a topic's later turns carry only the
// group's new messages. Held in memory like LinkService's sent context: after a restart a
// side chat gets the whole briefing once more.

export interface ChatBotSideChatFacts {
  /** The briefing's inputs: bot and group names, the owner's instructions, the other AIs. */
  readonly briefing: string;
  /** The side chat's provider instance; another one does not carry on the conversation. */
  readonly provider: string | null;
  /** Its compaction turn items; null when they could not be read. */
  readonly compactions: number | null;
}

export interface ChatBotSentContext extends ChatBotSideChatFacts {
  /** Group messages the side chat was sent, by seq. */
  readonly seqs: ReadonlySet<number>;
}

/** Seqs kept per side chat; a delivery carries at most a few dozen. */
const SEQS_KEPT = 500;
/** Side chats remembered; the oldest is forgotten first and gets the briefing again. */
const SIDE_CHATS_KEPT = 2_000;

export const briefingOf = (envelope: ChatBotEnvelope): string =>
  JSON.stringify([
    envelope.bot.name,
    envelope.conversation.title,
    envelope.bot.instructions?.trim() ?? "",
    (envelope.groupBots ?? []).map((bot) => bot.name).toSorted(),
  ]);

/**
 * The seqs the side chat already holds, or undefined when its next turn needs the whole briefing:
 * nothing recorded, a compaction since, a changed briefing or another provider.
 */
export const alreadySent = (
  held: ChatBotSentContext | undefined,
  now: ChatBotSideChatFacts,
): ReadonlySet<number> | undefined =>
  held === undefined ||
  now.compactions === null ||
  held.compactions !== now.compactions ||
  held.briefing !== now.briefing ||
  held.provider !== now.provider
    ? undefined
    : held.seqs;

/** What the side chat holds once a turn sent with `sent` (undefined: the briefing) was taken. */
export const afterSend = (
  now: ChatBotSideChatFacts,
  sent: ReadonlySet<number> | undefined,
  envelope: ChatBotEnvelope,
): ChatBotSentContext => {
  const seqs = [...(sent ?? []), ...envelope.context.map((message) => message.seq)];
  return {
    ...now,
    seqs: new Set(seqs.toSorted((a, b) => a - b).slice(-SEQS_KEPT)),
  };
};

/** Side chats' sent context, the least recently sent forgotten past the cap. */
export const makeSentContexts = () => {
  const held = new Map<string, ChatBotSentContext>();
  return {
    get: (threadId: string) => held.get(threadId),
    set: (threadId: string, context: ChatBotSentContext) => {
      held.delete(threadId);
      held.set(threadId, context);
      if (held.size > SIDE_CHATS_KEPT) {
        const oldest = held.keys().next().value;
        if (oldest !== undefined) held.delete(oldest);
      }
    },
  };
};
