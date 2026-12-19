// fwai: a group chat run asks its bot's owner before a call the group list does not cover.
// The question goes out as T3's own MCP approval request, which the thread's adapter shows in the
// request's side chat like any provider approval; only the owner's answer there counts.
import {
  hashToolInput,
  type McpProviderSessions,
} from "@t3tools/provider-core/server/McpProviderSessions";
import { agentMcpToolName } from "@t3tools/shared/fwaiMcpNames";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import { McpSchema } from "effect/ai";

import type * as ChatBotStore from "../../chatBot/ChatBotStore.ts";
import * as McpClientInput from "../McpClientInput.ts";
import type * as McpInvocationContext from "../McpInvocationContext.ts";

const ARGUMENTS_MAX = 1_500;
const NOTE_MAX = 400;

const cut = (text: string, max: number) => (text.length <= max ? text : `${text.slice(0, max)}…`);

/** Who asked, as the owner knows them from the group. */
const requesterOf = (row: ChatBotStore.StoredDelivery | undefined) => {
  if (row === undefined) return "A group chat request";
  const { envelope } = row;
  const person = `@${envelope.rootUser.username ?? envelope.rootUser.userId}`;
  const group = envelope.conversation.title === null ? "" : ` in "${envelope.conversation.title}"`;
  switch (envelope.trigger.kind) {
    case "schedule":
      return `The scheduled task "${envelope.trigger.scheduleName}"${group}, made by ${person},`;
    case "agent":
      return `${envelope.trigger.botName} (another AI)${group}, for ${person},`;
    case "user":
      return `${person}${group}`;
  }
};

/** The call in a few words, for the group's "the owner did not approve" line. */
export const ownerApprovalSubject = (name: string, args: Record<string, unknown>) => {
  const { reason: _reason, ...rest } = args;
  const shown = JSON.stringify(rest);
  return shown === "{}" ? agentMcpToolName(name) : `${agentMcpToolName(name)} ${cut(shown, 200)}`;
};

/**
 * What the owner is asked, written here from the tool and its arguments. Text the AI wrote as
 * its reason is shown apart and marked as the AI's, never as what the call does.
 */
const ownerApprovalQuestion = (
  name: string,
  args: Record<string, unknown>,
  row: ChatBotStore.StoredDelivery | undefined,
) => {
  const { reason, ...rest } = args;
  const bot = row?.envelope.bot.name ?? "your AI";
  return [
    `${requesterOf(row)} asked ${bot} for something that needs your approval.`,
    `Tool: ${agentMcpToolName(name)}`,
    // Before the arguments, which can be long: a card that clips its text keeps the note.
    ...(typeof reason === "string" && reason.trim().length > 0
      ? [`AI's note (written by the AI, not checked): ${cut(reason.trim(), NOTE_MAX)}`]
      : []),
    `Arguments: ${cut(JSON.stringify(rest, null, 2), ARGUMENTS_MAX)}`,
  ].join("\n");
};

export type OwnerAnswer = "approved" | "declined" | "asked" | "unavailable" | "call_directly";

const KEY = "group-owner";
/** Long enough for a sessionless client to answer the call's own next question (push hooks). */
const APPROVED_CALL_MS = 15 * 60 * 1000;
const APPROVED_CALLS_KEPT = 256;
/**
 * Approved calls still asking a question of their own (push hooks), by thread and question: the
 * client's reply to that question goes on without asking the owner again. A call that ended is
 * not kept, so its approval cannot be sent once more.
 */
const approvedCalls = new Map<string, number>();
const isInputRequired = Schema.is(McpSchema.InputRequired);

/** Keeps the call's approval while it waits on a question of its own; drops it once it ends. */
export const followApproval =
  (key: string | undefined) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
    key === undefined
      ? effect
      : effect.pipe(
          Effect.onExit((exit) =>
            Effect.gen(function* () {
              approvedCalls.delete(key);
              if (!Exit.isSuccess(exit) || !isInputRequired(exit.value)) return;
              approvedCalls.set(key, (yield* Clock.currentTimeMillis) + APPROVED_CALL_MS);
              if (approvedCalls.size > APPROVED_CALLS_KEPT) {
                const oldest = approvedCalls.keys().next().value;
                if (oldest !== undefined) approvedCalls.delete(oldest);
              }
            }),
          ),
        );

