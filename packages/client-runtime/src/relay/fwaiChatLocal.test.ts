import type { ChatConversationSummary, ChatMessage } from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as SubscriptionRef from "effect/SubscriptionRef";

import {
  type ChatMetaOp,
  type ChatStoreFactory,
  type ChatStoreHandle,
  makeTestChatStoreFactory,
} from "./fwaiChatStore.ts";
import {
  CONVERSATION,
  T0,
  makeHarness,
  message,
  service,
  summary,
  until,
  watch,
} from "./testkit/chatConversations.ts";

// Plan §11: the account/handle invariants (A) and the store's write rules (R), proved against the
// memory store that every platform store implements the same way.

const ID = CONVERSATION;
const run = <A>(f: () => Promise<A>) => Effect.promise(f);
const settle = Effect.yieldNow.pipe(Effect.repeat({ times: 40 }));

const msg = (seq: number, body = `m${seq}`): ChatMessage => message(seq, "usr_alice", body, null);
const edited = (seq: number, revision: number, body = `edit${revision}`): ChatMessage => ({
  ...msg(seq),
  body,
  revision,
  editedAt: T0,
});
const recalled = (seq: number, revision: number): ChatMessage => ({
  ...msg(seq),
  body: "",
  revision,
  recalled: { userId: "usr_alice", username: "alice", at: T0 },
});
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

const openStore = async (factory: ChatStoreFactory = makeTestChatStoreFactory().factory) =>
  factory.open("usr_me");
const rows = async (store: ChatStoreHandle) => (await store.range(ID, { limit: 1000 })).messages;

/** Every ordering of a list (small lists only). */
function permutations<A>(items: ReadonlyArray<A>): ReadonlyArray<ReadonlyArray<A>> {
  if (items.length <= 1) return [items];
  return items.flatMap((item, index) =>
    permutations([...items.slice(0, index), ...items.slice(index + 1)]).map((rest) => [
      item,
      ...rest,
    ]),
  );
}

