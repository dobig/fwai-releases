// fwai: the chat fixture's group AI management on the real message channel engine and
// fwaiChatBotOps.ts, against a relay in memory: every operation keeps a receipt and changes the
// fixture's memory once, no network says so at once, and stopping Reviewer's background work
// never hears back, so "Result unknown" shows after a minute.
import {
  type RelayChatBotPermissionRequestsResponse,
  RelayChatBotRefusedError,
  type RelayChatBotsResponse,
} from "@t3tools/contracts";
import {
  ChatBotPermissionsTopic,
  ChatConversationsTopic,
  ChatGroupTopic,
  ChatMessagesTopic,
  RelayClientChatBotCap,
  RelayClientChatBotChainStop,
  RelayClientChatBotDeliveryCancel,
  RelayClientChatBotDeliveryRetry,
  RelayClientChatBotPermissionCancel,
  RelayClientChatBotPermissionDecide,
  RelayClientChatBotPermissionPause,
  RelayClientChatBotRemove,
  RelayClientChatBotScheduleConfirm,
  RelayClientChatBotScheduleDelete,
  RelayClientChatBotScheduleEnable,
  RelayClientChatBotUpdate,
  RelayMessageRefusal,
  type RelayClientSyncResponse,
} from "@t3tools/contracts/fwai/relayApi";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import type * as RelayChatConversations from "../chatConversations.ts";
import * as FwaiChatBotOps from "../fwaiChatBotOps.ts";
import * as ClientSyncEngine from "../fwaiSync/clientSyncEngine.ts";
import { FIXTURE_BACKGROUND_DELIVERY_ID, FIXTURE_SELF_ID } from "./fwaiChatFixtureData.ts";

type Service = RelayChatConversations.RelayChatConversations["Service"];

export type ChatBotFixtureOps = Pick<
  Service,
  | "updateBot"
  | "setBotCap"
  | "removeBot"
  | "cancelBotDelivery"
  | "retryBotDelivery"
  | "stopBotChain"
  | "decideBotPermission"
  | "cancelBotPermission"
  | "pauseBotPermissions"
  | "setBotScheduleEnabled"
  | "deleteBotSchedule"
  | "confirmBotSchedule"
>;

type Result = RelayClientSyncResponse["results"][number];

/** What the fixture's memory refuses (actions it does not hold) reads as the generic error. */
const NOT_IN_FIXTURE = "not_in_fixture";

const isBotRefused = Schema.is(RelayChatBotRefusedError);

/** The code of a refusal the memory makes as the relay would, else the generic one. */
const refusalOf = (error: { readonly cause?: unknown }) =>
  isBotRefused(error.cause) ? error.cause.code : NOT_IN_FIXTURE;

