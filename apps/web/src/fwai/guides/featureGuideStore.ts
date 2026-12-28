// fwai: the guides this browser or desktop app has shown, on disk. IndexedDB, not localStorage: a
// strict transaction is flushed before it completes, so the mark outlives a killed app, and its
// transactions run one after another across windows.
import type { FeatureGuideStore } from "@t3tools/client-runtime/fwai/guides/featureGuideController";
import { readFeatureGuideMarks } from "@t3tools/client-runtime/fwai/guides/featureGuideMarks";

const DATABASE = "fwai-feature-guides";
const STORE = "marks";
const KEY = "marks";

const answered = <A>(request: IDBRequest<A>) =>
  new Promise<A>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });

const finished = (transaction: IDBTransaction) =>
  new Promise<void>((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error);
    transaction.onabort = () =>
      reject(transaction.error ?? new DOMException("Aborted", "AbortError"));
  });

async function withStore<A>(
  mode: IDBTransactionMode,
  use: (store: IDBObjectStore) => Promise<A>,
): Promise<A> {
  const opening = indexedDB.open(DATABASE, 1);
  opening.onupgradeneeded = () => void opening.result.createObjectStore(STORE);
  const database = await answered(opening);
  try {
    const transaction = database.transaction(STORE, mode, { durability: "strict" });
    const done = finished(transaction);
    const [result] = await Promise.all([use(transaction.objectStore(STORE)), done]);
    return result;
  } finally {
    database.close();
  }
}

async function readFrom(store: IDBObjectStore) {
  const marks = readFeatureGuideMarks(await answered(store.get(KEY)));
  if (marks === null) throw new Error("This version cannot read the stored feature guide marks.");
  return marks;
}

export const featureGuideStore: FeatureGuideStore = {
  read: () => withStore("readonly", readFrom),
  update: (change) =>
    withStore("readwrite", async (store) => {
      const next = change(await readFrom(store));
      if (next !== null) await answered(store.put(next, KEY));
      return next !== null;
    }),
};
