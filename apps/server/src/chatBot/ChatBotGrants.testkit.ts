import {
  type ChatBot,
  type ChatBotGrant,
  type ChatBotPreset,
  chatBotPresetGrant,
  DEFAULT_CHAT_BOT_MACHINE_CEILING,
  EnvironmentId,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ChatBotGrants from "./ChatBotGrants.ts";

/** A synced bot holding `grant`, as the relay sends it. */
export const botWithGrant = (botId: string, grant: ChatBotGrant): ChatBot => ({
  id: botId,
  conversationId: "group-1",
  name: "Helper",
  ownerUserId: "owner",
  ownerUsername: "owner",
  environmentId: EnvironmentId.make("environment-1"),
  threadId: ThreadId.make("thread-bot"),
  status: "active",
  pausedReason: null,
  policy: {
    mentionPolicy: "all_members",
    selectedUserIds: [],
    runtimeModeCeiling: null,
    allowSchedules: true,
  },
  createdSeq: 1,
  lastReplySeq: null,
  createdAt: "2026-12-18T00:00:00.000Z",
  grant,
  groupPermissions: grant.chat,
});

/** Every bot holds `grant` (a preset's by default) within the default ceiling. */
export const grantsLayer = (grant: ChatBotGrant | ChatBotPreset) => {
  const held = typeof grant === "string" ? chatBotPresetGrant(grant) : grant;
  return Layer.succeed(
    ChatBotGrants.ChatBotGrants,
    ChatBotGrants.ChatBotGrants.of({
      ceiling: Effect.succeed({ ceiling: DEFAULT_CHAT_BOT_MACHINE_CEILING, isDefault: true }),
      setCeiling: (input) => Effect.succeed({ ceiling: input.ceiling, isDefault: false }),
      addRefusal: () => Effect.succeed(null),
      allowOnce: () => Effect.void,
      onceAllowed: () => Effect.succeed(new Set()),
      effective: (botId) =>
        Effect.succeed(
          ChatBotGrants.effectiveOf(botWithGrant(botId, held), DEFAULT_CHAT_BOT_MACHINE_CEILING),
        ),
    }),
  );
};