export const onChannel = Effect.fn("FwaiChatBotFixture.onChannel")(function* (input: {
  /** The fixture's changes in memory, as the old endpoints made them. */
  readonly memory: ChatBotFixtureOps;
  readonly botsNow: (id: string) => Effect.Effect<RelayChatBotsResponse>;
  readonly cards: Effect.Effect<RelayChatBotPermissionRequestsResponse>;
  readonly online: Effect.Effect<boolean>;
}) {
  const { memory } = input;
  const receipts = new Map<string, Result>();
  const apply = (
    type: string,
    raw: unknown,
  ): Effect.Effect<unknown, FwaiChatBotOps.ChatBotOperationError> => {
    switch (type) {
      case RelayClientChatBotUpdate.type: {
        const body = raw as typeof RelayClientChatBotUpdate.body.Type;
        // Decoded, a field left out may read as present and undefined.
        const change = Object.fromEntries(
          Object.entries(body.change).filter(([, value]) => value !== undefined),
        ) as Parameters<ChatBotFixtureOps["updateBot"]>[2];
        return memory.updateBot(body.conversationId, body.botId, change);
      }
      case RelayClientChatBotCap.type: {
        const body = raw as typeof RelayClientChatBotCap.body.Type;
        return memory.setBotCap(body.conversationId, body.cap);
      }
      case RelayClientChatBotRemove.type: {
        const body = raw as typeof RelayClientChatBotRemove.body.Type;
        return memory.removeBot(body.conversationId, body.botId);
      }
      case RelayClientChatBotDeliveryCancel.type: {
        const body = raw as typeof RelayClientChatBotDeliveryCancel.body.Type;
        return memory.cancelBotDelivery(body.conversationId, body.deliveryId);
      }
      case RelayClientChatBotDeliveryRetry.type: {
        const body = raw as typeof RelayClientChatBotDeliveryRetry.body.Type;
        return memory.retryBotDelivery(body.conversationId, body.deliveryId);
      }
      case RelayClientChatBotChainStop.type: {
        const body = raw as typeof RelayClientChatBotChainStop.body.Type;
        return memory.stopBotChain(body.conversationId, body.chainId);
      }
      case RelayClientChatBotScheduleEnable.type: {
        const body = raw as typeof RelayClientChatBotScheduleEnable.body.Type;
        return memory.setBotScheduleEnabled(
          body.conversationId,
          body.botId,
          body.scheduleId,
          body.enabled,
        );
      }
      case RelayClientChatBotScheduleConfirm.type: {
        const body = raw as typeof RelayClientChatBotScheduleConfirm.body.Type;
        return memory.confirmBotSchedule(
          body.conversationId,
          body.botId,
          body.scheduleId,
          body.updatedAt,
        );
      }
      case RelayClientChatBotScheduleDelete.type: {
        const body = raw as typeof RelayClientChatBotScheduleDelete.body.Type;
        return memory.deleteBotSchedule(body.conversationId, body.botId, body.scheduleId);
      }
      case RelayClientChatBotPermissionDecide.type: {
        const body = raw as typeof RelayClientChatBotPermissionDecide.body.Type;
        return memory.decideBotPermission(body.conversationId, body.requestId, body.decision);
      }
      case RelayClientChatBotPermissionCancel.type: {
        const body = raw as typeof RelayClientChatBotPermissionCancel.body.Type;
        return memory.cancelBotPermission(body.conversationId, body.requestId);
      }
      default: {
        const body = raw as typeof RelayClientChatBotPermissionPause.body.Type;
        return memory.pauseBotPermissions(body.conversationId, body.botId, body.paused);
      }
    }
  };

  const transport: ClientSyncEngine.ClientSyncTransport = (request) =>
    Effect.gen(function* () {
      const results: Array<Result> = [];
      let lost = false;
      for (const raw of request.send) {
        const message = raw as {
          readonly id: Result["id"];
          readonly type: string;
          readonly ttlSeconds: number;
          readonly body: { readonly deliveryId?: unknown };
        };
        let result = receipts.get(message.id);
        if (result === undefined) {
          const ran =
            message.ttlSeconds === 0
              ? Option.some(RelayMessageRefusal.expired)
              : yield* apply(message.type, message.body).pipe(
                  Effect.as(Option.none<string>()),
                  Effect.catch((error) => Effect.succeedSome(refusalOf(error))),
                );
          result = Option.match(ran, {
            onNone: () => ({ id: message.id }),
            onSome: (refused) => ({ id: message.id, refused }),
          });
          receipts.set(message.id, result);
        }
        if (message.body.deliveryId === FIXTURE_BACKGROUND_DELIVERY_ID && message.ttlSeconds > 0) {
          lost = true;
        }
        results.push(result);
      }
      if (lost) return yield* new ClientSyncEngine.ClientSyncTransportFailure({ reason: "failed" });
      return {
        results,
        receive: [],
        unsupported: [],
        pending: [],
      } satisfies RelayClientSyncResponse;
    });

  const random = yield* Effect.serviceOption(SecureRandom.SecureRandom);
  const engine = yield* ClientSyncEngine.make({
    transport,
    environment: "dev",
    online: input.online,
  }).pipe(
    Effect.provideService(
      SecureRandom.SecureRandom,
      Option.getOrElse(random, () => SecureRandom.make(SecureRandom.randomBytesUnsafe)),
    ),
  );
  yield* engine.setAccount(FIXTURE_SELF_ID);
  const ops = FwaiChatBotOps.make({
    sync: engine,
    refs: {
      conversations: { topic: ChatConversationsTopic.topic, key: "" },
      botPermissions: { topic: ChatBotPermissionsTopic.topic, key: "" },
      group: (id) => ({ topic: ChatGroupTopic.topic, key: id }),
      messages: (id) => ({ topic: ChatMessagesTopic.topic, key: id }),
    },
    // Nothing falls back: this relay serves every type.
    request: () => Effect.die("The chat fixture's relay serves every group AI operation."),
    applyBots: () => Effect.void,
    // What the operation changed is the fixture's memory already.
    botsAfter: (id) => input.botsNow(id),
    cardsAfter: input.cards,
  });
  return {
    ...ops,
    decideBotPermission: (id, requestId, decision) =>
      ops.decideBotPermission(id, requestId, decision, Effect.void),
  } satisfies ChatBotFixtureOps;
});
