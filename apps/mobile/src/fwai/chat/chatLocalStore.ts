import { FwaiChatStore } from "@t3tools/client-runtime/state/chat";
import type { ChatMessage } from "@t3tools/contracts";
import * as Crypto from "expo-crypto";
import { Directory, File, Paths } from "expo-file-system";
import type { SQLiteDatabase } from "expo-sqlite";
import * as Layer from "effect/Layer";

import {
  type ChatTempScope,
  closeTempScope,
  forgetTempFile,
  makeTempScope,
  removeAllTempFiles,
} from "./chatTempFiles";

// fwai: chat history on phones, one SQLite file per account (`fwai-chat-<key>.db`, apart from
// upstream's t3code-client.db), images and files under documents/fwai-chat/<key>/files. The rules
// live in client-runtime's FwaiChatStore; this file only reads and writes rows.

type ChatLocalFile = FwaiChatStore.ChatLocalFile;
type ChatLocalMeta = FwaiChatStore.ChatLocalMeta;
type ChatTx = FwaiChatStore.ChatTx;
type Queryable = Pick<SQLiteDatabase, "getFirstAsync" | "getAllAsync" | "runAsync">;

/** Additive only; `PRAGMA user_version` counts how many ran. */
const MIGRATIONS: ReadonlyArray<string> = [
  `CREATE TABLE meta (key TEXT PRIMARY KEY NOT NULL, value TEXT NOT NULL);
   CREATE TABLE conversations (id TEXT PRIMARY KEY NOT NULL, json TEXT NOT NULL);
   CREATE TABLE messages (
     conversation_id TEXT NOT NULL, seq INTEGER NOT NULL, created_at TEXT NOT NULL,
     json TEXT NOT NULL, search_text TEXT NOT NULL, PRIMARY KEY (conversation_id, seq));
   CREATE INDEX messages_by_created ON messages (created_at, conversation_id, seq);
   CREATE TABLE changes (
     conversation_id TEXT NOT NULL, seq INTEGER NOT NULL, json TEXT NOT NULL,
     PRIMARY KEY (conversation_id, seq));
   CREATE TABLE files (
     file_id TEXT PRIMARY KEY NOT NULL, conversation_id TEXT NOT NULL, seq INTEGER,
     status TEXT NOT NULL, json TEXT NOT NULL);
   CREATE INDEX files_by_conversation ON files (conversation_id);
   CREATE INDEX files_by_status ON files (status);`,
];

const accountKey = async (accountId: string) =>
  (await Crypto.digestStringAsync(Crypto.CryptoDigestAlgorithm.SHA256, accountId)).slice(0, 16);
const databaseName = (key: string) => `fwai-chat-${key}.db`;
/**
 * Where expo-sqlite keeps it (`defaultDatabaseDirectory`, documents/SQLite on iOS and Android).
 * Built from `Paths.document`: Android's `defaultDatabaseDirectory` is a bare path the File API
 * refuses.
 */
const databaseFile = (key: string) => new File(Paths.document, "SQLite", databaseName(key));
const filesDirectory = (key: string) => new Directory(Paths.document, "fwai-chat", key, "files");

const parse = <A>(row: { readonly json: string } | null | undefined): A | undefined =>
  row == null ? undefined : (JSON.parse(row.json) as A);

/** Bytes go to a file next to the database; the row keeps its URI. */
/**
 * Written and finished before the row says `saved` (which lets delivery past the image); a
 * failed write throws, so the transaction stores no row pointing at a missing file.
 */
async function storeBytes(key: string, file: ChatLocalFile): Promise<ChatLocalFile> {
  if (!(file.data instanceof Uint8Array)) return file;
  const directory = filesDirectory(key);
  if (!directory.exists) directory.create({ intermediates: true, idempotent: true });
  const target = new File(directory, file.fileId);
  try {
    await target.write(file.data);
  } catch (error) {
    try {
      if (target.exists) target.delete();
    } catch {
      // Gone already.
    }
    throw error;
  }
  return { ...file, data: target.uri };
}

function removeBytes(file: ChatLocalFile, scope: ChatTempScope) {
  forgetTempFile(scope, file.fileId);
  if (typeof file.data !== "string") return;
  try {
    const target = new File(file.data);
    if (target.exists) target.delete();
  } catch {
    // Gone already.
  }
}

