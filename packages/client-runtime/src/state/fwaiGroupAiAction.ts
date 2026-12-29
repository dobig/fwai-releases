// fwai: the `group_ai` client action. What the relay takes only from the AI owner's (or a group
// admin's) own account runs here, through the same chat service the chat screens use, so the
// screens show the change too.
import {
  type FwaiClientGroupAiOperation,
  type FwaiGroupAiGroupView,
  mergedChatBotPolicy,
  type RelayChatBotsResponse,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { type Atom, AtomRegistry } from "effect/reactivity";

import * as RelayChatConversations from "../relay/chatConversations.ts";
import { isClientOperationUnknown } from "../relay/fwaiSync/clientOperationErrors.ts";
import type { FwaiClientActionOutcome } from "./fwaiClientActions.ts";

export class FwaiGroupAiBotMissingError extends Schema.TaggedError<FwaiGroupAiBotMissingError>()(
  "FwaiGroupAiBotMissingError",
  { botId: Schema.String },
) {}

const tagOf = (error: unknown) =>
  typeof error === "object" && error !== null && "_tag" in error ? String(error._tag) : undefined;

/** Read by the agent, not shown to people. */
const AGENT_TEXT = {
  stale:
    "The app's signed-in account changed while this ran; nothing more was done. Read again and retry.",
  signedOut: "The app is not signed in to its fwai account; the user signs in there first.",
  token: "The app could not get its account's relay token",
  offline: "The relay could not be reached from the app (offline).",
  unknown:
    "The app sent it but no answer came back, so it may or may not have happened. Read the group again before retrying.",
  signing: "The app could not sign its relay request",
  refused: "The relay refused it with this account",
  missing: "The group has no such AI",
};

/** What the agent is told when a call fails, by its cause. */
export const fwaiGroupAiFailureText = (error: unknown): string => {
  const tag = tagOf(error);
  if (tag === "FwaiGroupAiBotMissingError") {
    return `${AGENT_TEXT.missing}: ${(error as FwaiGroupAiBotMissingError).botId}.`;
  }
  if (tag === "ChatStaleError") return AGENT_TEXT.stale;
  if (isClientOperationUnknown(error)) return AGENT_TEXT.unknown;
  const reason = (error as { readonly reason?: unknown } | null | undefined)?.reason;
  if (tag === "ConnectionBlockedError" && reason === "authentication") return AGENT_TEXT.signedOut;
  if (tag === "ConnectionBlockedError" || tag === "ConnectionTransientError") {
    return `${AGENT_TEXT.token} (${String(reason)}).`;
  }
  const failure = RelayChatConversations.chatFailure(error);
  if (failure === "offline" || failure === "no_network") return AGENT_TEXT.offline;
  if (tag?.startsWith("ManagedRelay") === true && tag !== "ManagedRelayRequestFailedError") {
    return `${AGENT_TEXT.signing} (${tag}).`;
  }
  return `${AGENT_TEXT.refused} (${failure}).`;
};

const viewOf = (conversationId: string, response: RelayChatBotsResponse): FwaiGroupAiGroupView => ({
  conversationId,
  bots: response.bots,
  deliveries: response.deliveries,
  failedDeliveries: response.failedDeliveries ?? [],
  schedules: response.schedules,
});

/** Runs one operation with the signed-in account; answers with each group it touched as it is now. */
const runFwaiGroupAiOperation = Effect.fn("fwai.clientActions.groupAi")(function* (
  operation: FwaiClientGroupAiOperation,
) {
  const chat = yield* RelayChatConversations.RelayChatConversations;
  switch (operation.op) {
    case "read":
      // One group the account left or cannot read does not hide the others.
      return yield* Effect.forEach(
        operation.conversationIds,
        (conversationId) =>
          chat.readBots(conversationId).pipe(
            Effect.map((response) => viewOf(conversationId, response)),
            Effect.catch((error) =>
              Effect.succeed<FwaiGroupAiGroupView>({
                conversationId,
                bots: [],
                deliveries: [],
                failedDeliveries: [],
                schedules: [],
                error: fwaiGroupAiFailureText(error),
              }),
            ),
          ),
        { concurrency: 4 },
      );
    case "update_bot": {
      const { policy, ...rest } = operation.change;
      let change: Parameters<typeof chat.updateBot>[2] = rest;
      if (policy !== undefined) {
        // As the chat screens do: the policy as the relay holds it now, with these fields set.
        const live = yield* chat.readBots(operation.conversationId);
        const bot = live.bots.find((candidate) => candidate.id === operation.botId);
        if (bot === undefined) {
          return yield* new FwaiGroupAiBotMissingError({ botId: operation.botId });
        }
        change = { ...rest, policy: mergedChatBotPolicy(bot.policy, policy) };
      }
      const response = yield* chat.updateBot(operation.conversationId, operation.botId, change);
      return [viewOf(operation.conversationId, response)];
    }
    case "cancel_delivery":
    case "retry_delivery": {
      const response = yield* (
        operation.op === "cancel_delivery" ? chat.cancelBotDelivery : chat.retryBotDelivery
      )(operation.conversationId, operation.deliveryId);
      return [viewOf(operation.conversationId, response)];
    }
    case "stop_chain":
      return [
        viewOf(
          operation.conversationId,
          yield* chat.stopBotChain(operation.conversationId, operation.chainId),
        ),
      ];
    case "schedule_enabled":
      return [
        viewOf(
          operation.conversationId,
          yield* chat.setBotScheduleEnabled(
            operation.conversationId,
            operation.botId,
            operation.scheduleId,
            operation.enabled,
          ),
        ),
      ];
    case "schedule_confirm":
      return [
        viewOf(
          operation.conversationId,
          yield* chat.confirmBotSchedule(
            operation.conversationId,
            operation.botId,
            operation.scheduleId,
            operation.updatedAt,
          ),
        ),
      ];
    case "schedule_delete":
      return [
        viewOf(
          operation.conversationId,
          yield* chat.deleteBotSchedule(
            operation.conversationId,
            operation.botId,
            operation.scheduleId,
          ),
        ),
      ];
  }
});

/** The outcome a client sends back: the groups, or why the call failed. */
export const fwaiGroupAiOutcome = (
  operation: FwaiClientGroupAiOperation,
): Effect.Effect<FwaiClientActionOutcome, never, RelayChatConversations.RelayChatConversations> =>
  runFwaiGroupAiOperation(operation).pipe(
    Effect.map((groups): FwaiClientActionOutcome => ({
      type: "ok",
      result: { action: "group_ai", groups },
    })),
    Effect.catch((error) =>
      Effect.succeed<FwaiClientActionOutcome>({
        type: "error",
        message: fwaiGroupAiFailureText(error),
      }),
    ),
  );

/** For a client's handler: runs the operation in the client's connection runtime. */
export const runFwaiGroupAiClientAction = <R, E>(
  input: {
    readonly registry: AtomRegistry.AtomRegistry;
    readonly runtime: Atom.AtomRuntime<RelayChatConversations.RelayChatConversations | R, E>;
  },
  operation: FwaiClientGroupAiOperation,
): Promise<FwaiClientActionOutcome> =>
  Effect.runPromise(
    AtomRegistry.getResult(input.registry, input.runtime).pipe(
      Effect.flatMap((context) => fwaiGroupAiOutcome(operation).pipe(Effect.provide(context))),
    ),
  );