describe("FwaiChatStore write rules (plan §11 R)", () => {
  it("R1/R2: every seq ends at the highest revision written, in any order", async () => {
    type Write = (store: ChatStoreHandle) => Promise<unknown>;
    const writes: ReadonlyArray<Write> = [
      (store) =>
        store.write(ID, { type: "forward", after: 0, page: page([msg(1), msg(2)], false, 2) }),
      (store) => store.applyChanges(ID, [edited(2, 1)], { after: 0, reached: 1 }),
      (store) => store.applyChanges(ID, [recalled(2, 2)], { after: 1, reached: 2 }),
      (store) => store.write(ID, { type: "send", message: msg(2) }),
    ];
    for (const order of permutations(writes)) {
      const store = await openStore();
      // A first sync of an empty conversation, so every write lands in the domain.
      await store.write(ID, { type: "newest", page: page([], false, 0) });
      for (const write of order) await write(store);
      const held = await rows(store);
      const two = held.find((row) => row.seq === 2);
      // Held as a row, or waiting in `changes` until the row arrives: never the older copy.
      if (two !== undefined) expect(two).toMatchObject({ revision: 2, body: "" });
      await store.write(ID, { type: "forward", after: 0, page: page([msg(1), msg(2)], false, 2) });
      expect((await rows(store)).find((row) => row.seq === 2)).toMatchObject({ revision: 2 });
    }
  });

  it("R3: syncedRevision only rises, and only when a page joins it", async () => {
    const store = await openStore();
    await store.write(ID, { type: "newest", page: page([msg(1)], false, 1, { revision: 5 }) });
    // Never initialised from the page's revision (v3.3 #2).
    expect((await store.meta(ID))!.syncedRevision).toBe(0);
    const skipped = await store.applyChanges(ID, [edited(1, 4)], { after: 3, reached: 4 });
    expect(skipped.advanced).toBe(false);
    expect(skipped.meta.syncedRevision).toBe(0);
    expect((await rows(store))[0]).toMatchObject({ revision: 4 });
    const joined = await store.applyChanges(ID, [edited(1, 5)], { after: 0, reached: 5 });
    expect(joined.meta.syncedRevision).toBe(5);
    await store.applyChanges(ID, [], { after: 0, reached: 2 });
    for (const op of [
      { type: "summary", summary: conv(1, { revision: 9 }) },
      { type: "acked", deliveredThrough: 1 },
      { type: "hint", seq: 3 },
    ] satisfies ReadonlyArray<ChatMetaOp>) {
      await store.write(ID, op);
      expect((await store.meta(ID))!.syncedRevision).toBe(5);
    }
  });

  it("R4: a change to a row not held yet is applied when the row arrives", async () => {
    const store = await openStore();
    await store.write(ID, { type: "newest", page: page([msg(9), msg(10)], true, 10) });
    await store.applyChanges(ID, [recalled(5, 1)], { after: 0, reached: 1 });
    // The backfill page was read before the recall.
    await store.write(ID, {
      type: "backfill",
      before: 9,
      page: page([msg(4), msg(5)], false, 10),
    });
    expect((await rows(store)).find((row) => row.seq === 5)).toMatchObject({
      body: "",
      revision: 1,
    });
  });

  it("R6: changes stay inside the domain and empty once merged", async () => {
    const store = await openStore();
    await store.write(ID, { type: "newest", page: page([msg(5)], true, 5, { retainedFrom: 3 }) });
    // Below where the relay serves pages: never stored, it could never be merged.
    await store.applyChanges(ID, [edited(2, 1)], { after: 0, reached: 1 });
    await store.applyChanges(ID, [edited(4, 2)], { after: 1, reached: 2 });
    await store.write(ID, { type: "backfill", before: 5, page: page([msg(3), msg(4)], false, 5) });
    expect((await rows(store)).map((row) => [row.seq, row.revision ?? 0])).toEqual([
      [3, 0],
      [4, 2],
      [5, 0],
    ]);
    // Clearing drops what came before, rows and changes alike.
    await store.applyChanges(ID, [edited(6, 3)], { after: 2, reached: 3 });
    await store.write(ID, {
      type: "summary",
      summary: conv(6, { readableFrom: 7, metaRevision: 1 }),
    });
    expect(await rows(store)).toEqual([]);
    await store.write(ID, { type: "send", message: msg(6) });
    expect(await rows(store)).toEqual([]);
  });

  it("R8a: a late backfill never moves tailFrom back over a clear", async () => {
    const factory = makeTestChatStoreFactory().factory;
    const a = await factory.open("usr_me");
    const b = await factory.open("usr_me");
    await a.write(ID, { type: "newest", page: page([msg(9), msg(10)], true, 10) });
    // B clears through 10 (tailFrom rises), then A's backfill from before 9 lands.
    await b.write(ID, {
      type: "summary",
      summary: conv(10, { readableFrom: 11, metaRevision: 1 }),
    });
    await a.write(ID, { type: "backfill", before: 9, page: page([msg(7), msg(8)], false, 10) });
    const meta = (await b.meta(ID))!;
    expect(meta.tailFrom).toBe(11);
    expect(await rows(a)).toEqual([]);
  });

  it("R8b: forward pages and acks written out of order keep the furthest, one gap", async () => {
    const factory = makeTestChatStoreFactory().factory;
    const a = await factory.open("usr_me");
    const b = await factory.open("usr_me");
    await a.write(ID, { type: "newest", page: page([msg(1), msg(2)], false, 2) });
    // Both read after 2; the relay had dropped 3..4 meanwhile (retainedFrom 5).
    const later = page([msg(5), msg(6)], false, 6, { retainedFrom: 5 });
    await b.write(ID, { type: "forward", after: 2, page: later });
    await a.write(ID, { type: "forward", after: 2, page: later });
    await a.write(ID, { type: "acked", deliveredThrough: 6 });
    await b.write(ID, { type: "acked", deliveredThrough: 2 });
    const meta = (await a.meta(ID))!;
    expect(meta).toMatchObject({ syncedSeq: 6, ackedSeq: 6, gapAt: [5], tailFrom: 5 });
  });

  it("R9: a backfill read before the relay dropped a prefix stores nothing below it", async () => {
    const store = await openStore();
    await store.write(ID, { type: "newest", page: page([msg(10)], true, 10) });
    await store.write(ID, { type: "summary", summary: conv(10, { retainedFrom: 8 }) });
    await store.write(ID, {
      type: "backfill",
      before: 10,
      page: page([msg(6), msg(7), msg(8), msg(9)], false, 10),
    });
    expect((await rows(store)).map((row) => row.seq)).toEqual([8, 9, 10]);
    // No upper bound: a send and a push newer than the stored summary both stay.
    await store.write(ID, { type: "send", message: msg(11) });
    await store.write(ID, { type: "send", message: msg(12) });
    expect((await store.meta(ID))!.syncedSeq).toBe(12);
    expect((await rows(store)).map((row) => row.seq)).toEqual([8, 9, 10, 11, 12]);
  });

  it("R10: nothing is stored past syncedSeq that it does not join", async () => {
    const store = await openStore();
    // Before any sync a single message is not stored: the first page sets the start.
    expect((await store.write(ID, { type: "send", message: msg(3) })).stale).toBe(true);
    expect(await rows(store)).toEqual([]);
    await store.write(ID, { type: "newest", page: page([msg(9), msg(10)], true, 10) });
    expect((await store.meta(ID))!).toMatchObject({ syncedSeq: 10, tailFrom: 9 });
    const ahead = await store.write(ID, { type: "send", message: msg(15) });
    expect(ahead.stale).toBe(true);
    expect((await store.meta(ID))!.hintedSeq).toBe(15);
    // A forward page that does not join only patches what is held.
    await store.write(ID, {
      type: "forward",
      after: 12,
      page: page([edited(10, 1), msg(13)], false, 13),
    });
    expect((await rows(store)).map((row) => [row.seq, row.revision ?? 0])).toEqual([
      [9, 0],
      [10, 1],
    ]);
    // Banners stay above the oldest held message only.
    await store.write(ID, {
      type: "forward",
      after: 10,
      page: page([msg(14)], false, 14, { retainedFrom: 14 }),
    });
    expect((await store.meta(ID))!.gapAt).toEqual([14]);
    await store.write(ID, {
      type: "summary",
      summary: conv(14, { readableFrom: 15, metaRevision: 2 }),
    });
    expect((await store.meta(ID))!.gapAt).toEqual([]);
  });

  it("first syncs: no gap on the first page; hasMore false starts at retainedFrom", async () => {
    const store = await openStore();
    await store.write(ID, {
      type: "newest",
      page: page([msg(40)], false, 40, { retainedFrom: 40 }),
    });
    expect((await store.meta(ID))!).toMatchObject({ gapAt: [], tailFrom: 40, syncedSeq: 40 });
    // An empty page past what was missed: all of it was dropped, still a gap.
    await store.write(ID, {
      type: "forward",
      after: 40,
      page: page([], false, 50, { retainedFrom: 51 }),
    });
    expect((await store.meta(ID))!.gapAt).toEqual([51]);
  });

  it("files: an upload's saved row survives the message; a recall deletes images", async () => {
    const store = await openStore();
    await store.putFile({
      fileId: "f1",
      conversationId: ID,
      seq: null,
      kind: "image",
      name: "a.png",
      mimeType: "image/png",
      size: 3,
      status: "saved",
      attempts: 0,
      data: new Uint8Array([1, 2, 3]),
    });
    const withImages = (seq: number): ChatMessage => ({
      ...msg(seq),
      attachments: [
        {
          id: seq === 1 ? "f1" : `f${seq}`,
          kind: "image",
          name: "a.png",
          mimeType: "image/png",
          sizeBytes: 3,
        },
      ],
    });
    await store.write(ID, { type: "newest", page: page([withImages(1), withImages(2)], false, 2) });
    expect(await store.getFile("f1")).toMatchObject({ status: "saved", seq: 1 });
    // A received image gets a row only once opened: nothing is fetched or holds back delivery.
    expect(await store.getFile("f2")).toBeUndefined();
    expect(await store.blockingSeq(ID)).toBeUndefined();
    await store.putFile({
      fileId: "f2",
      conversationId: ID,
      seq: 2,
      kind: "image",
      name: "a.png",
      mimeType: "image/png",
      size: 3,
      status: "saved",
      attempts: 0,
      data: new Uint8Array([1, 2, 3]),
    });
    await store.applyChanges(ID, [recalled(2, 1)], { after: 0, reached: 1 });
    expect(await store.getFile("f2")).toBeUndefined();
    expect(await store.blockingSeq(ID)).toBeUndefined();
  });

  it("search: every term, NFKC, Chinese substrings, file names, newest first", async () => {
    const store = await openStore();
    await store.write(ID, {
      type: "newest",
      page: page(
        [
          msg(1, "部署 计划 today"),
          {
            ...msg(2, "see attached"),
            attachments: [
              {
                id: "f",
                kind: "file",
                name: "Ｒｅｐｏｒｔ.pdf",
                mimeType: "application/pdf",
                sizeBytes: 1,
              },
            ],
          },
          { ...recalled(3, 1) },
          msg(4, "计划 again"),
        ],
        false,
        4,
      ),
    });
    const search = (q: string) =>
      store
        .search({ terms: q.split(" "), cursor: null, limit: 10 })
        .then((found) => found.map((row) => row.message.seq));
    expect(await search("计划")).toEqual([4, 1]);
    expect(await search("计划 部署")).toEqual([1]);
    expect(await search("report")).toEqual([2]);
    expect(await search("m3")).toEqual([]);
  });
});

