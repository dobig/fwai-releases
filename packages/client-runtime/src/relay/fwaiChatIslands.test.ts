import type { ChatConversationSummary, ChatMessage } from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";

import { type ChatStoreHandle, makeTestChatStoreFactory } from "./fwaiChatStore.ts";
import { CONVERSATION, T0, message, summary } from "./testkit/chatConversations.ts";

// Plan v3.7 #1 and #2, §11 R10 (e)–(i) and R12: rows this device does not hold land only in
// [max(lower, tailFrom), syncedSeq], gaps are judged from the first row kept, and a tombstone
// written by any path takes its files with it.

const ID = CONVERSATION;
const msg = (seq: number): ChatMessage => message(seq, "usr_alice", `m${seq}`, null);
const range = (from: number, to: number) =>
  Array.from({ length: to - from + 1 }, (_, index) => msg(from + index));
const conv = (seq: number, extra: Partial<ChatConversationSummary> = {}) => ({
  ...summary(seq, 0),
  ...extra,
});
const page = (
  messages: ReadonlyArray<ChatMessage>,
  hasMore: boolean,
  seq: number,
  extra: Partial<ChatConversationSummary> = {},
) => ({ messages, hasMore, conversation: conv(seq, extra) });
const held = async (store: ChatStoreHandle) =>
  (await store.range(ID, { limit: 1000 })).messages.map((m) => m.seq);
const twoTabs = async () => {
  const { factory } = makeTestChatStoreFactory();
  return [await factory.open("usr_me"), await factory.open("usr_me")] as const;
};

describe("no unrecorded islands (plan §11 R10 e–i)", () => {
  it("(e) a message below tailFrom that arrives after the first page is not stored", async () => {
    const [store] = await twoTabs();
    await store.write(ID, { type: "newest", page: page(range(510, 559), true, 559) });
    const result = await store.write(ID, { type: "send", message: msg(441) });
    expect(result.rows).toEqual([]);
    expect(await held(store)).toEqual(range(510, 559).map((m) => m.seq));
  });

  it("(f) a second tab's newest page only patches what the first one stored", async () => {
    const [a, b] = await twoTabs();
    await b.write(ID, { type: "newest", page: page(range(510, 559), true, 559) });
    await a.write(ID, { type: "newest", page: page(range(440, 489), true, 489) });
    expect(Math.min(...(await held(a)))).toBe(510);
    expect((await a.meta(ID))!).toMatchObject({ tailFrom: 510, syncedSeq: 559 });
  });

  it("(g) a forward page from behind where another tab synced still records the gap", async () => {
    const [a, b] = await twoTabs();
    await a.write(ID, { type: "newest", page: page(range(1, 100), false, 100) });
    await b.write(ID, { type: "forward", after: 100, page: page(range(101, 300), false, 300) });
    // The relay dropped 301..450 meanwhile; A read from 100.
    await a.write(ID, {
      type: "forward",
      after: 100,
      page: page(range(451, 500), false, 500, { retainedFrom: 451 }),
    });
    expect((await a.meta(ID))!).toMatchObject({ syncedSeq: 500, gapAt: [451], tailFrom: 451 });
  });

  it("(h) rows a raised retainedFrom drops do not hide the gap after them", async () => {
    const [store] = await twoTabs();
    await store.write(ID, { type: "newest", page: page(range(1, 300), false, 300) });
    // The page 301..460 was read before the sweep; the list moved retainedFrom to 451 first.
    await store.write(ID, { type: "summary", summary: conv(460, { retainedFrom: 451 }) });
    await store.write(ID, { type: "forward", after: 300, page: page(range(301, 460), false, 460) });
    const meta = (await store.meta(ID))!;
    expect(meta).toMatchObject({ syncedSeq: 460, gapAt: [451] });
    expect((await held(store)).filter((seq) => seq > 300)).toEqual(
      range(451, 460).map((m) => m.seq),
    );
  });

  it("(i) a backfill that does not join tailFrom stores no rows it did not hold", async () => {
    const [a, b] = await twoTabs();
    await a.write(ID, { type: "newest", page: page(range(510, 559), true, 559) });
    // B filled back to 440 first; A's page was read before 510.
    await b.write(ID, { type: "backfill", before: 510, page: page(range(460, 509), true, 559) });
    await a.write(ID, { type: "backfill", before: 510, page: page(range(400, 509), true, 559) });
    expect(Math.min(...(await held(a)))).toBe(460);
    expect((await a.meta(ID))!.tailFrom).toBe(460);
  });
});

const image = (seq: number, id: string): ChatMessage => ({
  ...msg(seq),
  attachments: [{ id, kind: "image", name: "a.png", mimeType: "image/png", sizeBytes: 1 }],
});
const tombstone = (seq: number, revision = 1): ChatMessage => ({
  ...msg(seq),
  body: "",
  revision,
  recalled: { userId: "usr_alice", username: "alice", at: T0 },
});
const upload = (id: string) => ({
  fileId: id,
  conversationId: ID,
  seq: null,
  kind: "image" as const,
  name: "a.png",
  mimeType: "image/png",
  size: 1,
  status: "saved" as const,
  attempts: 0,
  data: new Uint8Array(1),
});

