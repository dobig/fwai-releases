import { describe, expect, it } from "@effect/vitest";
import {
  type ChatBot,
  EnvironmentId,
  type FwaiChatBotsState,
  ThreadId,
  WS_METHODS,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { Atom, AtomRegistry } from "effect/reactivity";

import type { FwaiAccountSession, FwaiAccountState } from "../account/fwaiAccountSession.ts";
import {
  AVAILABLE_CONNECTION_STATE,
  type PreparedConnection,
  PrimaryConnectionTarget,
  type SupervisorConnectionState,
} from "../connection/model.ts";
import * as EnvironmentRegistry from "../connection/registry.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import type * as RpcSession from "../rpc/session.ts";
import { createFwaiChatBotsStateAtoms } from "./fwaiChatBotCommands.ts";
import { GROUP_BOT_MEMORY_KEY } from "./fwaiGroupBotMemory.ts";
import {
  EMPTY_GROUP_BOT_THREAD_KEYS,
  type GroupBotThreadKeys,
  groupBotEnvironmentsKey,
} from "./fwaiGroupBotThreads.ts";

// Group AI threads are filed from the first frame: the last answer's ids are remembered
// per account in synchronous storage, a refresh keeps the last answer, and signing out, another
// account or messages off forget both.

class OfflineError extends Schema.TaggedError<OfflineError>()("OfflineError", {
  message: Schema.String,
}) {}

const TARGET = new PrimaryConnectionTarget({
  environmentId: EnvironmentId.make("bots-environment"),
  label: "Bots environment",
  httpBaseUrl: "https://bots.example.test",
  wsBaseUrl: "wss://bots.example.test",
});
const env = TARGET.environmentId;
const environmentsKey = groupBotEnvironmentsKey([{ environmentId: env }]);
const NOW = "2026-06-02T00:00:00.000Z";

const bot = (threadId: string, status: ChatBot["status"] = "active"): ChatBot => ({
  id: `bot-${threadId}`,
  conversationId: "group-1",
  name: "Helper",
  ownerUserId: "owner",
  ownerUsername: "owner",
  environmentId: env,
  threadId: ThreadId.make(threadId),
  status,
  pausedReason: null,
  policy: {
    mentionPolicy: "all_members",
    selectedUserIds: [],
    runtimeModeCeiling: null,
    allowSchedules: true,
  },
  createdSeq: 1,
  lastReplySeq: null,
  createdAt: NOW,
});

const state = (bots: ReadonlyArray<ChatBot>, retired: ReadonlyArray<string> = []) =>
  ({
    relayLinked: true,
    tunnel: true,
    bots,
    retiredThreadIds: retired.map((id) => ThreadId.make(id)),
  }) satisfies FwaiChatBotsState;

const signedIn = (id: string) =>
  ({ status: "signedIn", user: { id }, access: "granted" }) as unknown as FwaiAccountState;

const remembered = (accountId: string, live: string[], retired: string[] = []) =>
  JSON.stringify({ accountId, environments: { [env]: { live, retired } } });

const keyOf = (threadId: string) => `${env}:${threadId}`;
const listed = (keys: GroupBotThreadKeys) => ({ live: [...keys.live], retired: [...keys.retired] });

const setup = Effect.fn("FwaiChatBotsTest.setup")(function* (options: {
  readonly account: FwaiAccountState;
  readonly stored?: Record<string, string>;
  readonly enabled?: boolean | undefined;
}) {
  // What the environment answers now (none: every read waits); each read reports itself first.
  const answer = yield* SubscriptionRef.make(
    Option.none<Effect.Effect<FwaiChatBotsState, OfflineError>>(),
  );
  const reads = yield* Queue.unbounded<void>();
  const rpcSession = {
    client: {
      [WS_METHODS.chatBotsState]: () =>
        Queue.offer(reads, undefined).pipe(
          Effect.andThen(
            SubscriptionRef.changes(answer).pipe(Stream.filter(Option.isSome), Stream.runHead),
          ),
          Effect.flatMap((next) => Option.getOrThrow(Option.flatten(next))),
        ),
      [WS_METHODS.chatBotsSubscribe]: () => Stream.never,
    },
  } as unknown as RpcSession.RpcSession;
  const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
    target: TARGET,
    state: yield* SubscriptionRef.make<SupervisorConnectionState>({
      ...AVAILABLE_CONNECTION_STATE,
      desired: true,
      network: "online" as const,
      phase: "connected" as const,
      attempt: 1,
      generation: 1,
    }),
    session: yield* SubscriptionRef.make(Option.some(rpcSession)),
    prepared: yield* SubscriptionRef.make<Option.Option<PreparedConnection>>(Option.none()),
    connect: Effect.void,
    disconnect: Effect.void,
    retryNow: Effect.void,
  } satisfies EnvironmentSupervisor.EnvironmentSupervisor["Service"]);
  const run: EnvironmentRegistry.EnvironmentRegistry["Service"]["run"] = (_environmentId, effect) =>
    Effect.provideService(effect, EnvironmentSupervisor.EnvironmentSupervisor, supervisor);
  const followStream: EnvironmentRegistry.EnvironmentRegistry["Service"]["followStream"] = (
    _environmentId,
    stream,
  ) => Stream.provideService(stream, EnvironmentSupervisor.EnvironmentSupervisor, supervisor);
  const registryService = EnvironmentRegistry.EnvironmentRegistry.of({
    run,
    followStream,
  } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]);
  const runtime = Atom.runtime(
    Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, registryService),
  );

  let account = options.account;
  const listeners = new Set<() => void>();
  const session = {
    getState: () => account,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  } as unknown as FwaiAccountSession;
  const setAccount = (next: FwaiAccountState) => {
    account = next;
    for (const listener of listeners) listener();
  };

  const stored = new Map(Object.entries(options.stored ?? {}));
  const storage = {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => void stored.set(key, value),
  };
  const preferences = Atom.make<{ accountId: string | undefined; enabled: boolean }>({
    accountId: undefined,
    enabled: false,
  });
  const shared = Atom.make(false);
  const atoms = createFwaiChatBotsStateAtoms(runtime, Atom.make(0), {
    preferencesAtom: preferences,
    session: () => session,
    storage,
    isSharedEnvironmentAtom: () => shared,
  });

  const registry = AtomRegistry.make();
  const keysAtom = atoms.groupBotKeysAtom(environmentsKey);
  const stateAtom = atoms.stateAtom(env);
  const seen: GroupBotThreadKeys[] = [];
  const unmountKeys = registry.subscribe(keysAtom, (keys) => seen.push(keys), {
    immediate: true,
  });
  const unmountState = registry.mount(stateAtom);
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      unmountKeys();
      unmountState();
      registry.dispose();
    }),
  );
  const waitFor = <A>(atom: Atom.Atom<A>, predicate: (value: A) => boolean) =>
    AtomRegistry.toStream(registry, atom).pipe(
      Stream.filter(predicate),
      Stream.runHead,
      Effect.map(Option.getOrThrow),
    );
  const respond = (next: Effect.Effect<FwaiChatBotsState, OfflineError> | null) =>
    SubscriptionRef.set(answer, Option.fromNullishOr(next));
  return {
    registry,
    keysAtom,
    stateAtom,
    seen,
    stored,
    respond,
    reads,
    preferences,
    shared,
    setAccount,
    versionAtom: atoms.versionAtom(env),
    waitFor,
  };
});

