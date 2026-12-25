import {
  createChatAtoms,
  createFwaiChatBotsStateAtoms,
  createGroupBotTopicsAtom,
} from "@t3tools/client-runtime/state/chat";
import { Atom } from "effect/reactivity";

import { connectionAtomRuntime } from "../connection/runtime";
import { provideGroupBotKeys } from "../fwai/chat/groupBotThreads";
import { sharedEnvironmentAtom } from "./sharing";
import { environmentThreadShells } from "./threads";

/** Messages and group chats: the account's switch, read from the relay. */
export const chat = createChatAtoms(connectionAtomRuntime);

/** Each environment's group AIs, read again when the account's groups or the environment change. */
export const chatBotsState = createFwaiChatBotsStateAtoms(
  connectionAtomRuntime,
  chat.groupBotsKeyAtom,
  { enabledAtom: chat.enabledAtom, isSharedEnvironmentAtom: sharedEnvironmentAtom },
);

provideGroupBotKeys(chatBotsState.groupBotKeysAtom);

/** A group AI thread's topic side chats, by its scoped thread key, for the folder. */
export const groupBotTopicsAtom = createGroupBotTopicsAtom(environmentThreadShells);

/** The topics of each group AI thread whose scoped keys `threadKeys` joins with newlines. */
export const groupBotTopicsByThreadAtom = Atom.family((threadKeys: string) =>
  Atom.make(
    (get) =>
      new Map(
        threadKeys === ""
          ? []
          : threadKeys.split("\n").map((key) => [key, get(groupBotTopicsAtom(key))] as const),
      ),
  ).pipe(Atom.withLabel(`fwai-group-bot-topics-by-thread:${threadKeys}`)),
);
