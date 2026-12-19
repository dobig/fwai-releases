import * as Schema from "effect/Schema";

import { ProjectId, ThreadId, TrimmedNonEmptyString } from "../baseSchemas.ts";
import { ChatConversationId } from "./chat.ts";
import {
  ChatBot,
  ChatBotId,
  ChatBotInstructionsFields,
  ChatBotName,
  ChatBotPolicy,
} from "./chatBots.ts";

// fwai: binding a thread of this environment to a group chat as an AI member. The client asks
// the environment, which registers the bot with the relay under its own credential, so only the
// environment's owner can put its threads in a group.

/** The group AIs on this environment, and whether it can take more. */
export const FwaiChatBotsState = Schema.Struct({
  /** fwai Connect is linked here. */
  relayLinked: Schema.Boolean,
  /** The fwai Connect tunnel runs, so the relay can post deliveries here. */
  tunnel: Schema.Boolean,
  /** As the last sync with the relay returned them. */
  bots: Schema.Array(ChatBot),
  /**
   * Threads a group AI here was ever bound to that no live (not removed, not invalid) bot holds
   * any more. Absent from servers before it.
   */
  retiredThreadIds: Schema.optional(Schema.Array(ThreadId)),
});
export type FwaiChatBotsState = typeof FwaiChatBotsState.Type;

export const FwaiChatBotBindInput = Schema.Struct({
  conversationId: ChatConversationId,
  name: ChatBotName,
  thread: Schema.Union([
    /** A new thread in this project, on its default model. */
    Schema.Struct({ kind: Schema.Literal("new"), projectId: ProjectId }),
    Schema.Struct({ kind: Schema.Literal("existing"), threadId: ThreadId }),
  ]),
  policy: Schema.optional(ChatBotPolicy),
  ...ChatBotInstructionsFields,
});
export type FwaiChatBotBindInput = typeof FwaiChatBotBindInput.Type;

export const FwaiChatBotUnbindInput = Schema.Struct({ botId: ChatBotId });
export type FwaiChatBotUnbindInput = typeof FwaiChatBotUnbindInput.Type;

export const FwaiChatBotDeliveryThreadInput = Schema.Struct({ deliveryId: TrimmedNonEmptyString });
export type FwaiChatBotDeliveryThreadInput = typeof FwaiChatBotDeliveryThreadInput.Type;

/** Where a group request ran: its topic's side chat, its own older one, or the AI's thread. */
export const FwaiChatBotDeliveryThread = Schema.Struct({ threadId: Schema.NullOr(ThreadId) });
export type FwaiChatBotDeliveryThread = typeof FwaiChatBotDeliveryThread.Type;

export const FwaiChatBotBindErrorReason = Schema.Literals([
  /** fwai Connect is not linked here, or the relay could not be reached. */
  "relay_unavailable",
  "no_tunnel",
  "name_taken",
  "thread_bound",
  "bot_limit",
  "not_member",
  "not_allowed",
  "external_not_allowed",
  "dissolved",
  "thread_not_found",
  "thread_archived",
  /** Shared with other accounts: they would read the group through it. Revoke the shares first. */
  "thread_shared",
  /** A subagent's or a delegated task's thread, which another agent drives. */
  "subagent_thread",
  /** The personal agent's threads, including work threads a colleague's request started. */
  "personal_agent_thread",
  /** In a link group, whose members read its replies and assign it work. Leave the group first. */
  "thread_linked",
  "project_not_found",
  /** The project has no default model to start the new thread on. */
  "no_default_model",
  "bot_not_found",
  "failed",
]);
export type FwaiChatBotBindErrorReason = typeof FwaiChatBotBindErrorReason.Type;

export class FwaiChatBotBindError extends Schema.TaggedError<FwaiChatBotBindError>()(
  "FwaiChatBotBindError",
  {
    reason: FwaiChatBotBindErrorReason,
  },
) {
  override get message(): string {
    return `Could not bind the group AI (${this.reason}).`;
  }
}

/**
 * Every personal agent thread: its window, request threads, and work threads, which a
 * colleague's request started and whose results go back to that colleague.
 */
const PERSONAL_AGENT_THREAD_PREFIX = "personal-agent-";

/** The side chat one group request ran in before topics (`chat-bot-delivery-<deliveryId>`). */
export const FWAI_CHAT_BOT_DELIVERY_THREAD_PREFIX = "chat-bot-delivery-";

/** The side chat of one group AI topic, whose requests it takes turn by turn. */
export const FWAI_CHAT_BOT_TOPIC_THREAD_PREFIX = "chat-bot-topic-";

export const isFwaiChatBotTopicThreadId = (threadId: string): boolean =>
  threadId.startsWith(FWAI_CHAT_BOT_TOPIC_THREAD_PREFIX);

/**
 * A group request's side chat, a topic's or an older one's: it holds group members' words like
 * its bot's thread.
 */
export const isFwaiChatBotDeliveryThreadId = (threadId: string): boolean =>
  threadId.startsWith(FWAI_CHAT_BOT_DELIVERY_THREAD_PREFIX) || isFwaiChatBotTopicThreadId(threadId);

/** The lineage fields that decide whether a thread is listed on its own. */
export interface FwaiChatBotCandidateLineage {
  readonly relationshipToParent: "fork" | "subagent" | null;
  readonly sideChat?: boolean | undefined;
  readonly workflowStep?: boolean | undefined;
}

/**
 * Why a thread cannot become a group's AI, or null when it can. Server and clients ask the same:
 * the server refuses the bind, the add sheets leave the thread out.
 */
export function fwaiChatBotThreadBlocker(thread: {
  readonly id: string;
  readonly archived: boolean;
  readonly lineage: FwaiChatBotCandidateLineage;
  readonly delegatedFrom?: unknown;
  /** Shares not rejected (revoked ones are gone from the list), and an open guest link. */
  readonly liveShareCount: number;
}): FwaiChatBotBindErrorReason | null {
  if (thread.archived) return "thread_archived";
  // Only a thread the user lists can serve a group: not a subagent, side chat (a group request's
  // included) or workflow step, which live inside another thread and could not fork their own.
  if (
    thread.lineage.relationshipToParent === "subagent" ||
    thread.lineage.sideChat === true ||
    thread.lineage.workflowStep === true ||
    thread.delegatedFrom != null ||
    isFwaiChatBotDeliveryThreadId(thread.id)
  ) {
    return "subagent_thread";
  }
  if (thread.id.startsWith(PERSONAL_AGENT_THREAD_PREFIX)) return "personal_agent_thread";
  if (thread.liveShareCount > 0) return "thread_shared";
  return null;
}
