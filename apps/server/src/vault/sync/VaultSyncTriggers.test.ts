import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as CloudManagedEndpointRuntime from "../../cloud/ManagedEndpointRuntime.ts";
import { hintDesktopMessages } from "../../fwai/relayMessages/hints/types.ts";
import * as VaultChangedSignal from "../../fwai/relayMessages/hints/VaultChangedSignal.ts";
import * as VaultEntrySync from "./VaultEntrySync.ts";
import * as VaultSyncKeys from "./VaultSyncKeys.ts";
import * as VaultSyncTriggers from "./VaultSyncTriggers.ts";

it.effect("catches up at startup and on reconnect after the jitter, and at once on a hint", () =>
  Effect.gen(function* () {
    const calls: Array<string> = [];
    const synced = yield* Queue.unbounded<void>();
    const tunnel = yield* PubSub.unbounded<void>();
    const layer = VaultSyncTriggers.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.mock(VaultSyncKeys.VaultSyncKeys)({
            refresh: () => Effect.sync(() => void calls.push("refresh")),
          }),
          Layer.mock(VaultEntrySync.VaultEntrySync)({
            syncNow: () =>
              Effect.sync(() => void calls.push("sync")).pipe(
                Effect.andThen(Queue.offer(synced, undefined)),
                Effect.asVoid,
              ),
          }),
          Layer.mock(CloudManagedEndpointRuntime.CloudManagedEndpointRuntime)({
            tunnelConnectedBroadcast: Stream.fromPubSub(tunnel),
          }),
        ),
      ),
    );
    yield* Effect.gen(function* () {
      const triggers = yield* VaultSyncTriggers.VaultSyncTriggers;
      yield* TestClock.adjust("3 seconds");
      assert.deepEqual(calls, []);
      yield* TestClock.adjust(VaultSyncTriggers.RECONNECT_JITTER);
      yield* Queue.take(synced);
      assert.deepEqual(calls, ["refresh", "sync"]);

      yield* triggers.changed();
      yield* Queue.take(synced);
      assert.deepEqual(calls, ["refresh", "sync", "refresh", "sync"]);

      yield* PubSub.publish(tunnel, undefined);
      yield* TestClock.adjust("3 seconds");
      yield* TestClock.adjust(VaultSyncTriggers.RECONNECT_JITTER);
      yield* Queue.take(synced);
      assert.equal(calls.length, 6);
    }).pipe(Effect.provide(layer));
  }),
);

it.effect(
  "a hint on the message channel catches up at once, and a burst during a run adds one",
  () =>
    Effect.gen(function* () {
      const signal = VaultChangedSignal.make();
      const runs = yield* Queue.unbounded<void>();
      const release = yield* Queue.unbounded<void>();
      const layer = VaultSyncTriggers.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.mock(VaultSyncKeys.VaultSyncKeys)({ refresh: () => Effect.void }),
            Layer.mock(VaultEntrySync.VaultEntrySync)({
              syncNow: () => Queue.offer(runs, undefined).pipe(Effect.andThen(Queue.take(release))),
            }),
            Layer.mock(CloudManagedEndpointRuntime.CloudManagedEndpointRuntime)({
              tunnelConnectedBroadcast: Stream.never,
            }),
            Layer.succeed(VaultChangedSignal.VaultChangedSignal, signal),
          ),
        ),
      );
      yield* Effect.gen(function* () {
        // The clock never moves, so the sync at start (after 3 s and a jitter) is not one of these.
        yield* signal.changed;
        yield* Queue.take(runs);
        for (let index = 0; index < 5; index += 1) yield* signal.changed;
        yield* Queue.offer(release, undefined);
        yield* Queue.take(runs);
        yield* Queue.offer(release, undefined);
        yield* TestClock.adjust("2 seconds");
        assert.strictEqual(yield* Queue.size(runs), 0);
      }).pipe(Effect.provide(layer));
    }),
);

it.effect(
  "unwired, the channel's vault.changed handler and vault sync share the default signal",
  () =>
    Effect.gen(function* () {
      const synced = yield* Queue.unbounded<void>();
      const layer = VaultSyncTriggers.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.mock(VaultSyncKeys.VaultSyncKeys)({ refresh: () => Effect.void }),
            Layer.mock(VaultEntrySync.VaultEntrySync)({
              syncNow: () => Queue.offer(synced, undefined).pipe(Effect.asVoid),
            }),
            Layer.mock(CloudManagedEndpointRuntime.CloudManagedEndpointRuntime)({
              tunnelConnectedBroadcast: Stream.empty,
            }),
          ),
        ),
      );
      yield* Effect.gen(function* () {
        const [type] = (yield* hintDesktopMessages).types;
        yield* type!.handle!({
          id: "00000000-0000-4000-8000-000000000001",
          type: "vault.changed",
          key: "vault",
          body: { cursor: "7" },
        });
        // The clock never moves, so the sync at start (after 3 s and a jitter) is not this one.
        yield* Queue.take(synced);
      }).pipe(Effect.provide(layer));
    }),
);
