import * as Layer from "effect/Layer";

import * as RelayChat from "./chat.ts";
import * as RelayChatConversations from "./chatConversations.ts";

/** fwai: messages and group chats, the switch and the conversations it shows. */
export const layer = RelayChatConversations.layer.pipe(Layer.provideMerge(RelayChat.layer));