/**
 * A sessionless client calls again with the answer to the call's own next question (a push hook,
 * after the owner approved the call): that call was approved already.
 */
const answersLaterQuestion = (context: McpSchema.McpRequestContext["Service"] | undefined) =>
  context?.inputResponses !== undefined &&
  context.inputResponses[KEY] === undefined &&
  context.requestState !== undefined &&
  !context.requestState.startsWith(`${KEY}:`);

/**
 * `tool_call` from a sessionless client stands in a client whose RPC handle dies (`clientId` 0,
 * McpHttpServer), and it cannot return a question as its answer either: only a direct call asks.
 */
const throughSessionlessToolCall = Effect.map(
  Effect.serviceOption(McpSchema.McpServerClient),
  (client) => Option.isSome(client) && client.value.clientId === 0,
);

/**
 * Asks the owner in the calling thread. Only where the thread's adapter shows T3's own requests
 * and passes on the owner's answer: any other client could answer for itself. `asked` carries
 * the question a sessionless client gets as this call's answer.
 */
export const askOwner = Effect.fn("groupChatApproval.askOwner")(function* (
  name: string,
  args: Record<string, unknown>,
  scope: McpInvocationContext.McpInvocationScope,
  row: ChatBotStore.StoredDelivery | undefined,
  sessions: McpProviderSessions["Service"] | undefined,
): Effect.fn.Return<{
  readonly answer: OwnerAnswer;
  readonly inputRequired?: McpSchema.InputRequired | undefined;
  /** With `approved`: what `followApproval` keeps while the call asks its own questions. */
  readonly approvedKey?: string | undefined;
}> {
  const thread = scope.thread;
  if (
    sessions === undefined ||
    thread === undefined ||
    !(yield* sessions.areApprovalRequestsShown(thread.providerInstanceId))
  ) {
    return { answer: "unavailable" };
  }
  const state = `${KEY}:${name}:${hashToolInput(args)}`;
  const approvedKey = `${thread.threadId}\u0000${state}`;
  const now = yield* Clock.currentTimeMillis;
  const context = Option.getOrUndefined(yield* Effect.serviceOption(McpSchema.McpRequestContext));
  if (answersLaterQuestion(context) && (approvedCalls.get(approvedKey) ?? 0) > now) {
    return { answer: "approved", approvedKey };
  }
  approvedCalls.delete(approvedKey);
  if (yield* throughSessionlessToolCall) return { answer: "call_directly" };
  const request = yield* Ref.make<McpSchema.InputRequired | undefined>(undefined);
  const answer = yield* McpClientInput.askApproval({
    key: KEY,
    state,
    message: ownerApprovalQuestion(name, args, row),
  }).pipe(Effect.provideService(McpClientInput.McpClientInput, { request, sessions }));
  switch (answer) {
    case "accepted":
      return { answer: "approved", approvedKey };
    case "asked":
      return { answer, inputRequired: yield* Ref.get(request) };
    case "unavailable":
      return { answer };
    case "declined":
    case "unconfirmed":
      return { answer: "declined" };
  }
});

/** What the run is told when the owner's answer is not yes. */
export const ownerAnswerText = (
  answer: Exclude<OwnerAnswer, "approved">,
  name: string,
  subject: string,
) => {
  switch (answer) {
    case "call_directly":
      return `This needs your owner's approval, which a call through tool_call cannot ask for: call ${agentMcpToolName(name)} directly instead.`;
    case "declined":
      return `Your owner did not approve this (they declined it, or did not answer within an hour): ${subject}. Tell the group in one line that your owner did not approve it, and end this request. Do not try another way to do it.`;
    case "unavailable":
      return `This needs your owner's approval, and this run cannot ask for it, so it was not done: ${subject}. Tell the group in one line that it needs your owner, and end this request.`;
    case "asked":
      return "Waiting for your owner's approval.";
  }
};