describe("createFwaiChatBotsStateAtoms", () => {
  it.effect("files remembered threads before the environment or the relay answers", () =>
    Effect.gen(function* () {
      const test = yield* setup({
        account: signedIn("acct-a"),
        stored: {
          [GROUP_BOT_MEMORY_KEY]: remembered("acct-a", ["t1"], ["t2"]),
          "fwai.chat.enabled.acct-a": "1",
        },
      });
      expect(listed(test.seen[0]!)).toEqual({ live: [keyOf("t1")], retired: [keyOf("t2")] });
      expect(test.registry.get(test.stateAtom)).toBeNull();
      yield* Queue.take(test.reads);
    }),
  );

  it.effect("files them while the stored account session still loads", () =>
    Effect.gen(function* () {
      const test = yield* setup({
        account: { status: "loading" },
        stored: {
          [GROUP_BOT_MEMORY_KEY]: remembered("acct-a", ["t1"]),
          "fwai.chat.enabled.acct-a": "1",
        },
      });
      expect(listed(test.seen[0]!)).toEqual({ live: [keyOf("t1")], retired: [] });
      // The account turns out to be the same one: nothing moves.
      test.setAccount(signedIn("acct-a"));
      test.registry.set(test.preferences, { accountId: "acct-a", enabled: true });
      expect(test.registry.get(test.keysAtom)).toBe(test.seen[0]);
    }),
  );

  it.effect("keeps the keys while a refresh waits or fails, and moves a removed bot once", () =>
    Effect.gen(function* () {
      const test = yield* setup({
        account: signedIn("acct-a"),
        stored: { "fwai.chat.enabled.acct-a": "1" },
      });
      yield* Queue.take(test.reads);
      yield* test.respond(Effect.succeed(state([bot("t1")])));
      const filed = yield* test.waitFor(test.keysAtom, (keys) => keys.live.size > 0);
      expect(test.stored.get(GROUP_BOT_MEMORY_KEY)).toBe(remembered("acct-a", ["t1"]));

      // A push refreshes it; the read waits, then fails.
      yield* test.respond(null);
      test.registry.update(test.versionAtom, (value) => value + 1);
      yield* Queue.take(test.reads);
      expect(test.registry.get(test.keysAtom)).toBe(filed);
      expect(test.registry.get(test.stateAtom)).not.toBeNull();
      yield* test.respond(Effect.fail(new OfflineError({ message: "offline" })));
      expect(test.registry.get(test.keysAtom)).toBe(filed);

      // The bot was removed meanwhile: the next answer moves it to Settled.
      yield* test.respond(Effect.succeed(state([bot("t1", "removed")])));
      test.registry.update(test.versionAtom, (value) => value + 1);
      yield* test.waitFor(test.keysAtom, (keys) => keys.retired.size > 0);

      const moves = test.seen.filter((keys, index) => keys !== test.seen[index - 1]);
      expect(moves.map(listed)).toEqual([
        { live: [], retired: [] },
        { live: [keyOf("t1")], retired: [] },
        { live: [], retired: [keyOf("t1")] },
      ]);
    }),
  );

  it.effect("signing out forgets the remembered ids and the kept state", () =>
    Effect.gen(function* () {
      const test = yield* setup({
        account: signedIn("acct-a"),
        stored: {
          [GROUP_BOT_MEMORY_KEY]: remembered("acct-a", ["t1"]),
          "fwai.chat.enabled.acct-a": "1",
        },
      });
      yield* Queue.take(test.reads);
      yield* test.respond(Effect.succeed(state([bot("t1")])));
      yield* test.waitFor(test.stateAtom, (value) => value !== null);

      test.setAccount({ status: "signedOut", error: null });
      expect(test.stored.get(GROUP_BOT_MEMORY_KEY)).toBe("");
      expect(test.registry.get(test.keysAtom)).toBe(EMPTY_GROUP_BOT_THREAD_KEYS);
      expect(test.registry.get(test.stateAtom)).toBeNull();
    }),
  );

  it.effect("another account never sees the last one's ids or answer", () =>
    Effect.gen(function* () {
      const test = yield* setup({
        account: signedIn("acct-a"),
        stored: {
          [GROUP_BOT_MEMORY_KEY]: remembered("acct-a", ["t1"]),
          "fwai.chat.enabled.acct-a": "1",
          "fwai.chat.enabled.acct-b": "1",
        },
      });
      yield* Queue.take(test.reads);
      yield* test.respond(Effect.succeed(state([bot("t1")])));
      yield* test.waitFor(test.stateAtom, (value) => value !== null);

      yield* test.respond(null);
      test.setAccount(signedIn("acct-b"));
      expect(test.stored.get(GROUP_BOT_MEMORY_KEY)).toBe("");
      expect(test.registry.get(test.keysAtom)).toBe(EMPTY_GROUP_BOT_THREAD_KEYS);
      expect(test.registry.get(test.stateAtom)).toBeNull();

      // The environment answers again for the new account.
      yield* Queue.take(test.reads);
      yield* test.respond(Effect.succeed(state([bot("t3")])));
      const keys = yield* test.waitFor(test.keysAtom, (next) => next.live.size > 0);
      expect(listed(keys)).toEqual({ live: [keyOf("t3")], retired: [] });
      expect(test.stored.get(GROUP_BOT_MEMORY_KEY)).toBe(remembered("acct-b", ["t3"]));
    }),
  );

  it.effect("turning messages off forgets the ids and the kept state", () =>
    Effect.gen(function* () {
      const test = yield* setup({
        account: signedIn("acct-a"),
        stored: {
          [GROUP_BOT_MEMORY_KEY]: remembered("acct-a", ["t1"]),
          "fwai.chat.enabled.acct-a": "1",
        },
      });
      yield* Queue.take(test.reads);
      yield* test.respond(Effect.succeed(state([bot("t1")])));
      yield* test.waitFor(test.stateAtom, (value) => value !== null);

      test.registry.set(test.preferences, { accountId: "acct-a", enabled: false });
      expect(test.stored.get(GROUP_BOT_MEMORY_KEY)).toBe("");
      expect(test.registry.get(test.keysAtom)).toBe(EMPTY_GROUP_BOT_THREAD_KEYS);
      expect(test.registry.get(test.stateAtom)).toBeNull();
    }),
  );

  it.effect("someone else's environment never contributes and is never read", () =>
    Effect.gen(function* () {
      const test = yield* setup({
        account: signedIn("acct-a"),
        stored: {
          [GROUP_BOT_MEMORY_KEY]: remembered("acct-a", ["t1"]),
          "fwai.chat.enabled.acct-a": "1",
        },
      });
      yield* Queue.take(test.reads);
      test.registry.set(test.shared, true);
      expect(test.registry.get(test.keysAtom)).toBe(EMPTY_GROUP_BOT_THREAD_KEYS);
      expect(test.registry.get(test.stateAtom)).toBeNull();
      yield* test.respond(Effect.succeed(state([bot("t1")])));
      expect(yield* Queue.size(test.reads)).toBe(0);
    }),
  );
});
