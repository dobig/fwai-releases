import { RelayChat } from "@t3tools/client-runtime/state/chat";
import * as SecureStore from "expo-secure-store";
import * as Layer from "effect/Layer";

import { layerMobileChatStore } from "./chatLocalStore";
import { layerMobileChatFixture } from "./fwaiChatFixtureLayer";

const deviceOnly = { keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY };
// Secure store keys allow only letters, digits, ".", "-" and "_".
const secureKey = (key: string) => key.replace(/[^\w.-]/g, "_");

/**
 * fwai: the messages switch's last value per account, for offline starts, the device's chat
 * history store, and in dev the chat fixture; all reach the runtime through the one hook in
 * connection/runtime.ts.
 */
export const layerChatPreferencesCache = Layer.mergeAll(
  Layer.succeed(RelayChat.ChatPreferencesCache, {
    getItem: (key) => SecureStore.getItem(secureKey(key), deviceOnly),
    setItem: (key, value) => SecureStore.setItem(secureKey(key), value, deviceOnly),
  }),
  layerMobileChatStore,
  layerMobileChatFixture,
);
