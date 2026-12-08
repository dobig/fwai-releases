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

// Plan §11 A1–A3, A8(b), R8(c) and §2.6: the account lock seen from the store's side, under
// interleavings the tests force with gates; and the store's write rules under every order.

type Harness = Effect.Success<ReturnType<typeof makeHarness>>;
const ID = CONVERSATION;
const settle = Effect.yieldNow.pipe(Effect.repeat({ times: 60 }));
const msg = (seq: number, body = `m${seq}`): ChatMessage => message(seq, "usr_alice", body, null);

interface Gate {
  readonly promise: Promise<void>;
  readonly release: () => void;
}
const gate = (): Gate => {
  let release = () => {};
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
};

const HANDLE_METHODS = [
  "write",
  "writeMany",
  "applyChanges",
  "meta",
  "metas",
  "range",
  "search",
  "getFile",
  "putFile",
  "deleteFile",
  "files",
  "blockingSeq",
] as const;

/**
 * Records every handle call with the handle it went to, and any call to a handle that is closing
 * or closed (plan §11 A1: the engine reaches a handle only under the lock that closes it).
 */
function instrument(base: ChatStoreFactory = makeTestChatStoreFactory().factory) {
  const log: Array<string> = [];
  const violations: Array<string> = [];
  const accounts = new Map<number, string>();
  const gates: { close?: Gate; search?: Gate } = {};
  let handles = 0;
  let open = 0;
  let maxOpen = 0;
  const openNow = new Set<number>();
  const factory: ChatStoreFactory = {
    ...base,
    open: async (account) => {
      const handle = await base.open(account);
      const id = ++handles;
      accounts.set(id, account);
      let state: "open" | "closing" | "closed" = "open";
      open++;
      openNow.add(id);
      maxOpen = Math.max(maxOpen, open);
      log.push(`open#${id}`);
      const wrapped = { ...handle } as Record<string, unknown>;
      for (const name of HANDLE_METHODS) {
        wrapped[name] = async (...args: ReadonlyArray<unknown>) => {
          if (state !== "open") violations.push(`${name} on ${state} #${id}`);
          log.push(`${name}#${id}`);
          if (name === "search" && gates.search !== undefined) await gates.search.promise;
          return (handle[name] as (...args: ReadonlyArray<unknown>) => Promise<unknown>)(...args);
        };
      }
      wrapped.close = async () => {
        state = "closing";
        log.push(`close#${id}`);
        if (gates.close !== undefined) await gates.close.promise;
        await handle.close();
        state = "closed";
        open--;
        openNow.delete(id);
        log.push(`closed#${id}`);
      };
      return wrapped as unknown as ChatStoreHandle;
    },
  };
  return {
    factory,
    log,
    violations,
    gates,
    accounts,
    openNow,
    get maxOpen() {
      return maxOpen;
    },
  };
}

const switchAccount = (harness: Harness, account: string) =>
  Effect.gen(function* () {
    yield* Ref.set(harness.account, account);
    yield* SubscriptionRef.update(harness.preferences, (it) => ({ ...it, accountId: account }));
  });

