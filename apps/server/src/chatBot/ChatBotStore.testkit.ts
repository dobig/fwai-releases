import { type ChatBotEnvelope, ThreadId } from "@t3tools/contracts";

import type * as ChatBotStore from "./ChatBotStore.ts";

/** The delivery as this environment holds it, with the bot's policy and who asked. */
export const heldDelivery = (
  deliveryId: string,
  threadId: string,
  fullAccess: boolean,
  state: ChatBotStore.StoredDelivery["state"] = "running",
): ChatBotStore.StoredDelivery => {
  const envelope: ChatBotEnvelope = {
    deliveryId,
    bot: {
      id: "bot-1",
      name: "Helper",
      threadId: ThreadId.make(threadId),
      policy: {
        mentionPolicy: "all_members",
        selectedUserIds: [],
        runtimeModeCeiling: null,
        allowSchedules: true,
        fullAccess,
      },
    },
    conversation: { id: "group-1", title: "Team" },
    chain: { id: "chain-1", hop: 1 },
    triggerSeq: 10,
    trigger: { kind: "user", userId: "alice", username: "alice", external: false },
    rootUser: { userId: "alice", username: "alice", external: false },
    context: [],
    omittedCount: 0,
    expiresAt: "2099-01-01T00:00:00.000Z",
  };
  return {
    deliveryId,
    botId: "bot-1",
    threadId,
    state,
    envelope,
    mentionBotIds: null,
    attachments: null,
    uploadsLeft: null,
    runId: null,
    updatedAt: "2026-12-18T00:00:00.000Z",
    background: null,
    progressRounds: [],
    nextReportAt: null,
    reportsSent: 0,
  };
};
