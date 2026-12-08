import type { ChatMessage } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { blobUrl } from "./chatBlobUrls";
import { webChatStoreFactory } from "./chatLocalStore";

// fwai: the IndexedDB chat store in a real browser (plan §10, §11 R2, A8).

const T0 = "2026-12-05T10:00:00.000Z";
const message = (seq: number, body = `m${seq}`): ChatMessage => ({
  conversationId: "c1",
  seq,
  authorKind: "user",
  authorId: "usr_alice",
  authorUsername: "alice",
  clientMessageId: null,
  body,
  mentions: [],
  replyToSeq: null,
  createdAt: T0,
});
const summary = (seq: number) => ({
  id: "c1",
  kind: "dm" as const,
  title: null,
  seq,
  lastReadSeq: 0,
  unreadCount: seq,
  lastMessage: null,
  muted: false,
  state: "active" as const,
  members: [],
  canSend: true,
  readonlyReason: null,
  updatedAt: T0,
});
let accounts = 0;
const account = () => `usr_idb_${Math.random().toString(36).slice(2)}_${accounts++}`;

describe("webChatStoreFactory", () => {
  it("never creates a database to answer exists, and opens a persistent one after delete", async () => {
    const id = account();
    expect(await webChatStoreFactory.exists(id)).toBe(false);
    // Deleting one that does not exist succeeds.
    await webChatStoreFactory.destroy(id);
    expect(await webChatStoreFactory.exists(id)).toBe(false);
    const store = await webChatStoreFactory.open(id);
    expect(store.persistent).toBe(true);
    expect(await webChatStoreFactory.exists(id)).toBe(true);
    await store.write("c1", {
      type: "newest",
      page: { messages: [message(1), message(2)], hasMore: false, conversation: summary(2) },
    });
    expect((await store.range("c1", { limit: 10 })).messages.map((m) => m.seq)).toEqual([1, 2]);
    await store.close();
    await webChatStoreFactory.destroy(id);
    expect(await webChatStoreFactory.exists(id)).toBe(false);
  });

  it("R2: a recall written from one connection is not undone by an older page from another", async () => {
    const id = account();
    const a = await webChatStoreFactory.open(id);
    const b = await webChatStoreFactory.open(id);
    await a.write("c1", {
      type: "newest",
      page: { messages: [message(1), message(2)], hasMore: false, conversation: summary(2) },
    });
    const recalled = {
      ...message(2, ""),
      revision: 1,
      recalled: { userId: "usr_alice", username: "alice", at: T0 },
    };
    await Promise.all([
      a.applyChanges("c1", [recalled], { after: 0, reached: 1 }),
      b.write("c1", {
        type: "forward",
        after: 1,
        page: { messages: [message(2)], hasMore: false, conversation: summary(2) },
      }),
    ]);
    const two = (await b.range("c1", { limit: 10 })).messages.find((m) => m.seq === 2);
    expect(two).toMatchObject({ body: "", revision: 1 });
    expect((await a.meta("c1"))!.syncedRevision).toBe(1);
    // Local search finds by any part of the body, never the recalled one.
    expect(
      (await a.search({ terms: ["m1"], cursor: null, limit: 5 })).map((r) => r.message.seq),
    ).toEqual([1]);
    await a.close();
    await b.close();
    await webChatStoreFactory.destroy(id);
  });

  it("lets go when another tab deletes it, and tells the engine", async () => {
    const id = account();
    const closed: Array<string> = [];
    webChatStoreFactory.onClosedElsewhere!((accountId) => closed.push(accountId));
    const store = await webChatStoreFactory.open(id);
    // The delete is not blocked: the open connection closes on versionchange.
    await webChatStoreFactory.destroy(id);
    expect(closed).toContain(id);
    await expect(store.meta("c1")).rejects.toThrow();
    expect(await webChatStoreFactory.exists(id)).toBe(false);
  });
});

describe("blob URLs per store handle", () => {
  it("revokes a handle's URLs when it closes and makes none for it afterwards", async () => {
    const store = await webChatStoreFactory.open(account());
    const blob = new Blob(["bytes"], { type: "text/plain" });
    const url = blobUrl(store.scope, "f1", blob)!;
    expect(await (await fetch(url)).text()).toBe("bytes");
    await store.close();
    await expect(fetch(url)).rejects.toThrow();
    // An answer that lands after the close mints nothing that would leak.
    expect(blobUrl(store.scope, "f2", blob)).toBeNull();
  });

  it("keeps a second engine's handles working after the first one's closed", async () => {
    const first = webChatStoreFactory.memory(account());
    await first.close();
    const second = webChatStoreFactory.memory(account());
    expect(blobUrl(second.scope, "f1", new Blob(["x"]))).not.toBeNull();
    await second.close();
  });
});
