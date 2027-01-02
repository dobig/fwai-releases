import type { FwaiChatOutbox } from "@t3tools/client-runtime/state/chat";
import { describe, expect, it } from "vite-plus/test";

import { webChatStoreFactory } from "./chatLocalStore";
import { webChatOutboxFactory } from "./chatOutboxStore";

// fwai: the IndexedDB outbox of unsent chat messages in a real browser: rows survive a reopen,
// tabs share them, and it stays apart from the history store and its version.

let accounts = 0;
const account = () => `usr_outbox_${Math.random().toString(36).slice(2)}_${accounts++}`;
const row = (clientMessageId: string, order: number): FwaiChatOutbox.ChatOutboxRow => ({
  clientMessageId,
  conversationId: "c1",
  body: `body ${clientMessageId}`,
  mentions: [],
  createdAt: "2026-12-28T10:00:00.000Z",
  order,
  messageId: "00000000-0000-4000-8000-000000000001",
  attemptAt: 1,
  state: "queued",
  maybeSent: false,
});

describe("webChatOutboxFactory", () => {
  it("keeps rows across a reopen, shared by two tabs, in the order written", async () => {
    const id = account();
    const tabA = await webChatOutboxFactory.open(id);
    const tabB = await webChatOutboxFactory.open(id);
    await tabA.put(row("b", 2));
    await tabB.put(row("a", 1));
    expect((await tabA.list()).map((it) => it.clientMessageId)).toEqual(["a", "b"]);
    expect(await tabB.update("b", (it) => ({ ...it, state: "sent", seq: 3 }))).toMatchObject({
      state: "sent",
      seq: 3,
    });
    await tabA.remove("a");
    expect(await tabA.update("a", (it) => it)).toBeUndefined();
    await tabA.close();
    await tabB.close();

    const reopened = await webChatOutboxFactory.open(id);
    expect(await reopened.list()).toEqual([{ ...row("b", 2), state: "sent", seq: 3 }]);
    await reopened.close();
    await webChatOutboxFactory.destroy(id);
  });

  it("is deleted on its own, and never touches the history's database", async () => {
    const id = account();
    const history = await webChatStoreFactory.open(id);
    const outbox = await webChatOutboxFactory.open(id);
    await outbox.put(row("x", 1));
    await outbox.close();
    await webChatOutboxFactory.destroy(id);
    expect(await (await webChatOutboxFactory.open(id)).list()).toEqual([]);
    expect(history.persistent).toBe(true);
    await history.close();
    // The history opens at its own version as before.
    const again = await webChatStoreFactory.open(id);
    await again.close();
    await webChatStoreFactory.destroy(id);
    await webChatOutboxFactory.destroy(id);
  });
});
