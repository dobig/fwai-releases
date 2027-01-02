import * as Schema from "effect/Schema";

import { ChatConversationId } from "./chat.ts";
import {
  ChatBotPermissionRequestId,
  RelayChatBotPermissionDecisionRequest,
} from "./chatBotPermissionRequests.ts";
import {
  ChatBotChainId,
  ChatBotDeliveryId,
  ChatBotId,
  ChatBotScheduleId,
  RelayChatBotCapRequest,
  RelayChatBotScheduleConfirmRequest,
  RelayChatBotUpdateRequest,
} from "./chatBots.ts";
import { RELAY_CLIENT_SYNC_ONLINE_TTL_SECONDS } from "./relayClientSync.ts";
import { defineRelayMessageType } from "./relayMessages.ts";

// fwai: a group's AIs, their tasks and permission cards managed on the clients' message channel.
// Each body is the old endpoint's path and payload; what an operation changed comes back through
// the `chat.group` and `chat.bot-permissions` topics of the same request, never in `data`.

const online = { latest: false, maxTtlSeconds: RELAY_CLIENT_SYNC_ONLINE_TTL_SECONDS } as const;
const inGroup = { conversationId: ChatConversationId };
const ofBot = { ...inGroup, botId: ChatBotId };
const ofSchedule = { ...ofBot, scheduleId: ChatBotScheduleId };
const ofDelivery = { ...inGroup, deliveryId: ChatBotDeliveryId };
const ofPermission = { ...inGroup, requestId: ChatBotPermissionRequestId };

export const RelayClientChatBotUpdate = defineRelayMessageType({
  type: "chat.bot.update",
  ...online,
  body: Schema.Struct({ ...ofBot, change: RelayChatBotUpdateRequest }),
});

export const RelayClientChatBotCap = defineRelayMessageType({
  type: "chat.bot.cap",
  ...online,
  body: Schema.Struct({ ...inGroup, ...RelayChatBotCapRequest.fields }),
});

export const RelayClientChatBotRemove = defineRelayMessageType({
  type: "chat.bot.remove",
  ...online,
  body: Schema.Struct(ofBot),
});

export const RelayClientChatBotDeliveryCancel = defineRelayMessageType({
  type: "chat.bot.delivery.cancel",
  ...online,
  body: Schema.Struct(ofDelivery),
});

export const RelayClientChatBotDeliveryRetry = defineRelayMessageType({
  type: "chat.bot.delivery.retry",
  ...online,
  body: Schema.Struct(ofDelivery),
});

export const RelayClientChatBotChainStop = defineRelayMessageType({
  type: "chat.bot.chain.stop",
  ...online,
  body: Schema.Struct({ ...inGroup, chainId: ChatBotChainId }),
});

export const RelayClientChatBotScheduleEnable = defineRelayMessageType({
  type: "chat.bot.schedule.enable",
  ...online,
  body: Schema.Struct({ ...ofSchedule, enabled: Schema.Boolean }),
});

export const RelayClientChatBotScheduleConfirm = defineRelayMessageType({
  type: "chat.bot.schedule.confirm",
  ...online,
  body: Schema.Struct({ ...ofSchedule, ...RelayChatBotScheduleConfirmRequest.fields }),
});

export const RelayClientChatBotScheduleDelete = defineRelayMessageType({
  type: "chat.bot.schedule.delete",
  ...online,
  body: Schema.Struct(ofSchedule),
});

export const RelayClientChatBotPermissionDecide = defineRelayMessageType({
  type: "chat.bot.permission.decide",
  ...online,
  body: Schema.Struct({ ...ofPermission, decision: RelayChatBotPermissionDecisionRequest }),
});

export const RelayClientChatBotPermissionCancel = defineRelayMessageType({
  type: "chat.bot.permission.cancel",
  ...online,
  body: Schema.Struct(ofPermission),
});

export const RelayClientChatBotPermissionPause = defineRelayMessageType({
  type: "chat.bot.permission.pause",
  ...online,
  body: Schema.Struct({ ...ofBot, paused: Schema.Boolean }),
});

/** The old endpoint's not-found error, as a refusal code. */
export const RELAY_CLIENT_CHAT_BOT_NOT_FOUND = "chat_bot_not_found";

/** One key per thing an operation changes, so operations on one thing keep their order. */
export const relayClientChatBotKeys = {
  bot: (botId: string) => `chat-bot:${botId}`,
  cap: (conversationId: string) => `chat-bot-cap:${conversationId}`,
  delivery: (deliveryId: string) => `chat-bot-delivery:${deliveryId}`,
  chain: (chainId: string) => `chat-bot-chain:${chainId}`,
  schedule: (botId: string, scheduleId: string) => `chat-bot-schedule:${botId}:${scheduleId}`,
  permission: (requestId: string) => `chat-bot-permission:${requestId}`,
} as const;
