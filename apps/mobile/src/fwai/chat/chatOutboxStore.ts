import { FwaiChatOutbox } from "@t3tools/client-runtime/state/chat";
import * as Crypto from "expo-crypto";
import { File, Paths } from "expo-file-system";
import * as Layer from "effect/Layer";

import { makeSqliteChatOutboxFactory } from "./chatOutboxSqlite";

// fwai: the phone's outbox of unsent chat messages (chatOutboxSqlite.ts) on expo-sqlite. The
// rules live in client-runtime's FwaiChatOutbox.

export const mobileChatOutboxFactory = makeSqliteChatOutboxFactory({
  accountKey: async (accountId) =>
    (await Crypto.digestStringAsync(Crypto.CryptoDigestAlgorithm.SHA256, accountId)).slice(0, 16),
  open: async (name) => (await import("expo-sqlite")).openDatabaseAsync(name),
  // Where expo-sqlite keeps it, as the history store finds its own.
  exists: (name) => new File(Paths.document, "SQLite", name).exists,
  remove: async (name) => (await import("expo-sqlite")).deleteDatabaseAsync(name),
});

export const layerMobileChatOutbox = Layer.succeed(
  FwaiChatOutbox.FwaiChatOutbox,
  mobileChatOutboxFactory,
);