describe("RelayChatConversations on a local store (plan §11 A, §1.1, §2.8)", () => {
  it.effect("shows history from this device while the relay is unreachable", () =>
    Effect.gen(function* () {
      const { factory } = makeTestChatStoreFactory();
      const store = yield* run(() => factory.open("usr_me"));
      yield* run(() =>
        store.write(ID, { type: "newest", page: page([msg(1, "kept here")], false, 1) }),
      );
      const harness = yield* makeHarness({ store: factory, online: false });
      yield* Effect.gen(function* () {
        const chat = yield* service;
        const list = yield* until(chat.conversations, (state) => state.conversations.length === 1);
        expect(list.conversations[0]!.id).toBe(ID);
        const timeline = yield* watch(ID);
        const loaded = yield* until(timeline, (state) => state.loaded);
        expect(loaded.messages.map((m) => m.body)).toEqual(["kept here"]);
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect("acks from where it holds everything, and only with a persistent store", () =>
    Effect.gen(function* () {
      for (const persistent of [true, false]) {
        const { factory } = makeTestChatStoreFactory({ persistent });
        const harness = yield* makeHarness({ store: factory });
        yield* Ref.set(harness.messages, [msg(1), msg(2)]);
        yield* Effect.gen(function* () {
          const timeline = yield* watch(ID);
          yield* until(timeline, (state) => state.syncedSeq === 2);
          yield* settle;
          const calls = yield* SubscriptionRef.get(harness.calls);
          const acks = calls.filter((call) => call.startsWith("delivered:"));
          if (persistent) {
            expect(acks.at(-1)).toBe(
              `delivered:${JSON.stringify([{ conversationId: ID, from: 1, seq: 2 }])}`,
            );
            const store = yield* run(() => factory.open("usr_me"));
            expect((yield* run(() => store.meta(ID)))!.ackedSeq).toBe(2);
          } else expect(acks).toEqual([]);
        }).pipe(Effect.provide(harness.layer), Effect.scoped);
      }
    }),
  );

  it.effect("a new device fills back to retainedFrom before it acks, and shows a banner", () =>
    Effect.gen(function* () {
      const { factory } = makeTestChatStoreFactory();
      const harness = yield* makeHarness({ store: factory });
      yield* Ref.set(
        harness.messages,
        Array.from({ length: 120 }, (_, index) => msg(index + 1)),
      );
      // The relay dropped 1..10 already.
      yield* Ref.set(harness.retainedFrom, 11);
      yield* Effect.gen(function* () {
        const chat = yield* service;
        const timeline = yield* watch(ID);
        const first = yield* until(timeline, (state) => state.loaded);
        // Only the newest page is shown; the fill goes to the store.
        expect(first.messages[0]!.seq).toBe(71);
        yield* settle;
        const store = yield* run(() => factory.open("usr_me"));
        expect((yield* run(() => store.meta(ID)))!.tailFrom).toBe(11);
        const acks = (yield* SubscriptionRef.get(harness.calls)).filter((call) =>
          call.startsWith("delivered:"),
        );
        expect(acks.at(-1)).toBe(
          `delivered:${JSON.stringify([{ conversationId: ID, from: 11, seq: 120 }])}`,
        );
        // Paging back reads the store, then reaches what expired.
        for (let index = 0; index < 4; index++) yield* chat.loadOlder(ID);
        const oldest = yield* SubscriptionRef.get(timeline);
        expect(oldest.messages[0]!.seq).toBe(11);
        expect(oldest).toMatchObject({ hasOlder: false, expiredBefore: 11 });
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect("A8: turning messages off clears memory and stops using the store", () =>
    Effect.gen(function* () {
      const { factory } = makeTestChatStoreFactory();
      let calls = 0;
      const counted: ChatStoreFactory = {
        ...factory,
        open: async (account) => {
          const opened = await factory.open(account);
          return {
            ...opened,
            meta: (id) => {
              calls++;
              return opened.meta(id);
            },
          };
        },
      };
      const harness = yield* makeHarness({ store: counted });
      yield* Ref.set(harness.messages, [msg(1)]);
      yield* Effect.gen(function* () {
        const chat = yield* service;
        const timeline = yield* watch(ID);
        yield* until(timeline, (state) => state.syncedSeq === 1);
        yield* until(chat.conversations, (state) => state.loaded);
        yield* SubscriptionRef.update(harness.preferences, (it) => ({ ...it, enabled: false }));
        yield* until(chat.conversations, (state) => !state.loaded);
        expect((yield* SubscriptionRef.get(timeline)).messages).toEqual([]);
        const before = calls;
        yield* chat.loadOlder(ID);
        expect((yield* chat.search({ q: "m1" })).hits).toEqual([]);
        expect(calls).toBe(before);
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect("A6: an answer for the previous account never reaches the store", () =>
    Effect.gen(function* () {
      const { factory, accounts } = makeTestChatStoreFactory();
      const harness = yield* makeHarness({ store: factory });
      yield* Ref.set(harness.messages, [msg(1)]);
      yield* Effect.gen(function* () {
        const chat = yield* service;
        yield* until(chat.conversations, (state) => state.loaded);
        const gate = yield* Deferred.make<void>();
        yield* Ref.set(harness.listGate, Option.some(gate));
        yield* PubSub.publish(harness.chatChanges, { type: "chat-changed" });
        yield* until(harness.calls, (calls) => calls.filter((c) => c === "list").length === 2);
        yield* Ref.update(harness.messages, (all) => [...all, msg(2)]);
        yield* Ref.set(harness.account, "usr_other");
        yield* SubscriptionRef.update(harness.preferences, (it) => ({
          ...it,
          accountId: "usr_other",
        }));
        yield* until(chat.conversations, (state) => !state.loaded);
        yield* Ref.set(harness.listGate, Option.none());
        yield* Deferred.succeed(gate, undefined);
        yield* settle;
        const mine = accounts.get("usr_me")!;
        expect(mine.metas.get(ID)?.summary?.seq ?? 0).toBeLessThan(2);
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect("A5: deleting holds the lock until signed out; nothing reopens the store", () =>
    Effect.gen(function* () {
      const { factory, accounts, opened } = makeTestChatStoreFactory();
      const harness = yield* makeHarness({ store: factory });
      yield* Ref.set(harness.messages, [msg(1)]);
      yield* Effect.gen(function* () {
        const chat = yield* service;
        const timeline = yield* watch(ID);
        yield* until(timeline, (state) => state.syncedSeq === 1);
        expect((yield* SubscriptionRef.get(chat.localHistory)).present).toBe(true);
        const gate = yield* Deferred.make<void>();
        const openedBefore = opened.length;
        const deleting = yield* chat
          .deleteLocalHistory({
            signOut: Deferred.await(gate).pipe(
              Effect.andThen(Ref.set(harness.account, "")),
              Effect.andThen(
                SubscriptionRef.update(harness.preferences, (it) => ({
                  ...it,
                  accountId: undefined,
                })),
              ),
            ),
          })
          .pipe(Effect.forkScoped);
        yield* settle;
        // A push and a search while signing out wait; the store stays deleted.
        yield* harness.receive("late");
        const searching = yield* chat.search({ q: "late" }).pipe(Effect.forkScoped);
        yield* settle;
        expect(accounts.has("usr_me")).toBe(false);
        expect(opened.length).toBe(openedBefore);
        yield* Deferred.succeed(gate, undefined);
        yield* Fiber.join(deleting);
        yield* Fiber.join(searching);
        expect(accounts.has("usr_me")).toBe(false);
        expect(yield* SubscriptionRef.get(chat.localHistory)).toMatchObject({ present: false });
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect("A5: a failed sign-out reopens an empty store; deleting from Settings refills it", () =>
    Effect.gen(function* () {
      const { factory } = makeTestChatStoreFactory();
      const harness = yield* makeHarness({ store: factory });
      yield* Ref.set(harness.messages, [msg(1)]);
      yield* Effect.gen(function* () {
        const chat = yield* service;
        const timeline = yield* watch(ID);
        yield* until(timeline, (state) => state.syncedSeq === 1);
        const { ChatSignOutError } = yield* Effect.promise(() => import("./chatConversations.ts"));
        const failed = yield* chat
          .deleteLocalHistory({ signOut: Effect.fail(new ChatSignOutError({})) })
          .pipe(Effect.flip);
        expect(failed.step).toBe("sign_out");
        // Still signed in: an empty store opens and the relay fills what it keeps.
        yield* until(timeline, (state) => state.syncedSeq === 1);
        expect(yield* SubscriptionRef.get(chat.localHistory)).toMatchObject({
          present: true,
          persistent: true,
        });
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect("A7: localHistory follows the account while messages are off", () =>
    Effect.gen(function* () {
      const { factory } = makeTestChatStoreFactory();
      yield* run(() => factory.open("usr_me"));
      const harness = yield* makeHarness({ store: factory, enabled: false });
      yield* Effect.gen(function* () {
        const chat = yield* service;
        yield* SubscriptionRef.update(harness.preferences, (it) => ({ ...it }));
        yield* until(chat.localHistory, (state) => state.accountId === "usr_me" && state.present);
        yield* Ref.set(harness.account, "usr_b");
        yield* SubscriptionRef.update(harness.preferences, (it) => ({ ...it, accountId: "usr_b" }));
        const b = yield* until(chat.localHistory, (state) => state.accountId === "usr_b");
        expect(b.present).toBe(false);
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect("A10: a store that fails while prefilling runs from memory, and never acks", () =>
    Effect.gen(function* () {
      const { factory } = makeTestChatStoreFactory();
      let failing = true;
      const broken: ChatStoreFactory = {
        ...factory,
        open: async (account) => {
          const opened = await factory.open(account);
          return {
            ...opened,
            metas: async () => {
              if (failing) throw new DOMException("closed", "InvalidStateError");
              return opened.metas();
            },
          };
        },
      };
      const harness = yield* makeHarness({ store: broken });
      yield* Ref.set(harness.messages, [msg(1)]);
      yield* Effect.gen(function* () {
        const chat = yield* service;
        const timeline = yield* watch(ID);
        yield* until(timeline, (state) => state.syncedSeq === 1);
        yield* settle;
        expect(yield* SubscriptionRef.get(chat.localHistory)).toMatchObject({ persistent: false });
        expect(
          (yield* SubscriptionRef.get(harness.calls)).some((call) => call.startsWith("delivered:")),
        ).toBe(false);
        // Deleting this device's history clears the failure: the next store is used again.
        failing = false;
        yield* chat.deleteLocalHistory();
        yield* until(chat.localHistory, (state) => state.persistent);
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect("A9: invitations read for the previous account are dropped", () =>
    Effect.gen(function* () {
      const { factory } = makeTestChatStoreFactory();
      const harness = yield* makeHarness({ store: factory });
      yield* Effect.gen(function* () {
        const chat = yield* service;
        yield* until(chat.invitations, (state) => state.loaded);
        yield* Ref.set(harness.account, "usr_other");
        yield* SubscriptionRef.update(harness.preferences, (it) => ({
          ...it,
          accountId: "usr_other",
        }));
        const cleared = yield* until(chat.invitations, (state) => !state.loaded);
        expect(cleared.invitations).toEqual([]);
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );
});
