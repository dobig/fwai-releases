import type {
  RelayMessageSender,
  RelayMessageTypeDefinition,
} from "@t3tools/contracts/fwai/relayApi";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import type * as SqlError from "effect/sql/SqlError";

// fwai: the message types this environment handles on the channel to the relay, each with its
// callbacks. Every callback but `run` runs inside the SQLite transaction that records its outcome,
// so a business write commits together with "handled", "refused" or "failed". With no types the
// channel never calls the relay.

/** A callback's own failure: its transaction rolls back. */
export class DesktopMessageHandlerError extends Schema.TaggedError<DesktopMessageHandlerError>()(
  "DesktopMessageHandlerError",
  { cause: Schema.Defect() },
) {}

export type DesktopMessageCallbackError = DesktopMessageHandlerError | SqlError.SqlError;

/** A delivery from the relay, its body decoded by the type's schema. */
export interface DesktopDelivery<A> {
  readonly id: string;
  readonly type: string;
  readonly key: string;
  readonly from?: RelayMessageSender;
  readonly body: A;
}

/** A delivery that could not be handled; `body` is as received, possibly undecodable. */
export interface DesktopFailedDelivery {
  readonly id: string;
  readonly type: string;
  readonly key: string;
  readonly from?: RelayMessageSender;
  readonly body: unknown;
}

/** A message this environment sent. */
export interface DesktopSentMessage {
  readonly id: string;
  readonly type: string;
  readonly key: string;
  readonly body: unknown;
}

export interface DesktopMessageHandling<A = unknown> {
  readonly definition: RelayMessageTypeDefinition<A>;
  /**
   * The relay delivered this; at most once per delivery id. Failing retries with backoff, then
   * `onFailed`. Absent: deliveries of the type fail `unsupported` and the relay is not told it is
   * accepted.
   */
  readonly handle?: (
    delivery: DesktopDelivery<A>,
  ) => Effect.Effect<void, DesktopMessageCallbackError>;
  /**
   * Instead of `handle`: outside any transaction, marked handled in one of its own after it. At
   * least once (a crash before the mark runs it again), so idempotent; 30 seconds at most. A key
   * carries only `run` types or only `handle` types: each loop keeps a key's order on its own.
   */
  readonly run?: (
    delivery: DesktopDelivery<A>,
    context: { readonly receivedAt: number },
  ) => Effect.Effect<void, DesktopMessageCallbackError>;
  /** A `run` type with a slot of its own, so slow runs of other types never hold it up. */
  readonly reserved?: boolean;
  /**
   * Messages of this type (revocations, link tasks, answers and stops) go ahead of backoff and of
   * a request in flight that carries none of them, and their keys go first in a request.
   */
  readonly prompt?: boolean;
  /** The relay accepted a message this environment sent; runs as its outbox row is removed. */
  readonly onAccepted?: (
    message: DesktopSentMessage,
  ) => Effect.Effect<void, DesktopMessageCallbackError>;
  /** A message this environment sent got a final refusal (`denied`, `expired`, `unsupported`…). */
  readonly onRefused?: (
    message: DesktopSentMessage,
    code: string,
  ) => Effect.Effect<void, DesktopMessageCallbackError>;
  /**
   * The relay cannot carry this type now: it has no channel (404), or its answer lists the type
   * as one it does not deliver. Runs on each such answer, with or without messages waiting, so a
   * feature that is idle hears it too; once it has gone the old way, it should do nothing more.
   */
  readonly onUnavailable?: Effect.Effect<void, DesktopMessageCallbackError>;
  /** A delivery that will not be handled: expired, undecodable, unsupported or failed ten times. */
  readonly onFailed?: (
    delivery: DesktopFailedDelivery,
    reason: string,
  ) => Effect.Effect<void, DesktopMessageCallbackError>;
}

export const handling = <A>(input: DesktopMessageHandling<A>): DesktopMessageHandling<unknown> =>
  input as DesktopMessageHandling<unknown>;

export class DesktopMessageTypes extends Context.Service<
  DesktopMessageTypes,
  ReadonlyMap<string, DesktopMessageHandling<unknown>>
>()("t3/fwai/relayMessages/RelayMessageTypes/DesktopMessageTypes") {}

/**
 * Runs in the transaction that drops other bindings' outbox rows when a new complete binding
 * takes effect, so what a feature keeps under a message's binding goes with it.
 */
export const DesktopBindingReplaced = Context.Reference<
  ReadonlyArray<(key: string) => Effect.Effect<void, SqlError.SqlError>>
>("t3/fwai/relayMessages/RelayMessageTypes/DesktopBindingReplaced", { defaultValue: () => [] });

export const make = (
  types: ReadonlyArray<DesktopMessageHandling<unknown>>,
): ReadonlyMap<string, DesktopMessageHandling<unknown>> => {
  const byType = new Map<string, DesktopMessageHandling<unknown>>();
  for (const type of types) {
    if (byType.has(type.definition.type)) {
      throw new Error(`Message type ${type.definition.type} is registered twice`);
    }
    if (type.handle !== undefined && type.run !== undefined) {
      throw new Error(`Message type ${type.definition.type} has both handle and run`);
    }
    if (type.reserved === true && type.run === undefined) {
      throw new Error(`Message type ${type.definition.type} is reserved without run`);
    }
    byType.set(type.definition.type, type);
  }
  return byType;
};

export const layer = (types: ReadonlyArray<DesktopMessageHandling<unknown>>) =>
  Layer.succeed(DesktopMessageTypes, make(types));
