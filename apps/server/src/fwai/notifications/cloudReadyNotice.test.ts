// fwai: "Your cloud environment is ready": added once per environment, the first time it is reachable.
import { assert, describe, it } from "@effect/vitest";
import {
  type EnvironmentConnectReachability,
  FWAI_NOTIFICATION_SUBJECT_TYPES,
  FWAI_NOTIFICATION_CLOUD_DEVICE_ID,
  AuthSessionId,
} from "@t3tools/contracts";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import { CLOUD_READY_NOTICE_ID, watchCloudReady } from "./cloudReadyNotice.ts";
import * as FwaiNotificationCenter from "./FwaiNotificationCenter.ts";

const layer = Layer.merge(SqlitePersistence.layerMemory, SecureRandom.layerWebCrypto);
const owner = { sessionId: AuthSessionId.make("session-phone") };
const NOW = DateTime.toEpochMillis(DateTime.makeUnsafe("2026-12-16T09:00:00.000Z"));

const reachable: EnvironmentConnectReachability = {
  status: "reachable",
  checkedAt: "2026-12-16T09:00:00.000Z",
  readyConnections: 4,
  protocol: "quic",
};
const notYet: EnvironmentConnectReachability = {
  status: "unreachable",
  checkedAt: "2026-12-16T09:00:00.000Z",
  cause: "connector_not_ready",
  reason: "The tunnel is starting.",
  hint: null,
  fix: "Wait.",
};

/** A check that answers `answers` in turn and then keeps answering the last. */
const checks = (answers: ReadonlyArray<EnvironmentConnectReachability>) => {
  let calls = 0;
  return {
    check: Effect.sync(() => answers[Math.min(calls++, answers.length - 1)]!),
    calls: () => calls,
  };
};

const MARKER = "/state/fwai-cloud-ready-notice-sent";

/** The environment's state dir, kept across boots like the container's volume. */
const stateDir = () => {
  const files = new Map<string, string>();
  return {
    files,
    layer: FileSystem.layerNoop({
      exists: (path) => Effect.succeed(files.has(path)),
      writeFileString: (path, data) => Effect.sync(() => void files.set(path, data)),
    }),
  };
};

describe("cloud environment ready notice", () => {
  it.effect(
    "first reachable boot: waits for the tunnel, adds one unread item, writes the marker",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW);
        const state = stateDir();
        const center = yield* FwaiNotificationCenter.make({ cloud: true });
        const probe = checks([notYet, notYet, reachable]);
        const watching = yield* watchCloudReady({ markerPath: MARKER, check: probe.check }).pipe(
          Effect.provideService(FwaiNotificationCenter.FwaiNotificationCenter, center),
          Effect.provide(state.layer),
          Effect.forkChild,
        );
        yield* TestClock.adjust("10 seconds");
        assert.deepStrictEqual((yield* center.snapshot(owner)).items, []);
        assert.isFalse(state.files.has(MARKER));
        yield* TestClock.adjust("10 seconds");
        yield* Fiber.join(watching);
        assert.strictEqual(probe.calls(), 3);
        const { items } = yield* center.snapshot(owner);
        assert.deepStrictEqual(items, [
          {
            id: CLOUD_READY_NOTICE_ID,
            kind: "info",
            at: "2026-12-16T09:00:20.000Z",
            subject: { type: "cloud-environment-ready" },
            deviceId: FWAI_NOTIFICATION_CLOUD_DEVICE_ID,
            read: false,
          },
        ]);
        assert.isTrue(state.files.has(MARKER));
      }).pipe(Effect.provide(layer)),
  );

  it.effect("a restart with the same data adds nothing, even after the item is cleared", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      const state = stateDir();
      const boot = Effect.gen(function* () {
        const center = yield* FwaiNotificationCenter.make({ cloud: true });
        const probe = checks([reachable]);
        yield* watchCloudReady({ markerPath: MARKER, check: probe.check }).pipe(
          Effect.provideService(FwaiNotificationCenter.FwaiNotificationCenter, center),
          Effect.provide(state.layer),
        );
        return { center, calls: probe.calls() };
      });
      const first = yield* boot;
      assert.strictEqual(first.calls, 1);
      const sent = { deviceId: FWAI_NOTIFICATION_CLOUD_DEVICE_ID, id: CLOUD_READY_NOTICE_ID };
      yield* first.center.clear(owner, { items: [sent] });
      yield* TestClock.adjust("11 hours");
      const second = yield* boot;
      assert.strictEqual(second.calls, 0);
      assert.deepStrictEqual((yield* second.center.snapshot(owner)).items, []);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("a boot that never becomes reachable adds nothing; the next reachable boot does", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      const state = stateDir();
      const center = yield* FwaiNotificationCenter.make({ cloud: true });
      const watch = (check: Effect.Effect<EnvironmentConnectReachability>) =>
        watchCloudReady({ markerPath: MARKER, check }).pipe(
          Effect.provideService(FwaiNotificationCenter.FwaiNotificationCenter, center),
          Effect.provide(state.layer),
        );
      const watching = yield* watch(Effect.succeed(notYet)).pipe(Effect.forkChild);
      yield* TestClock.adjust("16 minutes");
      yield* Fiber.join(watching);
      assert.deepStrictEqual((yield* center.snapshot(owner)).items, []);
      assert.isFalse(state.files.has(MARKER));
      yield* watch(Effect.succeed(reachable));
      assert.deepStrictEqual(
        (yield* center.snapshot(owner)).items.map((item) => item.id),
        [CLOUD_READY_NOTICE_ID],
      );
      assert.isTrue(state.files.has(MARKER));
    }).pipe(Effect.provide(layer)),
  );

  it.effect("subscribers that do not list the subject (1.0.21-experimental) never get it", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      const center = yield* FwaiNotificationCenter.make({ cloud: true });
      yield* center.addOwnInfo({
        id: CLOUD_READY_NOTICE_ID,
        kind: "info",
        at: "2026-12-16T09:00:00.000Z",
        subject: { type: "cloud-environment-ready" },
      });
      const first = (input?: { readonly subjects?: ReadonlyArray<string> }) =>
        Stream.runHead(center.subscribe(owner, input)).pipe(
          Effect.map((head) => Option.getOrThrow(head).items.map((item) => item.id)),
        );
      assert.deepStrictEqual(yield* first(), []);
      assert.deepStrictEqual(yield* first({}), []);
      assert.deepStrictEqual(yield* first({ subjects: FWAI_NOTIFICATION_SUBJECT_TYPES }), [
        CLOUD_READY_NOTICE_ID,
      ]);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("a server that is not a cloud environment keeps nothing and writes no marker", () =>
    Effect.gen(function* () {
      const state = stateDir();
      const center = yield* FwaiNotificationCenter.make({ cloud: false });
      yield* watchCloudReady({ markerPath: MARKER, check: Effect.succeed(reachable) }).pipe(
        Effect.provideService(FwaiNotificationCenter.FwaiNotificationCenter, center),
        Effect.provide(state.layer),
      );
      assert.isFalse(state.files.has(MARKER));
      yield* center.addOwnInfo({
        id: CLOUD_READY_NOTICE_ID,
        kind: "info",
        at: "2026-12-16T09:00:00.000Z",
        subject: { type: "cloud-environment-ready" },
      });
      assert.deepStrictEqual((yield* center.snapshot(owner)).items, []);
    }).pipe(Effect.provide(layer)),
  );
});