describe("a tombstone written by any path takes its files (plan §11 R12, v3.7 #2)", () => {
  it("a page that brings a tombstone over a held row deletes its opened image at once", async () => {
    const [a, b] = await twoTabs();
    await a.write(ID, { type: "newest", page: page([msg(1), image(2, "img-2")], false, 2) });
    // Received images are kept only once opened; nothing waits for them.
    expect(await a.getFile("img-2")).toBeUndefined();
    expect(await a.blockingSeq(ID)).toBeUndefined();
    await a.putFile({ ...upload("img-2"), seq: 2 });
    // Another tab's page brings the tombstone; no change has been applied here.
    await b.write(ID, { type: "forward", after: 1, page: page([tombstone(2)], false, 2) });
    expect(await a.getFile("img-2")).toBeUndefined();
    expect(await a.blockingSeq(ID)).toBeUndefined();
  });

  it("reports the removed file to the platform the same way", async () => {
    const removed: Array<string> = [];
    const { memoryChatStore } = await import("./fwaiChatStore.ts");
    const store = memoryChatStore("usr_me", { onFileRemoved: (fileId) => removed.push(fileId) });
    await store.write(ID, { type: "newest", page: page([msg(1), image(2, "img-2")], false, 2) });
    await store.putFile({ ...upload("img-2"), seq: 2 });
    await store.write(ID, { type: "forward", after: 1, page: page([tombstone(2)], false, 2) });
    expect(removed).toEqual(["img-2"]);
  });

  it("links the sender's upload to a send it did not store, and a later recall deletes it", async () => {
    const [store] = await twoTabs();
    await store.write(ID, { type: "newest", page: page([msg(1)], false, 5) });
    await store.putFile(upload("up-10"));
    // Seq 10 does not join syncedSeq 5: not stored, but the upload learns its seq.
    expect((await store.write(ID, { type: "send", message: image(10, "up-10") })).stale).toBe(true);
    expect(await store.getFile("up-10")).toMatchObject({ seq: 10 });
    await store.applyChanges(ID, [tombstone(10)], { after: 0, reached: 1 });
    expect(await store.getFile("up-10")).toBeUndefined();
  });

  it("deletes the sender's upload when the recall arrived before the message", async () => {
    const [store] = await twoTabs();
    await store.write(ID, { type: "newest", page: page([msg(1)], false, 5) });
    await store.putFile(upload("up-10"));
    await store.applyChanges(ID, [tombstone(10)], { after: 0, reached: 1 });
    await store.write(ID, { type: "send", message: image(10, "up-10") });
    expect(await store.getFile("up-10")).toBeUndefined();
  });
});

describe("a joining backfill still merges held rows below lower (v3.7 #1)", () => {
  it("patches a held row before retainedFrom while it fills to it", async () => {
    const [store] = await twoTabs();
    await store.write(ID, { type: "newest", page: page([msg(1)], false, 1) });
    // The relay's rows already started at 10 (a gap at 10); the list then says retainedFrom 5.
    await store.write(ID, { type: "forward", after: 1, page: page([msg(10)], false, 10) });
    await store.write(ID, { type: "summary", summary: conv(10, { retainedFrom: 5 }) });
    expect((await store.meta(ID))!.tailFrom).toBe(10);
    const edited = { ...msg(1), body: "edited", revision: 2, editedAt: T0 };
    await store.write(ID, {
      type: "backfill",
      before: 10,
      page: page([edited, msg(6)], false, 10),
    });
    const rows = (await store.range(ID, { limit: 10 })).messages;
    expect(rows.find((m) => m.seq === 1)).toMatchObject({ body: "edited", revision: 2 });
  });
});

describe("pre-saved uploads follow every path that learns of a recall or a clear", () => {
  it("(A) a tombstone for a row not held drops the upload linked to its seq", async () => {
    const [store] = await twoTabs();
    await store.write(ID, { type: "newest", page: page([msg(1)], false, 5) });
    await store.putFile(upload("up-10"));
    await store.write(ID, { type: "send", message: image(10, "up-10") });
    expect(await store.getFile("up-10")).toMatchObject({ seq: 10 });
    // A retry answers with the tombstone (no attachments); seq 10 still does not join.
    expect((await store.write(ID, { type: "send", message: tombstone(10) })).stale).toBe(true);
    expect(await store.getFile("up-10")).toBeUndefined();
  });

  it("(B) a send below lower does not keep its upload, and a raised lower drops linked ones", async () => {
    const [store] = await twoTabs();
    await store.write(ID, { type: "newest", page: page([msg(1)], false, 5) });
    await store.putFile(upload("up-10"));
    await store.putFile(upload("up-12"));
    await store.write(ID, { type: "send", message: image(12, "up-12") });
    expect(await store.getFile("up-12")).toMatchObject({ seq: 12 });
    await store.write(ID, { type: "summary", summary: conv(20, { retainedFrom: 15 }) });
    // Linked to an unheld seq the relay no longer serves: gone with the domain.
    expect(await store.getFile("up-12")).toBeUndefined();
    // Learnt of only now, below lower: never kept.
    await store.write(ID, { type: "send", message: image(10, "up-10") });
    expect(await store.getFile("up-10")).toBeUndefined();
  });

  it("(C) a change below readableFrom still drops the upload it names", async () => {
    const [store] = await twoTabs();
    await store.write(ID, { type: "newest", page: page(range(1, 12), false, 12) });
    await store.putFile(upload("up-10"));
    await store.write(ID, {
      type: "summary",
      summary: conv(12, { readableFrom: 13, metaRevision: 1 }),
    });
    await store.applyChanges(
      ID,
      [{ ...image(10, "up-10"), body: "edited", revision: 1, editedAt: T0 }],
      { after: 0, reached: 1 },
    );
    expect(await store.getFile("up-10")).toBeUndefined();
  });
});
