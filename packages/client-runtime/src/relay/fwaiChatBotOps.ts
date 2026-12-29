import {
  RelayChatBotPermissionRequestsResponse,
  RelayChatBotsResponse,
  type ChatBotGroupCap,
  type RelayChatBotPermissionDecisionRequest,
} from "@t3tools/contracts";
import {
  ChatSyncGroupBody,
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
  relayClientChatBotKeys,
  type RelayMessageTypeDefinition,
} from "@t3tools/contracts/fwai/relayApi";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import type { ChatError, RelayChatConversations } from "./chatConversations.ts";
import * as FwaiChatRelay from "./fwaiChatRelay.ts";
import { LEGACY_FAILED } from "./fwaiSync/agentSharesSync.ts";
import { checkChatOperationBody, withinTtl } from "./fwaiSync/chatOperationsSync.ts";
import {
  ClientOperationOffline,
  ClientOperationRefused,
  ClientOperationUnknown,
} from "./fwaiSync/clientOperationErrors.ts";
import {
  operationHandler,
  type OperationOutcome,
  type TopicRef,
} from "./fwaiSync/clientSyncEngine.ts";
import type { FwaiClientSyncShape } from "./fwaiSync/clientSyncService.ts";

// fwai: a group's AIs, their tasks and permission cards managed on the relay's message channel
// (`clientSync` open). What an operation answers with is read back in its own request; the old
// endpoint takes it only for a relay that does not serve the type, and only if it was never sent
// without an answer.

/** The old endpoints' failures, and on the message channel no network, no answer or a refusal. */
export type ChatBotOperationError =
  | ChatError
  | ClientOperationOffline
  | ClientOperationUnknown
  | ClientOperationRefused;

/** What an AI's owner changes, as the chat service takes it. */
export type ChatBotUpdate = Parameters<RelayChatConversations["Service"]["updateBot"]>[2];

export interface ChatBotOpsDeps {
  readonly sync: Pick<FwaiClientSyncShape, "registerOperations" | "send">;
  readonly refs: {
    readonly conversations: TopicRef;
    readonly botPermissions: TopicRef;
    readonly group: (id: string) => TopicRef;
    readonly messages: (id: string) => TopicRef;
  };
  /** An old endpoint, for the account and epoch the call runs in. */
  readonly request: <A, E extends FwaiChatRelay.FwaiChatCallError>(
    req: FwaiChatRelay.FwaiChatRequest<A, E>,
  ) => Effect.Effect<A, ChatError>;
  /** An old endpoint's answer: the group's AIs as they are now. */
  readonly applyBots: (id: string, response: RelayChatBotsResponse) => Effect.Effect<void>;
  /**
   * The group's AIs after an operation that ran, when its own response did not read them back:
   * read once more; a failure of that read is "unknown", never the operation's.
   */
  readonly botsAfter: (id: string) => Effect.Effect<RelayChatBotsResponse, ClientOperationUnknown>;
  /** The owner's cards after an operation that ran, likewise. */
  readonly cardsAfter: Effect.Effect<
    RelayChatBotPermissionRequestsResponse,
    ClientOperationUnknown
  >;
}

const isBotsResponse = Schema.is(RelayChatBotsResponse);
const isPermissionsResponse = Schema.is(RelayChatBotPermissionRequestsResponse);
const isGroupBody = Schema.is(ChatSyncGroupBody);

/** What the operation's own concluding response read back for `ref`, if it did. */
const readBackOf = (outcome: Accepted, ref: TopicRef) =>
  outcome.readBack?.find((item) => item.ref.topic === ref.topic && item.ref.key === ref.key)?.body;

/** An old endpoint answered, or failed with its own error the screens show as before. */
const legacyOutcome = <A>(effect: Effect.Effect<A, ChatError>): Effect.Effect<OperationOutcome> =>
  effect.pipe(
    Effect.map((data): OperationOutcome => ({ _tag: "Accepted", data })),
    Effect.catch((error) =>
      Effect.succeed<OperationOutcome>({ _tag: "Refused", code: LEGACY_FAILED, data: error }),
    ),
  );

type Accepted = Extract<OperationOutcome, { readonly _tag: "Accepted" }>;

/** What an operation ended in, as the old endpoints' errors would say it. */
const settled = (outcome: OperationOutcome): Effect.Effect<Accepted, ChatBotOperationError> => {
  switch (outcome._tag) {
    case "Accepted":
      return Effect.succeed(outcome);
    case "Refused":
      if (outcome.code === LEGACY_FAILED) return Effect.fail(outcome.data as ChatError);
      // Closed past its ttl: it did not run, but the person was never told it failed.
      if (outcome.code === RelayMessageRefusal.expired) {
        return Effect.fail(new ClientOperationUnknown());
      }
      return Effect.fail(new ClientOperationRefused({ code: outcome.code, message: outcome.code }));
    case "Offline":
      return Effect.fail(new ClientOperationOffline());
    case "Unknown":
    case "Replaced":
    case "Dropped":
    case "Withdrawn":
      return Effect.fail(new ClientOperationUnknown());
  }
};

