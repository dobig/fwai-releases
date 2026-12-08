import type { ChatMessage } from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Deferred from "effect/Deferred";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { Atom, AtomRegistry } from "effect/reactivity";

import { createChatAtoms } from "../state/chat.ts";
import * as RelayChat from "./chat.ts";
import * as RelayChatConversations from "./chatConversations.ts";
import { type ChatStoreFactory, makeTestChatStoreFactory } from "./fwaiChatStore.ts";
import {
  CONVERSATION,
  groupSummary,
  makeHarness,
  message,
  summary,
  until,
  watch,
} from "./testkit/chatConversations.ts";

// flash-plan v3.1: a conversation opened again shows what memory holds on its first frame, and
// never what memory held for another account, a switched-off chat or a store another tab closed.

const ID = CONVERSATION;
const GROUP = "g1";
const EMPTY = RelayChatConversations.EMPTY_CHAT_TIMELINE_STATE;
const EMPTY_GROUP = RelayChatConversations.EMPTY_CHAT_GROUP_STATE;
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

/** The test store, with gates on reads, searches and closes, and another tab to close it. */
function gatedStore(base: ChatStoreFactory = makeTestChatStoreFactory().factory) {
  const gates: { read?: Gate; search?: Gate; close?: Gate } = {};
  let closedElsewhere: (account: string) => void = () => {};
  const factory: ChatStoreFactory = {
    ...base,
    open: async (account) => {
      const handle = await base.open(account);
      return {
        ...handle,
        meta: async (id) => {
          if (gates.read !== undefined) await gates.read.promise;
          return handle.meta(id);
        },
        range: async (id, bounds) => {
          if (gates.read !== undefined) await gates.read.promise;
          return handle.range(id, bounds);
        },
        search: async (input) => {
          if (gates.search !== undefined) await gates.search.promise;
          return handle.search(input);
        },
        close: async () => {
          if (gates.close !== undefined) await gates.close.promise;
          return handle.close();
        },
      };
    },
    onClosedElsewhere: (listener) => {
      closedElsewhere = listener;
    },
  };
  return { factory, gates, closeElsewhere: (account: string) => closedElsewhere(account) };
}

/** One engine, reached both directly and through the atoms the screens read. */
const setup = (store: ChatStoreFactory) =>
  Effect.gen(function* () {
    const harness = yield* makeHarness({ store });
    const context = yield* Layer.build(
      Layer.mergeAll(
        harness.layer,
        Layer.succeed(RelayChat.RelayChat, {
          preferences: harness.preferences,
        } as unknown as RelayChat.RelayChat["Service"]),
      ),
    );
    const chat = Context.get(context, RelayChatConversations.RelayChatConversations);
    const atoms = createChatAtoms(Atom.runtime(Layer.succeedContext(context)));
    const registry = yield* Effect.acquireRelease(Effect.sync(AtomRegistry.make), (registry) =>
      Effect.sync(() => registry.dispose()),
    );
    const provide = <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.provide(effect, context);
    return { harness, chat, atoms, registry, provide };
  });

const switchAccount = (
  preferences: SubscriptionRef.SubscriptionRef<RelayChat.RelayChatPreferencesState>,
  account: Ref.Ref<string>,
  to: string,
) =>
  Effect.gen(function* () {
    yield* Ref.set(account, to);
    yield* SubscriptionRef.update(preferences, (it) => ({ ...it, accountId: to }));
  });

/** The first value a fresh subscription gives, if it gives one without waiting. */
const firstNow = <A>(stream: Stream.Stream<A>) =>
  Effect.gen(function* () {
    const head = yield* Ref.make(Option.none<A>());
    const fiber = yield* stream.pipe(
      Stream.take(1),
      Stream.runForEach((value) => Ref.set(head, Option.some(value))),
      Effect.forkScoped,
    );
    yield* settle;
    yield* Fiber.interrupt(fiber);
    return yield* Ref.get(head);
  });

