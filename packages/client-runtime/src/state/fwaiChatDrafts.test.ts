import { describe, expect, it } from "@effect/vitest";
import type { ChatMessageAttachment } from "@t3tools/contracts";

import {
  EMPTY_CHAT_DRAFT,
  chatDraftUploads,
  decodeChatDrafts,
  encodeChatDrafts,
  makeChatDraftStore,
} from "./fwaiChatDrafts.ts";

const file = (id: string): ChatMessageAttachment => ({
  id,
  kind: "file",
  name: `${id}.txt`,
  mimeType: "text/plain",
  sizeBytes: 3,
});

const memory = (initial: string | null = null) => {
  const writes: Array<string> = [];
  let resolveRead: (raw: string | null) => void = () => {};
  const read = new Promise<string | null>((resolve) => {
    resolveRead = resolve;
  });
  return {
    writes,
    finishRead: () => resolveRead(initial),
    storage: { read: () => read, write: async (raw: string) => void writes.push(raw) },
  };
};

/** Resolves once the store tells its listeners something changed (the file was read). */
const changed = (store: { subscribe: (listener: () => void) => () => void }) =>
  new Promise<void>((resolve) => {
    const stop = store.subscribe(() => {
      stop();
      resolve();
    });
  });
/** Writes are chained promises: a few turns of the microtask queue drain them. */
const drained = async () => {
  for (let turn = 0; turn < 10; turn++) await Promise.resolve();
};

describe("chat drafts", () => {
  it("keeps each conversation's draft and drops one emptied", async () => {
    const disk = memory();
    const store = makeChatDraftStore(disk.storage, () => 1_000);
    expect(store.loaded()).toBe(false);
    expect(store.get("c1")).toBeUndefined();
    const read = changed(store);
    disk.finishRead();
    await read;
    expect(store.get("c1")).toEqual(EMPTY_CHAT_DRAFT);
    store.set("c1", { text: "half a thought", uploads: [] });
    store.set("c2", {
      text: "",
      uploads: [],
      replyTo: { seq: 4, authorName: "ann", preview: "hi" },
    });
    await drained();
    expect(decodeChatDrafts(disk.writes.at(-1)!)).toEqual({
      c1: { text: "half a thought", uploads: [] },
      c2: { text: "", uploads: [], replyTo: { seq: 4, authorName: "ann", preview: "hi" } },
    });
    store.set("c1", EMPTY_CHAT_DRAFT);
    await drained();
    expect(Object.keys(decodeChatDrafts(disk.writes.at(-1)!))).toEqual(["c2"]);
  });

  it("reads a stored file back, and lets an edit made before it was read win", async () => {
    const disk = memory(
      encodeChatDrafts({ c1: { text: "old", uploads: [] }, c2: { text: "kept", uploads: [] } }),
    );
    const store = makeChatDraftStore(disk.storage, () => 1_000);
    store.set("c1", { text: "new", uploads: [] });
    const read = changed(store);
    disk.finishRead();
    await read;
    expect(store.get("c1")?.text).toBe("new");
    expect(store.get("c2")?.text).toBe("kept");
  });

  it("forgets uploads the relay will have dropped, and anything unreadable", async () => {
    const day = 24 * 60 * 60 * 1_000;
    const disk = memory(
      encodeChatDrafts({
        c1: {
          text: "with files",
          uploads: [
            { attachment: file("old"), uploadedAt: 0 },
            { attachment: file("fresh"), uploadedAt: day - 2 * 60 * 60 * 1_000 },
          ],
        },
      }),
    );
    const store = makeChatDraftStore(disk.storage, () => day);
    const read = changed(store);
    disk.finishRead();
    await read;
    expect(store.get("c1")?.uploads.map((upload) => upload.attachment.id)).toEqual(["fresh"]);
    expect(decodeChatDrafts("{not json")).toEqual({});
    expect(decodeChatDrafts(JSON.stringify({ version: 2, drafts: {} }))).toEqual({});
  });

  it("keeps when each upload was made, stamping new ones now", () => {
    const kept = chatDraftUploads(
      [file("a"), file("b")],
      [{ attachment: file("a"), uploadedAt: 5 }],
      9,
    );
    expect(kept.map((upload) => upload.uploadedAt)).toEqual([5, 9]);
  });
});
