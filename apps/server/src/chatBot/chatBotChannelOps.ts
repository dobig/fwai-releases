import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

import * as RelayMessageChannel from "../fwai/relayMessages/RelayMessageChannel.ts";
import { bindingKey } from "../fwai/relayMessages/RelayMessageCore.ts";
import { fwaiServerFeatureOpen } from "../fwai/fwaiFeatureGate.ts";
import {
  ChatBotChannelSignals,
  chatBotDeliveryChange,
  clearChatBotFallback,
} from "./ChatBotChannel.ts";
import {
  makeChatBotChannelRows,
  type ChatBotSend,
  type ChatBotSendKind,
} from "./chatBotChannelRows.ts";

// fwai: what the chat bot service and the group tasks do with the message channel: send inside
// their own transaction, and wait for what the channel's callbacks record.

/**
 * The channel for group AIs, or null where its stage is closed or the server runs without it
 * (tests of the old path): then everything takes the old HTTP path, as before.
 */
export const makeChatBotChannelOps = Effect.fn("ChatBotChannelOps.make")(function* () {
  if (!(yield* fwaiServerFeatureOpen("chatBotMessages"))) return null;
  const channel = yield* Effect.serviceOption(RelayMessageChannel.RelayMessageChannel);
  const signals = yield* Effect.serviceOption(ChatBotChannelSignals);
  const sqlOption = yield* Effect.serviceOption(SqlClient.SqlClient);
  const binding = yield* Effect.serviceOption(RelayMessageChannel.RelayMessageBinding);
  if (
    Option.isNone(channel) ||
    Option.isNone(signals) ||
    Option.isNone(sqlOption) ||
    Option.isNone(binding)
  ) {
    return null;
  }
  const sql = sqlOption.value;
  const rows = makeChatBotChannelRows(sql);
  const send = channel.value.send;

  /** On the channel unless the relay said it has none for group AIs since the last probe. */
  const on = Ref.get(signals.value.fallback).pipe(Effect.map((fallback) => !fallback));

  /** Waits until `check` finds what it waits for, checking again on each change of `key`. */
  const waitFor = <A, E, R>(key: string, check: Effect.Effect<Option.Option<A>, E, R>) =>
    Effect.scoped(
      Effect.gen(function* () {
        const changes = yield* PubSub.subscribe(signals.value.changed);
        for (;;) {
          const found = yield* check;
          if (Option.isSome(found)) return found.value;
          while ((yield* PubSub.take(changes)) !== key) {
            /* another row changed */
          }
        }
      }),
    );

  /**
   * Sends one of a delivery's messages it waits on, remembered with it; `writes` commit with it.
   * Returns the message's id.
   */
  const sendForDelivery = Effect.fn("ChatBotChannelOps.sendForDelivery")(function* (input: {
    readonly deliveryId: string;
    readonly kind: ChatBotSendKind;
    readonly type: string;
    readonly body: unknown;
    readonly retried?: boolean;
    readonly writes?: Effect.Effect<void, SqlError.SqlError>;
  }) {
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        if (input.writes !== undefined) yield* input.writes;
        yield* rows.sends.put({
          deliveryId: input.deliveryId,
          kind: input.kind,
          messageId: null,
          body: input.body,
          retried: input.retried ?? false,
          at: yield* Clock.currentTimeMillis,
        });
        const id = yield* send({ type: input.type, key: input.deliveryId, body: input.body });
        yield* rows.sends.sent(input.deliveryId, input.kind, id);
        return id;
      }),
    );
  });

  /**
   * The answer to the delivery's last send of `kind`; `undefined` once the delivery left
   * `while` meanwhile (it was stopped or ended), whatever the relay says later.
   */
  const awaitSend = (
    deliveryId: string,
    kind: ChatBotSendKind,
    still: Effect.Effect<boolean>,
  ): Effect.Effect<ChatBotSend | undefined, SqlError.SqlError> =>
    waitFor(
      chatBotDeliveryChange(deliveryId),
      Effect.gen(function* () {
        const sent = yield* rows.sends.get(deliveryId, kind);
        if (sent !== undefined && sent.state !== "pending") return Option.some(sent);
        if (!(yield* still)) return Option.some(undefined);
        return Option.none();
      }),
    );

  /** The delivery changed here (stopped, cancelled): whatever waits on its sends looks again. */
  const deliveryChanged = (deliveryId: string) =>
    PubSub.publish(signals.value.changed, chatBotDeliveryChange(deliveryId)).pipe(Effect.asVoid);

  /** A message that waits on nothing, in its own transaction. */
  const sendPlain = Effect.fn("ChatBotChannelOps.sendPlain")(function* (input: {
    readonly type: string;
    readonly key: string;
    readonly body: unknown;
    readonly ttlSeconds?: number;
    readonly writes?: Effect.Effect<void, SqlError.SqlError>;
  }) {
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        if (input.writes !== undefined) yield* input.writes;
        return yield* send({
          type: input.type,
          key: input.key,
          body: input.body,
          ...(input.ttlSeconds === undefined ? {} : { ttlSeconds: input.ttlSeconds }),
        });
      }),
    );
  });

  return {
    sql,
    rows,
    signals: signals.value,
    send,
    on,
    waitFor,
    sendForDelivery,
    awaitSend,
    deliveryChanged,
    sendPlain,
    channel: channel.value,
    /** The key a message written now is stamped with; null while unlinked. */
    bindingKey: binding.value.peek.pipe(
      Effect.map((current) => (current === null ? null : bindingKey(current))),
    ),
    /** Probes the relay again: at start, on each reconnect and each new binding. */
    clearFallback: clearChatBotFallback({ sql, signals: signals.value }),
  };
});

export type ChatBotChannelOps = NonNullable<
  Effect.Success<ReturnType<typeof makeChatBotChannelOps>>
>;
