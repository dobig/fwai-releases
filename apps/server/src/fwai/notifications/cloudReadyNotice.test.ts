// fwai: "Your cloud environment is ready": added once the tunnel first answers, once per boot.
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
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import { cloudReadyNoticeId, watchCloudReady } from "./cloudReadyNotice.ts";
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

describe("cloud environment ready notice", () => {
  it.effect("waits for the tunnel, then adds one unread info item", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      const center = yield* FwaiNotificationCenter.make({ cloud: true });
      const probe = checks([notYet, notYet, reachable]);
      const watching = yield* watchCloudReady({ bootId: "boot-1", check: probe.check }).pipe(
        Effect.provideService(FwaiNotificationCenter.FwaiNotificationCenter, center),
        Effect.forkChild,
      );
      yield* TestClock.adjust("10 seconds");
      assert.deepStrictEqual((yield* center.snapshot(owner)).items, []);
      yield* TestClock.adjust("10 seconds");
      yield* Fiber.join(watching);
      assert.strictEqual(probe.calls(), 3);
      const { items } = yield* center.snapshot(owner);
      assert.deepStrictEqual(items, [
        {
          id: cloudReadyNoticeId("boot-1"),
          kind: "info",
          at: "2026-12-16T09:00:20.000Z",
          subject: { type: "cloud-environment-ready" },
          deviceId: FWAI_NOTIFICATION_CLOUD_DEVICE_ID,
          read: false,
        },
      ]);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("adds it once per boot, however often it is seen; a new boot adds another", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      const center = yield* FwaiNotificationCenter.make({ cloud: true });
      const watch = (bootId: string) =>
        watchCloudReady({ bootId, check: Effect.succeed(reachable) }).pipe(
          Effect.provideService(FwaiNotificationCenter.FwaiNotificationCenter, center),
        );
      yield* watch("boot-1");
      yield* center.markRead(owner, {
        items: [{ deviceId: FWAI_NOTIFICATION_CLOUD_DEVICE_ID, id: cloudReadyNoticeId("boot-1") }],
      });
      yield* watch("boot-1");
      let { items } = yield* center.snapshot(owner);
      assert.deepStrictEqual(
        items.map((item) => [item.id, item.read]),
        [[cloudReadyNoticeId("boot-1"), true]],
      );
      yield* TestClock.adjust("1 minute");
      yield* watch("boot-2");
      ({ items } = yield* center.snapshot(owner));
      assert.deepStrictEqual(
        items.map((item) => item.id),
        [cloudReadyNoticeId("boot-2"), cloudReadyNoticeId("boot-1")],
      );
    }).pipe(Effect.provide(layer)),
  );

  it.effect("gives up quietly when the tunnel never answers in this boot", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      const center = yield* FwaiNotificationCenter.make({ cloud: true });
      const watching = yield* watchCloudReady({
        bootId: "boot-1",
        check: Effect.succeed(notYet),
      }).pipe(
        Effect.provideService(FwaiNotificationCenter.FwaiNotificationCenter, center),
        Effect.forkChild,
      );
      yield* TestClock.adjust("16 minutes");
      yield* Fiber.join(watching);
      assert.deepStrictEqual((yield* center.snapshot(owner)).items, []);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("subscribers that do not list the subject (1.0.21-experimental) never get it", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      const center = yield* FwaiNotificationCenter.make({ cloud: true });
      yield* center.addOwnInfo({
        id: cloudReadyNoticeId("boot-1"),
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
        cloudReadyNoticeId("boot-1"),
      ]);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("a server that is not a cloud environment keeps nothing", () =>
    Effect.gen(function* () {
      const center = yield* FwaiNotificationCenter.make({ cloud: false });
      yield* center.addOwnInfo({
        id: cloudReadyNoticeId("boot-1"),
        kind: "info",
        at: "2026-12-16T09:00:00.000Z",
        subject: { type: "cloud-environment-ready" },
      });
      assert.deepStrictEqual((yield* center.snapshot(owner)).items, []);
    }).pipe(Effect.provide(layer)),
  );
});