const openGroup = (chat: RelayChatConversations.RelayChatConversations["Service"]) =>
  Effect.gen(function* () {
    const latest = yield* SubscriptionRef.make(EMPTY_GROUP);
    yield* chat.group(GROUP).pipe(
      Stream.runForEach((state) => SubscriptionRef.set(latest, state)),
      Effect.forkScoped,
    );
    return latest;
  });

describe("a conversation opened again (flash-plan v3.1)", () => {
  it.effect("shows the timeline memory holds at once, without waiting for the store", () =>
    Effect.gen(function* () {
      const store = gatedStore();
      const { harness, chat, provide } = yield* setup(store.factory);
      yield* Ref.set(harness.messages, [msg(1), msg(2)]);
      yield* provide(
        Effect.gen(function* () {
          yield* Effect.scoped(
            Effect.gen(function* () {
              const timeline = yield* watch(ID);
              yield* until(timeline, (state) => state.syncedSeq === 2);
            }),
          );
          yield* settle;
          store.gates.read = gate();
          const first = yield* firstNow(chat.timeline(ID));
          expect(Option.isSome(first)).toBe(true);
          const shown = Option.getOrThrow(first);
          expect(shown.loaded).toBe(true);
          expect(shown.messages.map((m) => m.body)).toEqual(["m1", "m2"]);
          store.gates.read.release();
        }),
      );
    }).pipe(Effect.scoped),
  );

  it.effect("the screen's atom reads that timeline on its first, synchronous read", () =>
    Effect.gen(function* () {
      const store = gatedStore();
      const { harness, atoms, registry, provide } = yield* setup(store.factory);
      yield* Ref.set(harness.messages, [msg(1)]);
      yield* provide(
        Effect.gen(function* () {
          const unmount = registry.mount(atoms.timelineAtom(ID));
          const timeline = yield* watch(ID);
          yield* until(timeline, (state) => state.syncedSeq === 1);
          yield* settle;
          expect(registry.get(atoms.timelineAtom(ID)).loaded).toBe(true);
          unmount();
          yield* settle;
          expect(registry.getNodes().has(atoms.timelineAtom(ID))).toBe(false);
          store.gates.read = gate();
          const shown = registry.get(atoms.timelineAtom(ID));
          expect(shown.loaded).toBe(true);
          expect(shown.messages.map((m) => m.body)).toEqual(["m1"]);
          store.gates.read.release();
        }),
      );
    }).pipe(Effect.scoped),
  );

  it.effect("a conversation memory never held shows not loaded, without an error, then fills", () =>
    Effect.gen(function* () {
      const store = gatedStore();
      const { harness, chat, provide } = yield* setup(store.factory);
      yield* Ref.set(harness.messages, [msg(1)]);
      yield* provide(
        Effect.gen(function* () {
          yield* until(chat.conversations, (state) => state.loaded);
          yield* settle;
          const readGate = gate();
          store.gates.read = readGate;
          const timeline = yield* SubscriptionRef.make<Option.Option<typeof EMPTY>>(Option.none());
          yield* chat.timeline(ID).pipe(
            Stream.runForEach((state) => SubscriptionRef.set(timeline, Option.some(state))),
            Effect.forkScoped,
          );
          // After the fork, so it runs first (LIFO): a failed expectation lets the read end.
          yield* Effect.addFinalizer(() => Effect.sync(readGate.release));
          yield* settle;
          const first = yield* SubscriptionRef.get(timeline);
          expect(Option.isSome(first)).toBe(true);
          expect(Option.getOrThrow(first).loaded).toBe(false);
          expect(Option.getOrThrow(first).error._tag).toBe("None");
          store.gates.read.release();
          yield* until(timeline, (state) => Option.isSome(state) && state.value.loaded);
        }),
      );
    }).pipe(Effect.scoped),
  );
});

