// fwai: a thread a group chat's AI runs in never gets a guest link: whoever opened it would read
// group members' words without being in the group. The bind side refuses threads that have one.
import {
  AuthAccessWriteScope,
  EnvironmentAuthorizationError,
  WS_METHODS,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import type * as ChatBotStore from "../chatBot/ChatBotStore.ts";
import { isDeliveryThreadId } from "../chatBot/chatBotLanes.ts";

export const GROUP_AI_GUEST_LINK_MESSAGE =
  "This thread is a group chat's AI. Unbind it from the group before making a guest link.";

/** Refuses `guestShare.create` for a thread a live group AI is bound to, or a request's side chat. */
export const refuseGroupBotGuestShare = (
  chatBots: Option.Option<ChatBotStore.ChatBotStore["Service"]>,
  method: string,
  payload: unknown,
): Effect.Effect<void, EnvironmentAuthorizationError> => {
  if (method !== WS_METHODS.guestShareCreate) return Effect.void;
  const threadId =
    typeof payload === "object" && payload !== null && "threadId" in payload
      ? payload.threadId
      : undefined;
  if (typeof threadId !== "string") return Effect.void;
  const refused = Effect.fail(
    new EnvironmentAuthorizationError({
      message: GROUP_AI_GUEST_LINK_MESSAGE,
      requiredScope: AuthAccessWriteScope,
    }),
  );
  if (isDeliveryThreadId(threadId)) return refused;
  if (Option.isNone(chatBots)) return Effect.void;
  return chatBots.value.bots.pipe(
    Effect.flatMap((bots) =>
      bots.some((bot) => bot.threadId === threadId && bot.status !== "removed")
        ? refused
        : Effect.void,
    ),
  );
};