function txApi(db: Queryable, key: string, scope: ChatTempScope): ChatTx {
  const getFile = async (fileId: string) =>
    parse<ChatLocalFile>(
      await db.getFirstAsync<{ json: string }>("SELECT json FROM files WHERE file_id = ?", fileId),
    );
  const filesOf = async (id: string) =>
    (
      await db.getAllAsync<{ json: string }>("SELECT json FROM files WHERE conversation_id = ?", id)
    ).map((row) => JSON.parse(row.json) as ChatLocalFile);
  return {
    getMeta: async (id) =>
      parse<ChatLocalMeta>(
        await db.getFirstAsync<{ json: string }>("SELECT json FROM conversations WHERE id = ?", id),
      ),
    putMeta: async (meta) =>
      void (await db.runAsync(
        "INSERT OR REPLACE INTO conversations (id, json) VALUES (?, ?)",
        meta.id,
        JSON.stringify(meta),
      )),
    getMessage: async (id, seq) =>
      parse<ChatMessage>(
        await db.getFirstAsync<{ json: string }>(
          "SELECT json FROM messages WHERE conversation_id = ? AND seq = ?",
          id,
          seq,
        ),
      ),
    putMessage: async (message, searchText) =>
      void (await db.runAsync(
        `INSERT OR REPLACE INTO messages (conversation_id, seq, created_at, json, search_text)
         VALUES (?, ?, ?, ?, ?)`,
        message.conversationId,
        message.seq,
        message.createdAt,
        JSON.stringify(message),
        searchText,
      )),
    deleteMessagesBelow: async (id, seq) => {
      await db.runAsync("DELETE FROM messages WHERE conversation_id = ? AND seq < ?", id, seq);
      const removed = (await filesOf(id)).filter((file) => file.seq !== null && file.seq < seq);
      for (const file of removed) {
        await db.runAsync("DELETE FROM files WHERE file_id = ?", file.fileId);
        removeBytes(file, scope);
      }
      return removed;
    },
    firstSeq: async (id) =>
      (
        await db.getFirstAsync<{ seq: number | null }>(
          "SELECT min(seq) AS seq FROM messages WHERE conversation_id = ?",
          id,
        )
      )?.seq ?? undefined,
    getChange: async (id, seq) =>
      parse<ChatMessage>(
        await db.getFirstAsync<{ json: string }>(
          "SELECT json FROM changes WHERE conversation_id = ? AND seq = ?",
          id,
          seq,
        ),
      ),
    putChange: async (message) =>
      void (await db.runAsync(
        "INSERT OR REPLACE INTO changes (conversation_id, seq, json) VALUES (?, ?, ?)",
        message.conversationId,
        message.seq,
        JSON.stringify(message),
      )),
    deleteChange: async (id, seq) =>
      void (await db.runAsync(
        "DELETE FROM changes WHERE conversation_id = ? AND seq = ?",
        id,
        seq,
      )),
    deleteChangesBelow: async (id, seq) =>
      void (await db.runAsync(
        "DELETE FROM changes WHERE conversation_id = ? AND seq < ?",
        id,
        seq,
      )),
    getFile,
    putFile: async (file) => {
      const stored = await storeBytes(key, file);
      await db.runAsync(
        `INSERT OR REPLACE INTO files (file_id, conversation_id, seq, status, json)
         VALUES (?, ?, ?, ?, ?)`,
        stored.fileId,
        stored.conversationId,
        stored.seq,
        stored.status,
        JSON.stringify(stored),
      );
    },
    deleteFile: async (fileId) => {
      const held = await getFile(fileId);
      await db.runAsync("DELETE FROM files WHERE file_id = ?", fileId);
      if (held !== undefined) removeBytes(held, scope);
    },
    filesOf,
  };
}