describe("memory of another account or state never shows (flash-plan v3.1 §2.B)", () => {
  type Input = Effect.Success<ReturnType<typeof setup>>;
  type Close = (account: string) => void;
  const saving = (input: Input) =>
    SubscriptionRef.update(input.harness.preferences, (it) => ({ ...it, saving: true }));
  const cases = [
    {
      name: "another account signs in",
      change: (input: Input) =>
        switchAccount(input.harness.preferences, input.harness.account, "usr_other"),
      comesBack: false,
    },
    {
      name: "messages are switched off",
      change: (input: Input) =>
        SubscriptionRef.update(input.harness.preferences, (it) => ({ ...it, enabled: false })),
      comesBack: false,
    },
    {
      name: "another tab closes the store (memory takes over)",
      change: (_input: Input, closeElsewhere: Close) => Effect.sync(() => closeElsewhere("usr_me")),
      comesBack: true,
    },
    // Two changes in a row: the second still closes the gate while the first waits for the lock.
    {
      name: "saving, then messages are switched off",
      first: saving,
      change: (input: Input) =>
        SubscriptionRef.update(input.harness.preferences, (it) => ({ ...it, enabled: false })),
      comesBack: false,
    },
    {
      name: "saving, then another account signs in",
      first: saving,
      change: (input: Input) =>
        switchAccount(input.harness.preferences, input.harness.account, "usr_other"),
      comesBack: false,
    },
    {
      name: "another account's store closes, then this one's",
      first: (_input: Input, closeElsewhere: Close) =>
        Effect.sync(() => closeElsewhere("usr_prev")),
      change: (_input: Input, closeElsewhere: Close) => Effect.sync(() => closeElsewhere("usr_me")),
      comesBack: true,
    },
  ];

  it.effect.each(cases)("while the account lock is held: $name", (testCase) =>
    Effect.gen(function* () {
      const store = gatedStore();
      const input = yield* setup(store.factory);
      const { harness, chat, atoms, registry, provide } = input;
      yield* Ref.set(harness.messages, [msg(1, "for usr_me only")]);
      yield* Ref.set(harness.groups, [groupSummary("owner")]);
      yield* provide(
        Effect.gen(function* () {
          registry.mount(atoms.timelineAtom(ID));
          registry.mount(atoms.groupAtom(GROUP));
          const timeline = yield* watch(ID);
          const group = yield* openGroup(chat);
          yield* until(timeline, (state) => state.syncedSeq === 1);
          yield* until(group, (state) => state.loaded);
          yield* settle;
          expect(registry.get(atoms.timelineAtom(ID)).loaded).toBe(true);
          expect(registry.get(atoms.groupAtom(GROUP)).loaded).toBe(true);

          // A store read for usr_me holds the lock, so nothing clears memory yet.
          const searchGate = gate();
          store.gates.search = searchGate;
          const searching = yield* chat.search({ q: "m1" }).pipe(Effect.forkScoped);
          // After the fork, so it runs first (LIFO): a failed expectation lets the search end.
          yield* Effect.addFinalizer(() => Effect.sync(searchGate.release));
          yield* settle;
          if (testCase.first !== undefined) {
            yield* testCase.first(input, store.closeElsewhere);
            yield* settle;
          }
          yield* testCase.change(input, store.closeElsewhere);
          yield* Effect.yieldNow;
          yield* settle;

          expect(yield* SubscriptionRef.get(timeline)).toBe(EMPTY);
          expect(yield* SubscriptionRef.get(group)).toBe(EMPTY_GROUP);
          expect(yield* firstNow(chat.timeline(ID))).toEqual(Option.some(EMPTY));
          expect(yield* firstNow(chat.group(GROUP))).toEqual(Option.some(EMPTY_GROUP));
          expect(registry.get(atoms.timelineAtom(ID))).toBe(EMPTY);
          expect(registry.get(atoms.groupAtom(GROUP))).toBe(EMPTY_GROUP);

          store.gates.search.release();
          yield* Fiber.await(searching);
          yield* settle;
          if (testCase.comesBack) {
            // The same account, now from memory: the relay fills it again.
            yield* until(timeline, (state) => state.syncedSeq === 1);
            yield* settle;
            expect(registry.get(atoms.timelineAtom(ID)).loaded).toBe(true);
          } else {
            yield* settle;
            const bodies = (yield* SubscriptionRef.get(timeline)).messages.map((m) => m.body);
            expect(bodies).not.toContain("for usr_me only");
            expect(registry.get(atoms.timelineAtom(ID)).messages.map((m) => m.body)).not.toContain(
              "for usr_me only",
            );
          }
        }),
      );
    }).pipe(Effect.scoped),
  );

  it.effect("a close notice handled by a delete of the history leaves the new store shown", () =>
    Effect.gen(function* () {
      const store = gatedStore();
      const { harness, chat, atoms, registry, provide } = yield* setup(store.factory);
      yield* Ref.set(harness.messages, [msg(1)]);
      yield* provide(
        Effect.gen(function* () {
          registry.mount(atoms.timelineAtom(ID));
          const timeline = yield* watch(ID);
          yield* until(timeline, (state) => state.syncedSeq === 1);
          yield* settle;
          // The delete holds the lock while the old store closes; two notices come meanwhile.
          store.gates.close = gate();
          const deleting = yield* chat.deleteLocalHistory().pipe(Effect.forkScoped);
          yield* settle;
          store.closeElsewhere("usr_me");
          yield* settle;
          store.closeElsewhere("usr_me");
          yield* settle;
          store.gates.close.release();
          yield* Fiber.join(deleting);
          yield* settle;
          yield* until(timeline, (state) => state.syncedSeq === 1);
          yield* settle;
          const history = yield* SubscriptionRef.get(chat.localHistory);
          expect(history.persistent).toBe(true);
          expect(history.closedElsewhere).toBe(false);
          expect(registry.get(atoms.timelineAtom(ID)).loaded).toBe(true);
        }),
      );
    }).pipe(Effect.scoped),
  );

  it.effect(
    "a switch while the conversation's lock is held still shows the new account's rows",
    () =>
      Effect.gen(function* () {
        const base = makeTestChatStoreFactory();
        const other = yield* Effect.promise(() => base.factory.open("usr_other"));
        yield* Effect.promise(() =>
          other.write(ID, {
            type: "newest",
            page: {
              messages: [msg(1, "usr_other's copy")],
              hasMore: false,
              conversation: summary(1, 1),
            },
          }),
        );
        yield* Effect.promise(() => other.close());
        const { harness, chat, provide } = yield* setup(base.factory);
        yield* Ref.set(harness.messages, [msg(1)]);
        yield* provide(
          Effect.gen(function* () {
            yield* until(chat.conversations, (state) => state.loaded);
            yield* settle;
            // usr_me's pull is in flight and holds the conversation's lock, not the account's.
            const reads = (calls: ReadonlyArray<string>) =>
              calls.filter((c) => c.startsWith("messages:")).length;
            const before = reads(yield* SubscriptionRef.get(harness.calls));
            const firstPage = yield* Deferred.make<void>();
            yield* Ref.set(harness.messagesGate, Option.some(firstPage));
            yield* watch(ID);
            yield* until(harness.calls, (calls) => reads(calls) > before);
            // Opened again: its store read waits for that lock.
            const timeline = yield* watch(ID);
            yield* settle;
            // Offline from here: sync passes stop, so only the reopened read can fill it.
            yield* Ref.set(harness.online, false);
            yield* switchAccount(harness.preferences, harness.account, "usr_other");
            yield* settle;
            yield* Deferred.succeed(firstPage, undefined);
            const shown = yield* until(timeline, (state) => state.loaded);
            expect(shown.messages.map((m) => m.body)).toEqual(["usr_other's copy"]);
          }),
        );
      }).pipe(Effect.scoped),
  );
});
