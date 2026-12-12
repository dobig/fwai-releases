import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  createChatAtoms,
  createFwaiChatBotsStateAtoms,
  isGroupBotThreadKey,
} from "@t3tools/client-runtime/state/chat";

import { connectionAtomRuntime } from "../connection/runtime";
import { setGroupBotThreadReader } from "../fwai/chat/fwaiGroupBotThreads";
import { getFwaiAccountSession } from "../fwaiAccount/session";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { isSharedEnvironmentAtom } from "./sharing";

/** Messages and group chats: the account's switch, read from the relay. */
export const chat: ReturnType<typeof createChatAtoms> = createChatAtoms(connectionAtomRuntime);

/** Each environment's group AIs, read again when the account's groups or the environment change. */
export const chatBotsState = createFwaiChatBotsStateAtoms(
  connectionAtomRuntime,
  chat.groupBotsKeyAtom,
  {
    preferencesAtom: chat.preferencesValueAtom,
    session: getFwaiAccountSession,
    // Where `ChatPreferencesCache` keeps the switch in browsers and desktop.
    storage: window.localStorage,
    isSharedEnvironmentAtom,
  },
);

setGroupBotThreadReader((threadRef) =>
  isGroupBotThreadKey(
    appAtomRegistry.get(chatBotsState.groupBotKeysAtom(threadRef.environmentId)),
    scopedThreadKey(threadRef),
  ),
);