async function openBackend(
  accountId: string,
  scope: ChatTempScope,
): Promise<FwaiChatStore.ChatStoreBackend> {
  const SQLite = await import("expo-sqlite");
  const key = await accountKey(accountId);
  const db = await SQLite.openDatabaseAsync(databaseName(key));
  // One connection for everything, its statements queued here: expo-sqlite's exclusive
  // transactions open a second connection that fails at once ("database is locked") beside it.
  await db.execAsync("PRAGMA busy_timeout = 5000");
  const version =
    (await db.getFirstAsync<{ user_version: number }>("PRAGMA user_version"))?.user_version ?? 0;
  // A newer schema is neither opened nor deleted: chat runs from memory.
  if (version > MIGRATIONS.length) {
    await db.closeAsync();
    throw new Error(`Chat store schema ${version} is newer than this app`);
  }
  for (let next = version; next < MIGRATIONS.length; next++) {
    await db.withExclusiveTransactionAsync(async (txn) => {
      await txn.execAsync(MIGRATIONS[next]!);
      await txn.execAsync(`PRAGMA user_version = ${next + 1}`);
    });
  }
  const owner = await db.getFirstAsync<{ value: string }>(
    "SELECT value FROM meta WHERE key = 'accountId'",
  );
  if (owner === null) {
    await db.runAsync("INSERT INTO meta (key, value) VALUES ('accountId', ?)", accountId);
  } else if (owner.value !== accountId) {
    await db.closeAsync();
    throw new Error("The chat store belongs to another account");
  }
  let closed = false;
  const check = () => {
    if (closed) throw new Error("The chat store was closed");
  };
  // Runs to its end whatever happens to the caller (an interrupted fiber does not stop SQLite),
  // so the next statement never meets a transaction still open.
  let queue: Promise<unknown> = Promise.resolve();
  const serial = <A>(work: () => Promise<A>): Promise<A> => {
    const run = queue.then(() => {
      check();
      return work();
    });
    queue = run.catch(() => undefined);
    return run;
  };
  return {
    accountId,
    persistent: true,
    transact: (f) =>
      serial(async () => {
        await db.execAsync("BEGIN IMMEDIATE");
        try {
          const result = await f(txApi(db, key, scope));
          await db.execAsync("COMMIT");
          return result;
        } catch (error) {
          await db.execAsync("ROLLBACK").catch(() => undefined);
          throw error;
        }
      }),
    metas: () =>
      serial(async () => {
        const rows = await db.getAllAsync<{ json: string; oldest: number | null }>(
          `SELECT c.json AS json, (SELECT min(seq) FROM messages m WHERE m.conversation_id = c.id) AS oldest
         FROM conversations c`,
        );
        return rows.map((row) => ({
          ...(JSON.parse(row.json) as ChatLocalMeta),
          oldestSeq: row.oldest ?? undefined,
        }));
      }),
    range: (id, bounds) =>
      serial(async () => {
        const forward = bounds.after !== undefined;
        const rows = forward
          ? await db.getAllAsync<{ json: string }>(
              "SELECT json FROM messages WHERE conversation_id = ? AND seq > ? ORDER BY seq ASC LIMIT ?",
              id,
              bounds.after!,
              bounds.limit + 1,
            )
          : await db.getAllAsync<{ json: string }>(
              "SELECT json FROM messages WHERE conversation_id = ? AND seq < ? ORDER BY seq DESC LIMIT ?",
              id,
              bounds.before ?? Number.MAX_SAFE_INTEGER,
              bounds.limit + 1,
            );
        const hasMore = rows.length > bounds.limit;
        const page = rows.slice(0, bounds.limit).map((row) => JSON.parse(row.json) as ChatMessage);
        return { messages: forward ? page : [...page].reverse(), hasMore };
      }),
    search: ({ terms, conversationId, cursor, limit }) =>
      serial(async () => {
        if (terms.length === 0) return [];
        const where = [
          "search_text <> ''",
          ...terms.map(() => "instr(search_text, ?) > 0"),
          ...(conversationId === undefined ? [] : ["conversation_id = ?"]),
          ...(cursor === null ? [] : ["(created_at, conversation_id, seq) < (?, ?, ?)"]),
        ];
        const params = [
          ...terms,
          ...(conversationId === undefined ? [] : [conversationId]),
          ...(cursor === null ? [] : [cursor.createdAt, cursor.conversationId, cursor.seq]),
          limit,
        ];
        const rows = await db.getAllAsync<{ json: string; search_text: string }>(
          `SELECT json, search_text FROM messages WHERE ${where.join(" AND ")}
         ORDER BY created_at DESC, conversation_id DESC, seq DESC LIMIT ?`,
          ...params,
        );
        return rows.map((row) => ({
          message: JSON.parse(row.json) as ChatMessage,
          searchText: row.search_text,
        }));
      }),
    files: ({ status, limit }) =>
      serial(async () => {
        return (
          await db.getAllAsync<{ json: string }>(
            "SELECT json FROM files WHERE status = ? LIMIT ?",
            status,
            limit,
          )
        ).map((row) => JSON.parse(row.json) as ChatLocalFile);
      }),
    close: async () => {
      if (closed) return;
      // After the queued statements, so nothing is left running on the connection.
      await queue;
      await db.closeAsync();
      closed = true;
    },
  };
}

export const mobileChatStoreFactory: FwaiChatStore.ChatStoreFactory = {
  open: async (accountId) => {
    const scope = makeTempScope();
    const handle = FwaiChatStore.makeHandle(await openBackend(accountId, scope));
    return {
      ...handle,
      scope,
      close: async () => {
        try {
          await handle.close();
        } finally {
          closeTempScope(scope);
        }
      },
    };
  },
  exists: async (accountId) => {
    try {
      return databaseFile(await accountKey(accountId)).exists;
    } catch {
      return true;
    }
  },
  destroy: async (accountId) => {
    const SQLite = await import("expo-sqlite");
    const key = await accountKey(accountId);
    if (databaseFile(key).exists) await SQLite.deleteDatabaseAsync(databaseName(key));
    const files = new Directory(Paths.document, "fwai-chat", key);
    if (files.exists) files.delete();
    removeAllTempFiles();
  },
  // Copies made from a memory store's bytes go with it too.
  memory: (accountId) => {
    const scope = makeTempScope();
    const handle = FwaiChatStore.memoryChatStore(accountId, {
      onFileRemoved: (fileId) => forgetTempFile(scope, fileId),
    });
    return {
      ...handle,
      scope,
      close: async () => {
        try {
          await handle.close();
        } finally {
          closeTempScope(scope);
        }
      },
    };
  },
};

export const layerMobileChatStore = Layer.succeed(
  FwaiChatStore.FwaiChatStore,
  mobileChatStoreFactory,
);
