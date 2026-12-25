import { assert, describe, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";

import type { PrimaryBackendStartup } from "../../app/DesktopState.ts";
import { UI_CONFIRM_TIMEOUT, watchFirstLaunch } from "./hotUpdateFirstLaunch.ts";
import { hotUpdateOffReason } from "./hotUpdateGate.ts";

const start = Effect.fn("test.start")(function* (
  needsUi: Effect.Effect<boolean> = Effect.succeed(true),
) {
  const startup = yield* SubscriptionRef.make<PrimaryBackendStartup>({ _tag: "Starting" });
  const uiLoaded = yield* Deferred.make<void>();
  const windowFailure = yield* Deferred.make<string>();
  const fiber = yield* watchFirstLaunch({
    serverStartup: SubscriptionRef.changes(startup),
    uiLoaded,
    windowFailure,
    needsUi,
  }).pipe(Effect.forkScoped);
  return { startup, uiLoaded, windowFailure, fiber };
});

const failing: PrimaryBackendStartup = {
  _tag: "Failing",
  reason: "exited with code 1",
  kind: "generic",
  output: "",
};

describe("a hot update's first launch", () => {
  it.effect("is confirmed once the server is ready and the web client started", () =>
    Effect.gen(function* () {
      const run = yield* start();
      yield* Deferred.succeed(run.uiLoaded, undefined);
      yield* SubscriptionRef.set(run.startup, { _tag: "Ready" });
      assert.deepStrictEqual(yield* Fiber.join(run.fiber), { _tag: "Confirmed" });
      // A custom frontend does not come from the bundle, so the server alone confirms it.
      const custom = yield* start(Effect.succeed(false));
      yield* SubscriptionRef.set(custom.startup, { _tag: "Ready" });
      assert.deepStrictEqual(yield* Fiber.join(custom.fiber), { _tag: "Confirmed" });
    }).pipe(Effect.scoped),
  );

  it.effect(
    "fails when the server keeps failing, the window fails, or the client never starts",
    () =>
      Effect.gen(function* () {
        const server = yield* start();
        yield* SubscriptionRef.set(server.startup, failing);
        assert.strictEqual((yield* Fiber.join(server.fiber))._tag, "Failed");

        const window = yield* start();
        yield* Deferred.succeed(window.windowFailure, "the window crashed: crashed");
        assert.deepStrictEqual(yield* Fiber.join(window.fiber), {
          _tag: "Failed",
          reason: "the window crashed: crashed",
        });

        const client = yield* start();
        yield* SubscriptionRef.set(client.startup, { _tag: "Ready" });
        yield* TestClock.adjust(UI_CONFIRM_TIMEOUT);
        assert.deepStrictEqual(yield* Fiber.join(client.fiber), {
          _tag: "Failed",
          reason: "the web client did not start",
        });
      }).pipe(Effect.scoped),
  );

  it.effect("asks for the frontend only once it is known, as a saved one loads late", () =>
    Effect.gen(function* () {
      let custom = false;
      const run = yield* start(Effect.sync(() => !custom));
      yield* SubscriptionRef.set(run.startup, { _tag: "Ready" });
      // The saved frontend is resolved after the server started; its window never reports in.
      custom = true;
      yield* TestClock.adjust(UI_CONFIRM_TIMEOUT);
      assert.deepStrictEqual(yield* Fiber.join(run.fiber), { _tag: "Confirmed" });
    }).pipe(Effect.scoped),
  );

  it.effect("waits without a timeout until the server is ready", () =>
    Effect.gen(function* () {
      const run = yield* start();
      yield* TestClock.adjust(UI_CONFIRM_TIMEOUT);
      assert.isUndefined(run.fiber.pollUnsafe());
      yield* SubscriptionRef.set(run.startup, { _tag: "Ready" });
      yield* Deferred.succeed(run.uiLoaded, undefined);
      assert.deepStrictEqual(yield* Fiber.join(run.fiber), { _tag: "Confirmed" });
    }).pipe(Effect.scoped),
  );
});

describe("hot update policy", () => {
  it("is off where updates are off, with an update mirror, and in builds without the root", () => {
    const gate = {
      isPackaged: true,
      isDevelopment: false,
      rootPem: "root",
      policy: { mode: "auto" as const, feedUrl: undefined },
      disableAutoUpdate: false,
    };
    assert.isUndefined(hotUpdateOffReason(gate));
    assert.isDefined(hotUpdateOffReason({ ...gate, policy: { mode: "off", feedUrl: undefined } }));
    assert.isDefined(
      hotUpdateOffReason({ ...gate, policy: { mode: "auto", feedUrl: "https://mirror.test" } }),
    );
    assert.isDefined(hotUpdateOffReason({ ...gate, rootPem: undefined }));
    assert.isDefined(hotUpdateOffReason({ ...gate, isDevelopment: true }));
  });
});
