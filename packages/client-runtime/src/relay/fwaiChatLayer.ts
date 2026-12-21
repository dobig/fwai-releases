import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as RelayChat from "./chat.ts";
import * as RelayChatConversations from "./chatConversations.ts";

const relayLayer = RelayChatConversations.layer.pipe(Layer.provideMerge(RelayChat.layer));

/**
 * fwai: chat from somewhere other than the relay, in place of `relayLayer`. Only dev builds set
 * it, to the local chat fixture (fixtures/fwaiChatFixture.ts); nothing does in production.
 */
export class FwaiChatLayerOverride extends Context.Reference<
  Layer.Layer<RelayChat.RelayChat | RelayChatConversations.RelayChatConversations> | undefined
>("@t3tools/client-runtime/relay/fwaiChatLayer/FwaiChatLayerOverride", {
  defaultValue: () => undefined,
}) {}

/** fwai: messages and group chats, the switch and the conversations it shows. */
export const layer = Layer.unwrap(
  Effect.gen(function* (): Effect.fn.Return<typeof relayLayer> {
    const override = yield* FwaiChatLayerOverride;
    return override ?? relayLayer;
  }),
);
