import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import * as RelayMessageChannel from "../fwai/relayMessages/RelayMessageChannel.ts";
import {
  makeRelayMessageCore,
  type RelayBinding,
  type RelayMessageCore,
} from "../fwai/relayMessages/RelayMessageCore.ts";
import * as RelayMessageTypes from "../fwai/relayMessages/RelayMessageTypes.ts";
import {
  ChatBotChannelSignals,
  chatBotBindingReplaced,
  chatBotDesktopHandlings,
} from "./ChatBotChannel.ts";
import * as ChatBotTopicStore from "./ChatBotTopicStore.ts";

// The message channel for group AIs as tests drive it: the real core and callbacks on the test's
// database, and a relay each test scripts round by round. Its state outlives a layer, so a test
// can stop the server and start it again on the same database and account.

export interface SentMessage {
  readonly id: string;
  readonly type: string;
  readonly key: string;
  readonly body: Record<string, unknown>;
}

export interface ChannelWorld {
  /** `send:<type>:<key>[:<state>]` for every message written, in order. */
  readonly log: Queue.Queue<string>;
  readonly binding: Ref.Ref<RelayBinding | null>;
  readonly reconnects: PubSub.PubSub<void>;
  /** Every message the relay received, by id. */
  readonly seen: Map<string, SentMessage>;
  core: RelayMessageCore | undefined;
  ids: number;
  /**
   * The next wake of the channel's work waits here, past the interrupts of its caller: one
   * landing then finds the delivery written.
   */
  wakeGate:
    | { readonly reached: Deferred.Deferred<void>; readonly go: Deferred.Deferred<void> }
    | undefined;
}

const ALICE_BINDING: RelayBinding = {
  relayUrl: "https://relay.example.test",
  accountId: "account-owner",
  credential: "credential-1",
};

export const makeChannelWorld = Effect.gen(function* () {
  const world: ChannelWorld = {
    log: yield* Queue.unbounded<string>(),
    binding: yield* Ref.make<RelayBinding | null>(ALICE_BINDING),
    reconnects: yield* PubSub.unbounded<void>(),
    seen: new Map(),
    core: undefined,
    ids: 0,
    wakeGate: undefined,
  };
  return world;
});

const deliveryId = (world: ChannelWorld) =>
  `00000000-0000-4000-8000-${String(++world.ids).padStart(12, "0")}`;

/** The channel, its binding and the callbacks' signals, over the test's database and topics. */
export const channelLayer = (world: ChannelWorld) =>
  Layer.effectContext(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const topics = yield* ChatBotTopicStore.ChatBotTopicStore;
      const built = Context.get(
        yield* Layer.build(ChatBotChannelSignals.layer),
        ChatBotChannelSignals,
      );
      const signals = ChatBotChannelSignals.of({
        ...built,
        wake: Effect.suspend(() => {
          const gate = world.wakeGate;
          if (gate === undefined) return built.wake;
          world.wakeGate = undefined;
          return Deferred.succeed(gate.reached, undefined).pipe(
            Effect.andThen(Deferred.await(gate.go)),
            Effect.andThen(built.wake),
            Effect.uninterruptible,
          );
        }),
      });
      const bindingEvents = yield* PubSub.unbounded<RelayBinding>();
      const core = yield* makeRelayMessageCore({
        sql,
        types: RelayMessageTypes.make(chatBotDesktopHandlings({ sql, signals, topics })),
        readBinding: Ref.get(world.binding),
        onBinding: (next) => PubSub.publish(bindingEvents, next).pipe(Effect.asVoid),
        onBindingReplaced: chatBotBindingReplaced({ sql, signals }),
      });
      yield* core.start();
      world.core = core;
      const channel = RelayMessageChannel.RelayMessageChannel.of({
        send: (input) =>
          core.send(input).pipe(
            Effect.tap(() => {
              const state = (input.body as { readonly state?: unknown }).state;
              return Queue.offer(
                world.log,
                `send:${input.type}:${input.key}${typeof state === "string" ? `:${state}` : ""}`,
              );
            }),
          ),
        wake: Effect.void,
        bindings: Stream.fromPubSub(bindingEvents),
        reconnected: Stream.fromPubSub(world.reconnects),
      });
      return Context.make(RelayMessageChannel.RelayMessageChannel, channel).pipe(
        Context.add(RelayMessageChannel.RelayMessageBinding, {
          read: Ref.get(world.binding),
          peek: Ref.get(world.binding),
        }),
        Context.add(ChatBotChannelSignals, signals),
      );
    }),
  ).pipe(Layer.provide(SecureRandom.layerWebCrypto));

export type RelayAnswer = "accept" | "hold" | (string & {});

/**
 * One sync round: the relay answers each message it gets (`accept` by default, `hold` gives no
 * answer yet, any other string refuses with that code) and hands over `receive`.
 */
export const relayRound = Effect.fn("ChatBotChannelTestkit.relayRound")(function* (
  world: ChannelWorld,
  script: {
    readonly answer?: (message: SentMessage) => RelayAnswer;
    readonly receive?: ReadonlyArray<{
      readonly type: string;
      readonly key: string;
      readonly body: unknown;
    }>;
    /** An older relay without the channel. */
    readonly notFound?: boolean;
  } = {},
) {
  const core = world.core!;
  const round = yield* core.begin();
  if (round === null) return [];
  const sent = round.request.send as ReadonlyArray<SentMessage>;
  const results: Array<{ readonly id: string; readonly refused?: string }> = [];
  for (const message of sent) {
    world.seen.set(message.id, message);
    const answer = script.answer?.(message) ?? "accept";
    if (answer === "accept") results.push({ id: message.id });
    else if (answer !== "hold") results.push({ id: message.id, refused: answer });
  }
  yield* core.finish(
    round,
    script.notFound === true
      ? { _tag: "NotFound" }
      : {
          _tag: "Ok",
          response: {
            results,
            receive: (script.receive ?? []).map((delivery) => ({
              id: deliveryId(world),
              ...delivery,
            })),
            more: false,
          },
        },
  );
  yield* core.drainInbox();
  return sent;
});

/** Reads the log up to the first entry matching, returning what came before it too. */
export const untilLogged = (world: ChannelWorld, entry: string) =>
  Effect.gen(function* () {
    const seen: Array<string> = [];
    while (true) {
      const next = yield* Queue.take(world.log);
      seen.push(next);
      if (next === entry) return seen;
    }
  });

/** The tunnel came back: the channel tries the relay again, then says so. */
export const reconnect = (world: ChannelWorld) =>
  Effect.gen(function* () {
    yield* world.core!.resume;
    yield* PubSub.publish(world.reconnects, undefined);
  });
