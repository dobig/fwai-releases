import { FwaiChatStore, FwaiClientSync } from "@t3tools/client-runtime/state/chat";
import type { ChatMessage } from "@t3tools/contracts";
import * as Layer from "effect/Layer";

import { FWAI_WEB_ENVIRONMENT } from "../fwaiFeatureEnvironment";
import { type ChatBlobScope, closeBlobScope, makeBlobScope } from "./chatBlobUrls";
import { layerWebChatOutbox } from "./chatOutboxStore";

// fwai: chat history on web and desktop, one IndexedDB database per account
// (`fwai-chat:<sha256(account)[0..16]>`); desktop's `fwai://app` origin keeps it in userData.
// The rules live in client-runtime's FwaiChatStore; this file only reads and writes rows.

type ChatLocalFile = FwaiChatStore.ChatLocalFile;
type ChatLocalMeta = FwaiChatStore.ChatLocalMeta;
type ChatTx = FwaiChatStore.ChatTx;

const SCHEMA_VERSION = 1;
const STORES = ["conversations", "messages", "changes", "files"] as const;

/** Additive only: each entry upgrades from the version before it. */
const MIGRATIONS: ReadonlyArray<(db: IDBDatabase) => void> = [
  (db) => {
    db.createObjectStore("meta", { keyPath: "key" });
    db.createObjectStore("conversations", { keyPath: "id" });
    const messages = db.createObjectStore("messages", { keyPath: ["conversationId", "seq"] });
    messages.createIndex("byCreated", ["createdAt", "conversationId", "seq"]);
    db.createObjectStore("changes", { keyPath: ["conversationId", "seq"] });
    const files = db.createObjectStore("files", { keyPath: "fileId" });
    files.createIndex("byConversation", "conversationId");
    files.createIndex("byStatus", "status");
  },
];

interface MessageRow {
  readonly conversationId: string;
  readonly seq: number;
  readonly createdAt: string;
  readonly message: ChatMessage;
  readonly searchText: string;
}

async function accountKey(accountId: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(accountId));
  return [...new Uint8Array(digest)]
    .slice(0, 8)
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

const databaseName = async (accountId: string) => `fwai-chat:${await accountKey(accountId)}`;

const request = <A>(req: IDBRequest<A>) =>
  new Promise<A>((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });

const conversationRange = (id: string, from = 0, to = Number.POSITIVE_INFINITY, openTo = false) =>
  IDBKeyRange.bound([id, from], [id, to], false, openTo);

/** Bytes become a Blob as they are stored: blob: URLs show them and `<a download>` saves them. */
const toStored = (file: ChatLocalFile): ChatLocalFile =>
  file.data instanceof Uint8Array
    ? {
        ...file,
        data: new Blob([file.data as Uint8Array<ArrayBuffer>], { type: file.mimeType }),
      }
    : file;

function txApi(tx: IDBTransaction): ChatTx {
  const conversations = tx.objectStore("conversations");
  const messages = tx.objectStore("messages");
  const changes = tx.objectStore("changes");
  const files = tx.objectStore("files");
  const filesOf = (id: string) =>
    request(files.index("byConversation").getAll(id) as IDBRequest<Array<ChatLocalFile>>);
  return {
    getMeta: (id) => request(conversations.get(id) as IDBRequest<ChatLocalMeta | undefined>),
    putMeta: async (meta) => void (await request(conversations.put(meta))),
    getMessage: async (id, seq) =>
      ((await request(messages.get([id, seq]))) as MessageRow | undefined)?.message,
    putMessage: async (message, searchText) =>
      void (await request(
        messages.put({
          conversationId: message.conversationId,
          seq: message.seq,
          createdAt: message.createdAt,
          message,
          searchText,
        } satisfies MessageRow),
      )),
    deleteMessagesBelow: async (id, seq) => {
      await request(messages.delete(conversationRange(id, 0, seq, true)));
      const removed = (await filesOf(id)).filter((file) => file.seq !== null && file.seq < seq);
      for (const file of removed) await request(files.delete(file.fileId));
      return removed;
    },
    firstSeq: async (id) => {
      const cursor = await request(messages.openKeyCursor(conversationRange(id)));
      return cursor === null ? undefined : (cursor.primaryKey as [string, number])[1];
    },
    getChange: async (id, seq) =>
      ((await request(changes.get([id, seq]))) as { message: ChatMessage } | undefined)?.message,
    putChange: async (message) =>
      void (await request(
        changes.put({ conversationId: message.conversationId, seq: message.seq, message }),
      )),
    deleteChange: async (id, seq) => void (await request(changes.delete([id, seq]))),
    deleteChangesBelow: async (id, seq) =>
      void (await request(changes.delete(conversationRange(id, 0, seq, true)))),
    getFile: (fileId) => request(files.get(fileId) as IDBRequest<ChatLocalFile | undefined>),
    putFile: async (file) => void (await request(files.put(toStored(file)))),
    deleteFile: async (fileId) => void (await request(files.delete(fileId))),
    filesOf,
  };
}

