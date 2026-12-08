import * as Schema from "effect/Schema";

import { ProjectId, ThreadId } from "../baseSchemas.ts";
import { ChatConversationId } from "./chat.ts";
import { ChatBot, ChatBotId, ChatBotName, ChatBotPolicy } from "./chatBots.ts";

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
});
export type FwaiChatBotBindInput = typeof FwaiChatBotBindInput.Type;

export const FwaiChatBotUnbindInput = Schema.Struct({ botId: ChatBotId });
export type FwaiChatBotUnbindInput = typeof FwaiChatBotUnbindInput.Type;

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

/**
 * Why a thread cannot become a group's AI, or null when it can. Server and clients ask the same:
 * the server refuses the bind, the add sheets leave the thread out.
 */
export function fwaiChatBotThreadBlocker(thread: {
  readonly id: string;
  readonly archived: boolean;
  readonly lineage: { readonly relationshipToParent: "fork" | "subagent" | null };
  readonly delegatedFrom?: unknown;
  /** Shares not rejected (revoked ones are gone from the list), and an open guest link. */
  readonly liveShareCount: number;
}): FwaiChatBotBindErrorReason | null {
  if (thread.archived) return "thread_archived";
  if (thread.lineage.relationshipToParent === "subagent" || thread.delegatedFrom != null) {
    return "subagent_thread";
  }
  if (thread.id.startsWith(PERSONAL_AGENT_THREAD_PREFIX)) return "personal_agent_thread";
  if (thread.liveShareCount > 0) return "thread_shared";
  return null;
}
