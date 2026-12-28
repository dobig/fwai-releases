import * as Schema from "effect/Schema";

import {
  IsoDateTime,
  MessageId,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
} from "../baseSchemas.ts";
import { ModelSelection } from "../modelSelection.ts";
import { ChatConversationId } from "./chat.ts";
import {
  ChatBot,
  ChatBotId,
  ChatBotInstructionsFields,
  ChatBotName,
  ChatBotPolicy,
} from "./chatBots.ts";
import {
  ChatBotGrantWriteFields,
  ChatBotHighRiskConfirmation,
  ChatBotMachineCeiling,
} from "./chatBotGrants.ts";
import {
  CHAT_BOT_PERMISSION_REQUEST_ITEMS_MAX,
  ChatBotPermissionRequestId,
} from "./chatBotPermissionRequests.ts";
import { FwaiPermissionId } from "./permissions.ts";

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
  /**
   * A new bot thread takes the owner's model (`thread.new.modelSelection`), and every request runs
   * on the bot thread's model as it is then. Absent from servers before it.
   */
  modelPick: Schema.optional(Schema.Boolean),
});
export type FwaiChatBotsState = typeof FwaiChatBotsState.Type;

export const FwaiChatBotBindInput = Schema.Struct({
  conversationId: ChatConversationId,
  name: ChatBotName,
  thread: Schema.Union([
    /** A new thread in this project, on `modelSelection` or else the model picked for it. */
    Schema.Struct({
      kind: Schema.Literal("new"),
      projectId: ProjectId,
      modelSelection: Schema.optional(ModelSelection),
    }),
    Schema.Struct({ kind: Schema.Literal("existing"), threadId: ThreadId }),
  ]),
  policy: Schema.optional(ChatBotPolicy),
  ...ChatBotInstructionsFields,
  /** The group grant, set when the bot is added (the relay keeps it). */
  ...ChatBotGrantWriteFields,
  /**
   * What the grant holds past this environment's machine ceiling, which the owner confirmed adding
   * to it: the ceiling grows by it once the bot is added.
   */
  machineCeilingAdd: Schema.optional(ChatBotMachineCeiling),
});
export type FwaiChatBotBindInput = typeof FwaiChatBotBindInput.Type;

/** This environment's machine ceiling for its group AIs, for its owner. */
export const FwaiChatBotMachineCeilingState = Schema.Struct({
  ceiling: ChatBotMachineCeiling,
  /** Never set here: the default (every machine permission a 开发 bot may ask for) applies. */
  isDefault: Schema.Boolean,
});
export type FwaiChatBotMachineCeilingState = typeof FwaiChatBotMachineCeilingState.Type;

export const FwaiChatBotSetMachineCeilingInput = Schema.Struct({
  ceiling: ChatBotMachineCeiling,
  /** True: the ceiling grows by `ceiling`, nothing taken away; else `ceiling` replaces it. */
  add: Schema.optional(Schema.Boolean),
  /** Each ★ permission the ceiling gains, confirmed by the owner one by one. */
  confirmHighRisk: Schema.optional(ChatBotHighRiskConfirmation),
});
export type FwaiChatBotSetMachineCeilingInput = typeof FwaiChatBotSetMachineCeilingInput.Type;

/**
 * "Only this once" for machine-side permissions past the ceiling: the owner's environment lets the
 * card's continuations use them, once each, and keeps nothing (a restart drops it). The ceiling
 * and the grant stay as they are.
 */
export const FwaiChatBotAllowOnceInput = Schema.Struct({
  botId: ChatBotId,
  requestId: ChatBotPermissionRequestId,
  /** The card's asking deliveries: each one's single continuation may use it. */
  deliveryIds: Schema.Array(TrimmedNonEmptyString.check(Schema.isMaxLength(36))).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(50),
  ),
  fwai: Schema.Array(FwaiPermissionId).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(CHAT_BOT_PERMISSION_REQUEST_ITEMS_MAX),
  ),
  /** The card's expiry: unused by then, it is gone. */
  expiresAt: IsoDateTime,
  /** Each ★ permission in `fwai`, confirmed by the owner one by one. */
  confirmHighRisk: Schema.optional(ChatBotHighRiskConfirmation),
});
export type FwaiChatBotAllowOnceInput = typeof FwaiChatBotAllowOnceInput.Type;

export const FwaiChatBotUnbindInput = Schema.Struct({ botId: ChatBotId });
export type FwaiChatBotUnbindInput = typeof FwaiChatBotUnbindInput.Type;

export const FwaiChatBotDeliveryThreadInput = Schema.Struct({
  deliveryId: TrimmedNonEmptyString,
  /** When the group message it is opened from was sent: picks which of its answers that is. */
  sentAt: Schema.optional(IsoDateTime),
});
export type FwaiChatBotDeliveryThreadInput = typeof FwaiChatBotDeliveryThreadInput.Type;

/**
 * Where a group request ran: its topic's side chat, its own older one, or the AI's thread. An
 * older server sends neither message id; the client then opens the thread as it is.
 */
export const FwaiChatBotDeliveryThread = Schema.Struct({
  threadId: Schema.NullOr(ThreadId),
  /** The answer there that the group message carries, the closest in time of the request's. */
  replyMessageId: Schema.optional(MessageId),
  /** The request's own message there, when it has no answer. */
  requestMessageId: Schema.optional(MessageId),
});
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
  /** The chosen model's provider is not enabled here or in the project. */
  "model_provider_disabled",
  /** The chosen model's provider is enabled but not ready (signed out, missing or still checking). */
  "model_provider_not_ready",
  "bot_not_found",
  /** A grant or cap naming a permission no bot may hold. */
  "not_grantable",
  /** A grant or cap adding ★ permissions not confirmed one by one. */
  "unconfirmed_high_risk",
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