const done = (tx: IDBTransaction) =>
  new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error ?? new DOMException("Aborted", "AbortError"));
  });

const closedListeners = new Set<(accountId: string) => void>();

async function openBackend(
  accountId: string,
  scope: ChatBlobScope,
): Promise<FwaiChatStore.ChatStoreBackend> {
  if (typeof indexedDB === "undefined") throw new Error("IndexedDB is unavailable");
  const name = await databaseName(accountId);
  const opening = indexedDB.open(name, MIGRATIONS.length);
  opening.onupgradeneeded = (event) => {
    for (let version = event.oldVersion; version < MIGRATIONS.length; version++) {
      MIGRATIONS[version]!(opening.result);
    }
  };
  // A newer schema (VersionError) is neither opened nor deleted: chat runs from memory.
  const db = await request(opening);
  let closed = false;
  db.onversionchange = () => {
    // Another tab upgrades or deletes it: let it go at once, and never reopen until reloaded.
    closed = true;
    db.close();
    closeBlobScope(scope);
    for (const listener of closedListeners) listener(accountId);
  };
  const metaTx = db.transaction("meta", "readwrite");
  const metaStore = metaTx.objectStore("meta");
  const owner = (await request(metaStore.get("account"))) as { accountId: string } | undefined;
  if (owner === undefined) {
    metaStore.put({ key: "account", accountId, schemaVersion: SCHEMA_VERSION });
  }
  await done(metaTx);
  if (owner !== undefined && owner.accountId !== accountId) {
    db.close();
    throw new Error("The chat store belongs to another account");
  }
  void navigator.storage?.persist?.().catch(() => false);

  const readOnly = () => {
    if (closed) throw new DOMException("The store was closed", "InvalidStateError");
    return db.transaction([...STORES], "readonly");
  };

  return {
    accountId,
    persistent: true,
    transact: async (f) => {
      if (closed) throw new DOMException("The store was closed", "InvalidStateError");
      const tx = db.transaction([...STORES], "readwrite");
      const finished = done(tx);
      try {
        const result = await f(txApi(tx));
        await finished;
        return result;
      } catch (error) {
        try {
          tx.abort();
        } catch {
          // Already finished or aborted.
        }
        finished.catch(() => undefined);
        throw error;
      }
    },
    metas: async () => {
      const tx = readOnly();
      const api = txApi(tx);
      const all = (await request(tx.objectStore("conversations").getAll())) as Array<ChatLocalMeta>;
      const views = [];
      for (const meta of all) views.push({ ...meta, oldestSeq: await api.firstSeq(meta.id) });
      return views;
    },
    range: async (id, bounds) => {
      const store = readOnly().objectStore("messages");
      const forward = bounds.after !== undefined;
      const range = forward
        ? IDBKeyRange.bound([id, bounds.after!], [id, Number.POSITIVE_INFINITY], true)
        : conversationRange(
            id,
            0,
            bounds.before ?? Number.POSITIVE_INFINITY,
            bounds.before !== undefined,
          );
      const found: Array<ChatMessage> = [];
      const cursorRequest = store.openCursor(range, forward ? "next" : "prev");
      await new Promise<void>((resolve, reject) => {
        cursorRequest.onerror = () => reject(cursorRequest.error);
        cursorRequest.onsuccess = () => {
          const cursor = cursorRequest.result;
          if (cursor === null || found.length > bounds.limit) return resolve();
          found.push((cursor.value as MessageRow).message);
          cursor.continue();
        };
      });
      const hasMore = found.length > bounds.limit;
      const page = found.slice(0, bounds.limit);
      return { messages: forward ? page : page.toReversed(), hasMore };
    },
    search: async ({ terms, conversationId, cursor, limit }) => {
      const index = readOnly().objectStore("messages").index("byCreated");
      const range =
        cursor === null
          ? null
          : IDBKeyRange.upperBound([cursor.createdAt, cursor.conversationId, cursor.seq], true);
      const found: Array<FwaiChatStore.ChatSearchRow> = [];
      const cursorRequest = index.openCursor(range, "prev");
      await new Promise<void>((resolve, reject) => {
        cursorRequest.onerror = () => reject(cursorRequest.error);
        cursorRequest.onsuccess = () => {
          const next = cursorRequest.result;
          if (next === null || found.length >= limit) return resolve();
          const row = next.value as MessageRow;
          if (
            (conversationId === undefined || row.conversationId === conversationId) &&
            FwaiChatStore.matchesTerms(row.searchText, terms)
          ) {
            found.push({ message: row.message, searchText: row.searchText });
          }
          next.continue();
        };
      });
      return found;
    },
    files: async ({ status, limit }) =>
      (await request(
        readOnly().objectStore("files").index("byStatus").getAll(status, limit),
      )) as Array<ChatLocalFile>,
    close: async () => {
      closed = true;
      db.close();
      closeBlobScope(scope);
    },
  };
}

