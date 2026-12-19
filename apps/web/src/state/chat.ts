import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  createChatAtoms,
  createFwaiChatBotsStateAtoms,
  createGroupBotTopicsAtom,
  isGroupBotShell,
} from "@t3tools/client-runtime/state/chat";

import { connectionAtomRuntime } from "../connection/runtime";
import { setGroupBotThreadReader } from "../fwai/chat/fwaiGroupBotThreads";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { isSharedEnvironmentAtom } from "./sharing";
import { environmentThreadShells } from "./threads";

/** Messages and group chats: the account's switch, read from the relay. */
export const chat: ReturnType<typeof createChatAtoms> = createChatAtoms(connectionAtomRuntime);

/** Each environment's group AIs, read again when the account's groups or the environment change. */
export const chatBotsState = createFwaiChatBotsStateAtoms(
  connectionAtomRuntime,
  chat.groupBotsKeyAtom,
  { enabledAtom: chat.enabledAtom, isSharedEnvironmentAtom },
);

/** A group AI thread's topic side chats, by its scoped thread key, for the folder. */
export const groupBotTopicsAtom = createGroupBotTopicsAtom(environmentThreadShells);

setGroupBotThreadReader((threadRef) =>
  isGroupBotShell(
    appAtomRegistry.get(environmentThreadShells.threadShellAtom(threadRef)),
    scopedThreadKey(threadRef),
    appAtomRegistry.get(chatBotsState.groupBotKeysAtom(threadRef.environmentId)),
  ),
);