describe("account lock as the store sees it (plan §11 A)", () => {
  it.effect(
    "A6/R1: a page read for the previous account reaches neither the new memory nor its store",
    () =>
      Effect.gen(function* () {
        const base = makeTestChatStoreFactory();
        const harness = yield* makeHarness({ store: base.factory });
        yield* Ref.set(harness.messages, [msg(1, "for usr_me only")]);
        yield* Effect.gen(function* () {
          const chat = yield* service;
          yield* until(chat.conversations, (state) => state.loaded);
          yield* settle;
          // usr_me opens a conversation it never synced; its first page is in flight.
          const held = yield* Deferred.make<void>();
          yield* Ref.set(harness.messagesGate, Option.some(held));
          const timeline = yield* watch(ID);
          yield* until(harness.calls, (calls) =>
            calls.includes(`messages:${JSON.stringify({ limit: 50 })}`),
          );
          yield* switchAccount(harness, "usr_other");
          yield* until(chat.conversations, (state) => state.loaded);
          yield* Deferred.succeed(held, undefined);
          yield* settle;
          yield* settle;
          expect(
            (yield* SubscriptionRef.get(chat.conversations)).conversations.map((c) => c.id),
          ).not.toContain(ID);
          expect((yield* SubscriptionRef.get(timeline)).messages).toEqual([]);
          expect(base.accounts.get("usr_other")?.metas.has(ID) ?? false).toBe(false);
          expect(base.accounts.get("usr_other")?.messages.get(ID)?.size ?? 0).toBe(0);
        }).pipe(Effect.provide(harness.layer), Effect.scoped);
      }),
  );

  it.effect("A1: while a handle closes, a search and a push wait, then reach the new handle", () =>
    Effect.gen(function* () {
      const store = instrument();
      const harness = yield* makeHarness({ store: store.factory });
      yield* Ref.set(harness.messages, [msg(1)]);
      yield* Effect.gen(function* () {
        const chat = yield* service;
        const timeline = yield* watch(ID);
        yield* until(timeline, (state) => state.syncedSeq === 1);
        yield* settle;
        store.gates.close = gate();
        yield* switchAccount(harness, "usr_other");
        yield* settle;
        expect(store.log.at(-1)).toBe("close#1");
        const from = store.log.length;
        const searching = yield* chat.search({ q: "m1" }).pipe(Effect.forkScoped);
        yield* harness.receive("during the close");
        yield* settle;
        // Nothing reached any handle while #1 was closing.
        expect(store.log.slice(from)).toEqual([]);
        store.gates.close.release();
        yield* Fiber.join(searching);
        yield* settle;
        const after = store.log.slice(from);
        expect(after[0]).toBe("closed#1");
        expect(after.filter((call) => call.endsWith("#1"))).toEqual(["closed#1"]);
        expect(after).toContain("open#2");
        expect(store.accounts.get(2)).toBe("usr_other");
        expect(store.violations).toEqual([]);
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect("A2: a handle in use is closed only after the work on it returns", () =>
    Effect.gen(function* () {
      const store = instrument();
      const harness = yield* makeHarness({ store: store.factory });
      yield* Ref.set(harness.messages, [msg(1)]);
      yield* Effect.gen(function* () {
        const chat = yield* service;
        const timeline = yield* watch(ID);
        yield* until(timeline, (state) => state.syncedSeq === 1);
        yield* settle;
        store.gates.search = gate();
        const searching = yield* chat.search({ q: "m1" }).pipe(Effect.forkScoped);
        yield* settle;
        expect(store.log.at(-1)).toBe("search#1");
        // The account and the switch change while the search holds the handle.
        yield* switchAccount(harness, "usr_other");
        yield* SubscriptionRef.update(harness.preferences, (it) => ({ ...it, enabled: false }));
        yield* settle;
        expect(store.log).not.toContain("close#1");
        store.gates.search.release();
        yield* Fiber.join(searching);
        yield* settle;
        const searched = store.log.lastIndexOf("search#1");
        expect(store.log.indexOf("close#1")).toBeGreaterThan(searched);
        expect(store.violations).toEqual([]);
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect("A3: under twenty interleaved changes at most one handle is open, the right one", () =>
    Effect.gen(function* () {
      const store = instrument();
      const harness = yield* makeHarness({ store: store.factory });
      yield* Ref.set(harness.messages, [msg(1)]);
      yield* Effect.gen(function* () {
        const chat = yield* service;
        yield* watch(ID);
        // A fixed pseudo-random order, so a failure replays.
        let seed = 7;
        const next = () => (seed = (seed * 48271) % 2147483647) % 5;
        const ops = Array.from({ length: 20 }, (_, index) => {
          switch (next()) {
            case 0:
              return switchAccount(harness, index % 2 === 0 ? "usr_other" : "usr_me");
            case 1:
              return SubscriptionRef.update(harness.preferences, (it) => ({
                ...it,
                enabled: !it.enabled,
              }));
            case 2:
              return chat.search({ q: "m1" }).pipe(Effect.ignore);
            case 3:
              return harness.receive(`push ${index}`);
            default:
              return chat.refresh;
          }
        });
        yield* Effect.all(ops, { concurrency: "unbounded", discard: true });
        yield* settle;
        yield* chat.refresh;
        yield* settle;
        expect(store.maxOpen).toBeLessThanOrEqual(1);
        expect(store.violations).toEqual([]);
        const account = yield* Ref.get(harness.account);
        const preferences = yield* SubscriptionRef.get(harness.preferences);
        const want = preferences.enabled && preferences.accountId === account ? account : undefined;
        expect([...store.openNow].map((id) => store.accounts.get(id))).toEqual(
          want === undefined ? [] : [want],
        );
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect(
    "A8b: another tab deleting the store clears memory at once and goes on from the relay",
    () =>
      Effect.gen(function* () {
        const base = makeTestChatStoreFactory();
        let closedElsewhere: (account: string) => void = () => {};
        const factory: ChatStoreFactory = {
          ...base.factory,
          onClosedElsewhere: (listener) => {
            closedElsewhere = listener;
          },
        };
        const harness = yield* makeHarness({ store: factory });
        yield* Ref.set(harness.messages, [msg(1)]);
        yield* Effect.gen(function* () {
          const chat = yield* service;
          const timeline = yield* watch(ID);
          yield* until(timeline, (state) => state.syncedSeq === 1);
          yield* until(chat.conversations, (state) => state.loaded);
          yield* settle;
          const opened = base.opened.length;
          // What the IndexedDB store does on `versionchange`, with no push to follow.
          closedElsewhere("usr_me");
          yield* until(chat.localHistory, (state) => state.closedElsewhere && !state.persistent);
          // The list and the conversation come back from the relay, in memory.
          yield* until(chat.conversations, (state) => state.loaded);
          yield* until(timeline, (state) => state.syncedSeq === 1);
          const acksBefore = (yield* SubscriptionRef.get(harness.calls)).filter((call) =>
            call.startsWith("delivered:"),
          ).length;
          yield* harness.receive("after the other tab");
          yield* until(timeline, (state) => state.syncedSeq === 2);
          yield* settle;
          expect(
            (yield* SubscriptionRef.get(harness.calls)).filter((call) =>
              call.startsWith("delivered:"),
            ),
          ).toHaveLength(acksBefore);
          // Never reopened, so the deleted store is not made again.
          expect(base.opened.length).toBe(opened);
        }).pipe(Effect.provide(harness.layer), Effect.scoped);
      }),
  );
});

describe("list preview from this device (plan §2.6)", () => {
  it.effect("shows the newest held message when the relay has no preview, and sorts by it", () =>
    Effect.gen(function* () {
      const base = makeTestChatStoreFactory();
      const later = "2026-12-06T09:00:00.000Z";
      const held = { ...msg(3, "kept on this phone"), createdAt: later };
      const store = yield* Effect.promise(() => base.factory.open("usr_me"));
      yield* Effect.promise(() =>
        store.write(ID, {
          type: "newest",
          page: { messages: [msg(1), msg(2), held], hasMore: false, conversation: summary(3, 3) },
        }),
      );
      const harness = yield* makeHarness({ store: base.factory });
      // The relay dropped the rows: its summary has seq 3 and no preview.
      yield* Ref.set(harness.messages, [msg(1), msg(2), held]);
      yield* Effect.gen(function* () {
        const chat = yield* service;
        const list = yield* until(
          chat.conversations,
          (state) => state.loaded && state.conversations[0]?.lastMessage !== null,
        );
        expect(list.conversations[0]).toMatchObject({
          lastMessage: { seq: 3, text: "kept on this phone" },
          updatedAt: later,
        });
        expect(T0 < later).toBe(true);
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );
});

const conv = (seq: number, extra: Partial<ChatConversationSummary> = {}) => ({
  ...summary(seq, 0),
  ...extra,
});
const pageOf = (
  messages: ReadonlyArray<ChatMessage>,
  hasMore: boolean,
  seq: number,
  extra: Partial<ChatConversationSummary> = {},
) => ({ messages, hasMore, conversation: conv(seq, extra) });

function permutations<A>(items: ReadonlyArray<A>): ReadonlyArray<ReadonlyArray<A>> {
  if (items.length <= 1) return [items];
  return items.flatMap((item, index) =>
    permutations([...items.slice(0, index), ...items.slice(index + 1)]).map((rest) => [
      item,
      ...rest,
    ]),
  );
}

describe("sync state under every order of writes (plan §11 R8c)", () => {
  it("keeps the progress fields at their furthest and the domain whole, in any order", async () => {
    const ops: ReadonlyArray<ChatMetaOp> = [
      { type: "forward", after: 5, page: pageOf([msg(6), msg(7)], false, 7) },
      { type: "forward", after: 7, page: pageOf([msg(10)], false, 10, { retainedFrom: 10 }) },
      { type: "acked", deliveredThrough: 7 },
      { type: "acked", deliveredThrough: 3 },
      { type: "hint", seq: 12 },
      { type: "summary", summary: conv(10, { readableFrom: 3, metaRevision: 1 }) },
    ];
    for (const order of permutations(ops)) {
      const { factory } = makeTestChatStoreFactory();
      const store = await factory.open("usr_me");
      await store.write(ID, {
        type: "newest",
        page: pageOf([msg(1), msg(2), msg(3), msg(4), msg(5)], false, 5),
      });
      for (const op of order) await store.write(ID, op);
      const meta = (await store.meta(ID))!;
      const held = (await store.range(ID, { limit: 100 })).messages.map((m) => m.seq);
      expect(meta.ackedSeq).toBe(7);
      expect(meta.hintedSeq).toBe(12);
      expect(meta.summary?.readableFrom).toBe(3);
      // Nothing below what was deleted, nothing past syncedSeq (R10).
      expect(Math.min(...held)).toBeGreaterThanOrEqual(3);
      expect(Math.max(...held)).toBeLessThanOrEqual(meta.syncedSeq);
      // Each run is unbroken from tailFrom up to syncedSeq, and a banner sits only above it.
      expect(meta.tailFrom).toBeGreaterThanOrEqual(3);
      for (const seq of held.filter((s) => s >= meta.tailFrom)) {
        expect(seq).toBeLessThanOrEqual(meta.syncedSeq);
      }
      expect(meta.gapAt.every((g) => meta.oldestSeq !== undefined && g > meta.oldestSeq)).toBe(
        true,
      );
      // The forward page that joined is held whichever order it came in.
      if (held.includes(10)) expect(held).toEqual(expect.arrayContaining([6, 7]));
    }
  });
});

describe("review follow-ups", () => {
  it("R4: a download finishing after a recall or a clear does not bring the file back", async () => {
    const { factory } = makeTestChatStoreFactory();
    const store = await factory.open("usr_me");
    const image = {
      fileId: "img-10",
      conversationId: ID,
      seq: 10,
      kind: "image" as const,
      name: "a.png",
      mimeType: "image/png",
      size: 3,
      status: "pending" as const,
      attempts: 0,
    };
    await store.putFile(image);
    // The recall's transaction deletes the row while the bytes are on their way.
    await store.deleteFile("img-10");
    const saved = await store.updateFile({ ...image, status: "saved", data: new Uint8Array(3) });
    expect(saved).toBe(false);
    expect(await store.getFile("img-10")).toBeUndefined();
    expect(await store.blockingSeq(ID)).toBeUndefined();
  });

  it.effect("R7: deleting a conversation on this side drops its expired banners", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ store: makeTestChatStoreFactory().factory });
      yield* Ref.set(harness.messages, [msg(1), msg(2), msg(5), msg(6)]);
      yield* Ref.set(harness.retainedFrom, 5);
      yield* Effect.gen(function* () {
        const timeline = yield* watch(ID);
        yield* until(timeline, (state) => state.expiredBefore === 5);
        const cleared = { ...summary(6, 6), readableFrom: 7, metaRevision: 1 };
        yield* PubSub.publish(harness.chatChanges, {
          type: "chat-conversation",
          v: 1,
          conversation: cleared,
          metaRevision: 1,
        });
        const after = yield* until(timeline, (state) => state.messages.length === 0);
        expect(after).toMatchObject({ expiredBefore: null, gapAt: [], hasOlder: false });
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );
});

describe("second review follow-ups", () => {
  it.effect("a conversation event that does not move readableFrom leaves the timeline alone", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ store: makeTestChatStoreFactory().factory });
      yield* Ref.set(
        harness.messages,
        Array.from({ length: 60 }, (_, index) => msg(index + 1)),
      );
      yield* Effect.gen(function* () {
        const timeline = yield* watch(ID);
        yield* until(timeline, (state) => state.loaded && state.hasOlder);
        const event = (metaRevision: number) => ({
          type: "chat-conversation" as const,
          v: 1 as const,
          conversation: { ...summary(60, 60), readableFrom: 2, metaRevision },
          metaRevision,
        });
        // Joined late (readableFrom 2): every later event repeats it.
        yield* PubSub.publish(harness.chatChanges, event(1));
        yield* settle;
        expect((yield* SubscriptionRef.get(timeline)).hasOlder).toBe(true);
        yield* PubSub.publish(harness.chatChanges, event(2));
        yield* settle;
        expect((yield* SubscriptionRef.get(timeline)).hasOlder).toBe(true);
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it("keeps an opened file only with a held, untaken-back message, so a recall deletes it", async () => {
    const { factory } = makeTestChatStoreFactory();
    const store = await factory.open("usr_me");
    await store.write(ID, {
      type: "newest",
      page: { messages: [msg(1), msg(2)], hasMore: false, conversation: summary(2, 2) },
    });
    const file = (seq: number, fileId: string) => ({
      fileId,
      conversationId: ID,
      seq,
      kind: "file" as const,
      name: "notes.pdf",
      mimeType: "application/pdf",
      size: 3,
      status: "saved" as const,
      attempts: 0,
      data: new Uint8Array(3),
    });
    expect(await store.keepFile(file(9, "not-held"))).toBe("not_held");
    expect(await store.keepFile(file(2, "kept"))).toBe("kept");
    await store.applyChanges(
      ID,
      [
        {
          ...msg(2),
          body: "",
          revision: 1,
          recalled: { userId: "usr_alice", username: "alice", at: T0 },
        },
      ],
      { after: 0, reached: 1 },
    );
    expect(await store.getFile("kept")).toBeUndefined();
    expect(await store.keepFile(file(2, "kept"))).toBe("taken_back");
    // Deleted on this side: below readableFrom it is taken back too.
    await store.write(ID, {
      type: "summary",
      summary: { ...summary(2, 2), readableFrom: 3, metaRevision: 1 },
    });
    expect(await store.keepFile(file(1, "cleared"))).toBe("taken_back");
  });
});

describe("third review follow-ups", () => {
  it("returns a change to a message not held, and a file of it counts as taken back", async () => {
    const { factory } = makeTestChatStoreFactory();
    const store = await factory.open("usr_me");
    await store.write(ID, {
      type: "newest",
      page: { messages: [msg(50)], hasMore: true, conversation: summary(50, 50) },
    });
    // Seq 40 is shown from a search window, not stored; its author takes it back.
    const recall = {
      ...msg(40),
      body: "",
      revision: 1,
      recalled: { userId: "usr_alice", username: "alice", at: T0 },
    };
    const result = await store.applyChanges(ID, [recall], { after: 0, reached: 1 });
    expect(result.rows.map((row) => [row.seq, row.recalled !== undefined])).toEqual([[40, true]]);
    expect(
      await store.keepFile({
        fileId: "f40",
        conversationId: ID,
        seq: 40,
        kind: "file",
        name: "plan.pdf",
        mimeType: "application/pdf",
        size: 1,
        status: "saved",
        attempts: 0,
        data: new Uint8Array(1),
      }),
    ).toBe("taken_back");
  });
});

describe("fourth review follow-ups", () => {
  it.effect("a recall pushed while a search window's page is in flight is not undone by it", () =>
    Effect.gen(function* () {
      const base = makeTestChatStoreFactory();
      const harness = yield* makeHarness({ store: base.factory });
      yield* Ref.set(
        harness.messages,
        Array.from({ length: 120 }, (_, index) => msg(index + 1)),
      );
      yield* Effect.gen(function* () {
        const chat = yield* service;
        const timeline = yield* watch(ID);
        yield* until(timeline, (state) => state.syncedSeq === 120);
        yield* settle;
        // This device holds 61.. only (as before a fill reached further back).
        const rows = base.accounts.get("usr_me")!.messages.get(ID)!;
        for (const seq of rows.keys()) if (seq < 61) rows.delete(seq);
        const held = yield* Deferred.make<void>();
        yield* Ref.set(harness.messagesGate, Option.some(held));
        const jumping = yield* chat.jumpTo(ID, 40).pipe(Effect.forkScoped);
        yield* until(harness.calls, (calls) =>
          calls.includes(`messages:${JSON.stringify({ before: 61, limit: 50 })}`),
        );
        // The relay read the page before the recall; the recall is pushed meanwhile.
        yield* PubSub.publish(harness.chatChanges, {
          type: "chat-message-changed",
          v: 1,
          conversationId: ID,
          revision: 1,
          message: {
            ...msg(40),
            body: "",
            revision: 1,
            recalled: { userId: "usr_alice", username: "alice", at: T0 },
          },
        });
        yield* settle;
        yield* Deferred.succeed(held, undefined);
        yield* Fiber.join(jumping);
        const shown = (yield* SubscriptionRef.get(timeline)).around?.messages.find(
          (m) => m.seq === 40,
        );
        expect(shown).toMatchObject({ body: "", revision: 1 });
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );
});

describe("fifth review follow-ups", () => {
  it("a search page read before a sweep shows no unheld row below retainedFrom", async () => {
    const { factory } = makeTestChatStoreFactory();
    const store = await factory.open("usr_me");
    await store.write(ID, {
      type: "newest",
      page: { messages: [msg(50)], hasMore: true, conversation: summary(50, 50) },
    });
    // The sweep moved past 45 after the page was read; its admin delete there was trimmed.
    await store.write(ID, { type: "summary", summary: { ...summary(50, 50), retainedFrom: 45 } });
    const shown = await store.overlay(ID, [msg(40), msg(46), msg(50)]);
    expect(shown.map((m) => m.seq)).toEqual([46, 50]);
  });

  it("a memory store reports the files a recall removes, for platform copies", async () => {
    const removed: Array<string> = [];
    const { memoryChatStore } = await import("./fwaiChatStore.ts");
    const store = memoryChatStore("usr_me", { onFileRemoved: (fileId) => removed.push(fileId) });
    const image = {
      ...msg(2),
      attachments: [
        { id: "img-2", kind: "image" as const, name: "a.png", mimeType: "image/png", sizeBytes: 1 },
      ],
    };
    await store.write(ID, {
      type: "newest",
      page: { messages: [msg(1), image], hasMore: false, conversation: summary(2, 2) },
    });
    // Opened here, so kept.
    await store.putFile({
      fileId: "img-2",
      conversationId: ID,
      seq: 2,
      kind: "image",
      name: "a.png",
      mimeType: "image/png",
      size: 1,
      status: "saved",
      attempts: 0,
      data: new Uint8Array(1),
    });
    await store.applyChanges(
      ID,
      [
        {
          ...msg(2),
          body: "",
          revision: 1,
          recalled: { userId: "usr_alice", username: "alice", at: T0 },
        },
      ],
      { after: 0, reached: 1 },
    );
    expect(removed).toEqual(["img-2"]);
  });
});

describe("diff review follow-ups (v3.7 send rule)", () => {
  it.effect("a confirmed send the store does not take still leaves pending", () =>
    Effect.gen(function* () {
      const base = makeTestChatStoreFactory();
      const harness = yield* makeHarness({ store: base.factory });
      yield* Ref.set(
        harness.messages,
        Array.from({ length: 10 }, (_, index) => msg(index + 1)),
      );
      yield* Effect.gen(function* () {
        const chat = yield* service;
        const timeline = yield* watch(ID);
        yield* until(timeline, (state) => state.syncedSeq === 10);
        yield* settle;
        yield* Ref.set(harness.failSends, true);
        yield* chat.send(ID, "hello");
        const failed = yield* until(timeline, (state) => state.pending[0]?.status === "failed");
        const clientMessageId = failed.pending[0]!.clientMessageId;
        // The relay already had it at seq 5 (an earlier try went through); this device does not
        // hold seq 5 (below where it holds everything), so the store takes no row for it.
        yield* Ref.set(harness.failSends, false);
        yield* Ref.update(harness.messages, (all) =>
          all.map((m) => (m.seq === 5 ? message(5, "usr_me", "hello", clientMessageId) : m)),
        );
        base.accounts.get("usr_me")!.messages.get(ID)!.delete(5);
        yield* chat.retry(ID, clientMessageId);
        yield* settle;
        expect((yield* SubscriptionRef.get(timeline)).pending).toEqual([]);
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );
});

describe("diff review follow-ups (attempt shows unstored sends)", () => {
  it.effect("a send at or below syncedSeq that is not held is not shown out of order", () =>
    Effect.gen(function* () {
      const base = makeTestChatStoreFactory();
      const harness = yield* makeHarness({ store: base.factory });
      yield* Ref.set(
        harness.messages,
        Array.from({ length: 100 }, (_, index) => msg(index + 1)),
      );
      yield* Effect.gen(function* () {
        const chat = yield* service;
        const timeline = yield* watch(ID);
        const loaded = yield* until(timeline, (state) => state.syncedSeq === 100);
        const first = loaded.messages[0]!.seq;
        yield* settle;
        yield* Ref.set(harness.failSends, true);
        yield* chat.send(ID, "hello");
        const failed = yield* until(timeline, (state) => state.pending[0]?.status === "failed");
        const clientMessageId = failed.pending[0]!.clientMessageId;
        // An earlier try went through at seq 10, which this device does not hold.
        yield* Ref.set(harness.failSends, false);
        yield* Ref.update(harness.messages, (all) =>
          all.map((m) => (m.seq === 10 ? message(10, "usr_me", "hello", clientMessageId) : m)),
        );
        base.accounts.get("usr_me")!.messages.get(ID)!.delete(10);
        yield* chat.retry(ID, clientMessageId);
        yield* settle;
        const after = yield* SubscriptionRef.get(timeline);
        expect(after.pending).toEqual([]);
        // Not placed into the shown run below its first message.
        expect(after.messages[0]!.seq).toBe(first);
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect("an unjoined send shows as this device knows it: a recall in changes wins", () =>
    Effect.gen(function* () {
      const base = makeTestChatStoreFactory();
      const harness = yield* makeHarness({ store: base.factory });
      yield* Ref.set(harness.messages, [msg(1)]);
      yield* Effect.gen(function* () {
        const chat = yield* service;
        const timeline = yield* watch(ID);
        yield* until(timeline, (state) => state.syncedSeq === 1);
        yield* settle;
        // Someone sends seq 2 first; this device has not pulled it, so our send (seq 3) is stale.
        yield* Ref.update(harness.messages, (all) => [...all, msg(2)]);
        const store = yield* Effect.promise(() => base.factory.open("usr_me"));
        // The recall of seq 3 is already known here (pushed before the send's answer).
        yield* Effect.promise(() =>
          store.applyChanges(
            ID,
            [
              {
                ...message(3, "usr_me", "", null),
                revision: 1,
                recalled: { userId: "usr_me", username: "me", at: T0 },
              },
            ],
            { after: 5, reached: 1 },
          ),
        );
        yield* Ref.set(harness.messagesGate, Option.some(yield* Deferred.make<void>()));
        yield* chat.send(ID, "secret");
        const shown = (yield* SubscriptionRef.get(timeline)).messages.find((m) => m.seq === 3);
        expect(shown?.recalled).toBeDefined();
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );
});
