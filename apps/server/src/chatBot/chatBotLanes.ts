import {
  type ChatBotEnvelope,
  FWAI_CHAT_BOT_DELIVERY_THREAD_PREFIX,
  FWAI_CHAT_BOT_TOPIC_THREAD_PREFIX,
  isFwaiChatBotDeliveryThreadId,
  ThreadId,
} from "@t3tools/contracts";

// fwai: how one bot's deliveries share it. Each runs in its topic's hidden side chat of the bound
// thread; requests that must not overtake each other share a serial key.

export const DELIVERY_THREAD_PREFIX = FWAI_CHAT_BOT_DELIVERY_THREAD_PREFIX;

/** The side chat a delivery ran in before topics: one id per delivery. */
export const deliveryThreadIdFor = (deliveryId: string) =>
  ThreadId.make(`${DELIVERY_THREAD_PREFIX}${deliveryId}`);

/** A topic's side chat: one id per topic, so a restart finds it again. */
export const topicThreadIdFor = (topicId: string) =>
  ThreadId.make(`${FWAI_CHAT_BOT_TOPIC_THREAD_PREFIX}${topicId}`);

export const isDeliveryThreadId = isFwaiChatBotDeliveryThreadId;

const triggerMessageOf = (envelope: ChatBotEnvelope) =>
  envelope.context.find((message) => message.seq === envelope.triggerSeq);

/**
 * Keys a delivery shares with those it must follow: its chain (bots waking each other), the
 * person it acts for (their follow-ups answer in the order asked), its own message and the one it
 * replies to (a reply waits for the request it follows up on, even one that is itself a reply),
 * and its topic, whose side chat takes one request at a time.
 */
export const serialKeysOf = (
  envelope: ChatBotEnvelope,
  topicId?: string | undefined,
): ReadonlyArray<string> => {
  const replyToSeq = triggerMessageOf(envelope)?.replyToSeq ?? null;
  return [
    `chain:${envelope.chain.id}`,
    `user:${envelope.rootUser.userId}`,
    `message:${envelope.triggerSeq}`,
    ...(replyToSeq === null ? [] : [`message:${replyToSeq}`]),
    ...(topicId === undefined ? [] : [`topic:${topicId}`]),
  ];
};

const TITLE_SNIPPET_MAX = 60;

/** Who asked and what, so the owner can tell the bound thread's side chats apart. */
export const deliveryThreadTitle = (envelope: ChatBotEnvelope): string => {
  const trigger = envelope.trigger;
  if (trigger.kind === "schedule") return trigger.scheduleName.trim() || envelope.bot.name;
  const who = (trigger.kind === "user" ? trigger.username : trigger.botName)?.trim();
  const words = (triggerMessageOf(envelope)?.body ?? "").replaceAll(/\s+/gu, " ").trim();
  const snippet =
    words.length > TITLE_SNIPPET_MAX
      ? `${words.slice(0, TITLE_SNIPPET_MAX - 1).trimEnd()}…`
      : words;
  const title = [who, snippet].filter((part) => part !== undefined && part.length > 0).join(": ");
  return title.length > 0 ? title : envelope.bot.name.trim() || "Group AI";
};