/** Blob URLs made from a memory store's bytes go with it too. */
function scopedMemory(accountId: string): FwaiChatStore.ChatStoreHandle {
  const handle = FwaiChatStore.memoryChatStore(accountId);
  const scope = makeBlobScope();
  return {
    ...handle,
    scope,
    close: async () => {
      await handle.close();
      closeBlobScope(scope);
    },
  };
}

/** Component tests: memory stores, each handle with its own blob scope. */
const testChatStoreFactory: FwaiChatStore.ChatStoreFactory = {
  ...FwaiChatStore.memoryChatStoreFactory,
  open: async (accountId) => scopedMemory(accountId),
  memory: scopedMemory,
};

export const webChatStoreFactory: FwaiChatStore.ChatStoreFactory = {
  open: async (accountId) => {
    const scope = makeBlobScope();
    return { ...FwaiChatStore.makeHandle(await openBackend(accountId, scope)), scope };
  },
  // Never opens one: that would create it. Without `databases()` (older Firefox) it may exist.
  exists: async (accountId) => {
    if (typeof indexedDB === "undefined") return false;
    if (typeof indexedDB.databases !== "function") return true;
    try {
      const name = await databaseName(accountId);
      return (await indexedDB.databases()).some((info) => info.name === name);
    } catch {
      return true;
    }
  },
  destroy: async (accountId) => {
    if (typeof indexedDB === "undefined") return;
    // Other tabs get `versionchange`, let go, and do not reopen it.
    await request(indexedDB.deleteDatabase(await databaseName(accountId)));
  },
  memory: scopedMemory,
  onClosedElsewhere: (listener) => void closedListeners.add(listener),
};

/**
 * Component tests share one browser origin across files and reuse conversation ids, so they keep
 * chat history in memory; the IndexedDB store has its own tests (chatLocalStore.browser.test.ts).
 */
export const layerWebChatStore = Layer.mergeAll(
  Layer.succeed(
    FwaiChatStore.FwaiChatStore,
    import.meta.env.MODE === "test" ? testChatStoreFactory : webChatStoreFactory,
  ),
  // The stage chat reads on the message channel by (`clientSync`); desktop windows are this bundle.
  Layer.succeed(FwaiClientSync.ClientSyncEnvironment, FWAI_WEB_ENVIRONMENT),
  // Unsent messages, apart from the history so its schema version stays as it is.
  layerWebChatOutbox,
);
