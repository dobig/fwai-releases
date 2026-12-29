import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

// fwai: the relay said the vault changed. The channel's `vault.changed` handler fires it and vault
// sync, built above the channel, listens. A server runs one channel and one vault sync, so the
// default is the process's own signal and neither side has to be wired to the other; a test that
// runs several provides `make()` for each.

export interface VaultChangedSignalService {
  /** Only signals, so the handler may call it inside the channel's transaction. */
  readonly changed: Effect.Effect<void>;
  /** Every `changed` from the moment this returns; a burst while one waits collapses into it. */
  readonly subscribe: Effect.Effect<Stream.Stream<void>, never, Scope.Scope>;
}

export const make = (): VaultChangedSignalService => {
  const listeners = new Set<() => void>();
  return {
    changed: Effect.sync(() => {
      for (const listener of listeners) listener();
    }),
    subscribe: Effect.gen(function* () {
      const queue = yield* Queue.sliding<void>(1);
      const listener = () => {
        Queue.offerUnsafe(queue, undefined);
      };
      yield* Effect.acquireRelease(
        Effect.sync(() => void listeners.add(listener)),
        () => Effect.sync(() => void listeners.delete(listener)),
      );
      return Stream.fromQueue(queue);
    }),
  };
};

export class VaultChangedSignal extends Context.Reference<VaultChangedSignalService>(
  "t3/fwai/relayMessages/hints/VaultChangedSignal",
  { defaultValue: make },
) {}
