import { FwaiChatOutbox } from "@t3tools/client-runtime/state/chat";
import * as Layer from "effect/Layer";

// fwai: chat messages this browser or desktop window has not seen in the conversation yet, one
// IndexedDB database per account (`fwai-chat-outbox:<sha256(account)[0..16]>`) beside the
// history's `fwai-chat:<key>`, which keeps its own schema version. Tabs share it; the rules live
// in client-runtime's FwaiChatOutbox.

type ChatOutboxRow = FwaiChatOutbox.ChatOutboxRow;

const VERSION = 1;

async function accountKey(accountId: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(accountId));
  return [...new Uint8Array(digest)]
    .slice(0, 8)
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

const databaseName = async (accountId: string) => `fwai-chat-outbox:${await accountKey(accountId)}`;

const request = <A>(req: IDBRequest<A>) =>
  new Promise<A>((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });

const done = (tx: IDBTransaction) =>
  new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error ?? new DOMException("Aborted", "AbortError"));
  });

async function openBackend(accountId: string): Promise<FwaiChatOutbox.ChatOutboxBackend> {
  if (typeof indexedDB === "undefined") throw new Error("IndexedDB is unavailable");
  const opening = indexedDB.open(await databaseName(accountId), VERSION);
  opening.onupgradeneeded = () => {
    opening.result.createObjectStore("meta", { keyPath: "key" });
    opening.result.createObjectStore("rows", { keyPath: "clientMessageId" });
  };
  const db = await request(opening);
  let closed = false;
  // Another tab deletes it (the history deleted there): let it go at once.
  db.onversionchange = () => {
    closed = true;
    db.close();
  };
  // Closed if it cannot be set up (quota, disk full): an open handle would block deleting it.
  const owner = await (async () => {
    const metaTx = db.transaction("meta", "readwrite");
    const held = (await request(metaTx.objectStore("meta").get("account"))) as
      | { accountId: string }
      | undefined;
    if (held === undefined) metaTx.objectStore("meta").put({ key: "account", accountId });
    await done(metaTx);
    return held;
  })().catch((error: unknown) => {
    db.close();
    throw error;
  });
  if (owner !== undefined && owner.accountId !== accountId) {
    db.close();
    throw new Error("The chat outbox belongs to another account");
  }
  const open = () => {
    if (closed) throw new DOMException("The outbox was closed", "InvalidStateError");
  };
  return {
    accountId,
    persistent: true,
    transact: async (f) => {
      open();
      const tx = db.transaction("rows", "readwrite");
      const finished = done(tx);
      const rows = tx.objectStore("rows");
      try {
        const result = await f({
          get: async (id) => (await request(rows.get(id))) as ChatOutboxRow | undefined,
          put: async (row) => void (await request(rows.put(row))),
          delete: async (id) => void (await request(rows.delete(id))),
        });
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
    all: async () => {
      open();
      return (await request(
        db.transaction("rows", "readonly").objectStore("rows").getAll(),
      )) as Array<ChatOutboxRow>;
    },
    close: async () => {
      closed = true;
      db.close();
    },
  };
}

export const webChatOutboxFactory: FwaiChatOutbox.ChatOutboxFactory = {
  open: async (accountId) => FwaiChatOutbox.makeOutboxHandle(await openBackend(accountId)),
  destroy: async (accountId) => {
    if (typeof indexedDB === "undefined") return;
    await request(indexedDB.deleteDatabase(await databaseName(accountId)));
  },
  memory: FwaiChatOutbox.memoryChatOutbox,
};

/** Component tests keep it in memory, as they keep the history (chatLocalStore.ts). */
export const layerWebChatOutbox = Layer.succeed(
  FwaiChatOutbox.FwaiChatOutbox,
  import.meta.env.MODE === "test" ? FwaiChatOutbox.memoryChatOutboxFactory : webChatOutboxFactory,
);