export const make = (deps: ChatBotOpsDeps) => {
  const { refs, request, sync } = deps;
  const groupRefs = (id: string) => [refs.group(id), refs.messages(id), refs.conversations];
  const withCards = (id: string) => [refs.botPermissions, ...groupRefs(id)];
  /** What the operation answers with: the group's AIs, or the owner's cards. */
  const groupBack = (body: { readonly conversationId: string }) => [
    refs.group(body.conversationId),
  ];
  const cardsBack = () => [refs.botPermissions];
  const handler = <B extends { readonly conversationId: string }>(
    definition: RelayMessageTypeDefinition<B>,
    affects: (body: B) => ReadonlyArray<TopicRef>,
    legacy: (body: B) => Effect.Effect<unknown, ChatError>,
    readBack: (body: B) => ReadonlyArray<TopicRef> = groupBack,
  ) =>
    operationHandler({
      definition,
      affects,
      readBack,
      legacy: ({ body }) => legacyOutcome(legacy(body)),
    });

  sync.registerOperations([
    handler(
      RelayClientChatBotUpdate,
      (body) => groupRefs(body.conversationId),
      (body) => request(FwaiChatRelay.updateBot(body.conversationId, body.botId, body.change)),
    ),
    handler(
      RelayClientChatBotCap,
      (body) => groupRefs(body.conversationId),
      (body) => request(FwaiChatRelay.setBotCap(body.conversationId, body.cap)),
    ),
    handler(
      RelayClientChatBotRemove,
      (body) => groupRefs(body.conversationId),
      (body) => request(FwaiChatRelay.removeBot(body.conversationId, body.botId)),
    ),
    handler(
      RelayClientChatBotDeliveryCancel,
      (body) => withCards(body.conversationId),
      (body) => request(FwaiChatRelay.cancelBotDelivery(body.conversationId, body.deliveryId)),
    ),
    handler(
      RelayClientChatBotDeliveryRetry,
      (body) => groupRefs(body.conversationId),
      (body) => request(FwaiChatRelay.retryBotDelivery(body.conversationId, body.deliveryId)),
    ),
    handler(
      RelayClientChatBotChainStop,
      (body) => withCards(body.conversationId),
      (body) => request(FwaiChatRelay.stopBotChain(body.conversationId, body.chainId)),
    ),
    handler(
      RelayClientChatBotScheduleEnable,
      (body) => groupRefs(body.conversationId),
      (body) =>
        request(
          FwaiChatRelay.setBotScheduleEnabled(
            body.conversationId,
            body.botId,
            body.scheduleId,
            body.enabled,
          ),
        ),
    ),
    handler(
      RelayClientChatBotScheduleConfirm,
      (body) => groupRefs(body.conversationId),
      (body) =>
        request(
          FwaiChatRelay.confirmBotSchedule(
            body.conversationId,
            body.botId,
            body.scheduleId,
            body.updatedAt,
          ),
        ),
    ),
    handler(
      RelayClientChatBotScheduleDelete,
      (body) => groupRefs(body.conversationId),
      (body) =>
        request(FwaiChatRelay.deleteBotSchedule(body.conversationId, body.botId, body.scheduleId)),
    ),
    handler(
      RelayClientChatBotPermissionDecide,
      (body) => withCards(body.conversationId),
      (body) =>
        request(
          FwaiChatRelay.decideBotPermissionRequest(
            body.conversationId,
            body.requestId,
            body.decision,
          ),
        ),
      cardsBack,
    ),
    handler(
      RelayClientChatBotPermissionCancel,
      (body) => withCards(body.conversationId),
      (body) =>
        request(FwaiChatRelay.cancelBotPermissionRequest(body.conversationId, body.requestId)),
    ),
    handler(
      RelayClientChatBotPermissionPause,
      (body) => withCards(body.conversationId),
      (body) =>
        request(
          FwaiChatRelay.pauseBotPermissionRequests(body.conversationId, body.botId, body.paused),
        ),
      cardsBack,
    ),
  ]);

  // A body the engine cannot take (it dies on one) fails as the old endpoint's would, unsent.
  const operate = <B>(definition: RelayMessageTypeDefinition<B>, key: string, body: B) =>
    checkChatOperationBody(definition)(body).pipe(
      Effect.andThen(withinTtl(sync.send({ type: definition.type, key, body }))),
      Effect.flatMap(settled),
    );

  /**
   * The group's AIs after the operation: the old endpoint's answer, or what its own concluding
   * response read back. Once it ran, nothing after it reports a failure.
   */
  const onGroup = Effect.fn("ChatBotOps.onGroup")(function* <B>(
    id: string,
    definition: RelayMessageTypeDefinition<B>,
    key: string,
    body: B,
  ) {
    const outcome = yield* operate(definition, key, body);
    if (isBotsResponse(outcome.data)) {
      yield* deps.applyBots(id, outcome.data);
      return outcome.data;
    }
    const group = readBackOf(outcome, refs.group(id));
    if (isGroupBody(group) && group.bots !== undefined) return group.bots;
    return yield* deps.botsAfter(id);
  });

  /** The owner's cards after the operation, as `onGroup` answers with the group's AIs. */
  const onCards = Effect.fn("ChatBotOps.onCards")(function* <B>(
    definition: RelayMessageTypeDefinition<B>,
    key: string,
    body: B,
    legacyAfter: Effect.Effect<void>,
  ) {
    const outcome = yield* operate(definition, key, body);
    if (isPermissionsResponse(outcome.data)) {
      yield* legacyAfter;
      return outcome.data;
    }
    const cards = readBackOf(outcome, refs.botPermissions);
    if (isPermissionsResponse(cards)) return cards;
    return yield* deps.cardsAfter;
  });

  return {
    updateBot: (id: string, botId: string, change: ChatBotUpdate) =>
      onGroup(id, RelayClientChatBotUpdate, relayClientChatBotKeys.bot(botId), {
        conversationId: id,
        botId,
        change,
      }),
    setBotCap: (id: string, cap: ChatBotGroupCap) =>
      onGroup(id, RelayClientChatBotCap, relayClientChatBotKeys.cap(id), {
        conversationId: id,
        cap,
      }),
    removeBot: (id: string, botId: string) =>
      onGroup(id, RelayClientChatBotRemove, relayClientChatBotKeys.bot(botId), {
        conversationId: id,
        botId,
      }),
    cancelBotDelivery: (id: string, deliveryId: string) =>
      onGroup(id, RelayClientChatBotDeliveryCancel, relayClientChatBotKeys.delivery(deliveryId), {
        conversationId: id,
        deliveryId,
      }),
    retryBotDelivery: (id: string, deliveryId: string) =>
      onGroup(id, RelayClientChatBotDeliveryRetry, relayClientChatBotKeys.delivery(deliveryId), {
        conversationId: id,
        deliveryId,
      }),
    stopBotChain: (id: string, chainId: string) =>
      onGroup(id, RelayClientChatBotChainStop, relayClientChatBotKeys.chain(chainId), {
        conversationId: id,
        chainId,
      }),
    setBotScheduleEnabled: (id: string, botId: string, scheduleId: string, enabled: boolean) =>
      onGroup(
        id,
        RelayClientChatBotScheduleEnable,
        relayClientChatBotKeys.schedule(botId, scheduleId),
        { conversationId: id, botId, scheduleId, enabled },
      ),
    deleteBotSchedule: (id: string, botId: string, scheduleId: string) =>
      onGroup(
        id,
        RelayClientChatBotScheduleDelete,
        relayClientChatBotKeys.schedule(botId, scheduleId),
        { conversationId: id, botId, scheduleId },
      ),
    confirmBotSchedule: (id: string, botId: string, scheduleId: string, updatedAt: string) =>
      onGroup(
        id,
        RelayClientChatBotScheduleConfirm,
        relayClientChatBotKeys.schedule(botId, scheduleId),
        { conversationId: id, botId, scheduleId, updatedAt },
      ),
    cancelBotPermission: (id: string, requestId: string) =>
      onGroup(
        id,
        RelayClientChatBotPermissionCancel,
        relayClientChatBotKeys.permission(requestId),
        {
          conversationId: id,
          requestId,
        },
      ),
    decideBotPermission: (
      id: string,
      requestId: string,
      decision: RelayChatBotPermissionDecisionRequest,
      /** The old endpoint read the group's AIs again after it; the channel read them back. */
      legacyAfter: Effect.Effect<void>,
    ) =>
      onCards(
        RelayClientChatBotPermissionDecide,
        relayClientChatBotKeys.permission(requestId),
        { conversationId: id, requestId, decision },
        legacyAfter,
      ),
    pauseBotPermissions: (id: string, botId: string, paused: boolean) =>
      onCards(
        RelayClientChatBotPermissionPause,
        relayClientChatBotKeys.bot(botId),
        { conversationId: id, botId, paused },
        Effect.void,
      ),
  };
};
