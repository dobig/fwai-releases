import { EnvironmentId, type ServerConfig } from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Random from "effect/Random";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";

import type { WsRpcProtocolClient } from "../rpc/protocol.ts";
import type * as RpcSession from "../rpc/session.ts";
import type { ConnectionCatalogEntry } from "./catalog.ts";
import * as Connectivity from "./connectivity.ts";
import * as ConnectionDriver from "./driver.ts";
import {
  ConnectionTransientError,
  RelayConnectionTarget,
  type NetworkStatus,
  type PreparedConnection,
  type SupervisorConnectionState,
} from "./model.ts";
import * as EnvironmentSupervisor from "./supervisor.ts";
import * as ConnectionWakeups from "./wakeups.ts";

const RELAY_TARGET = new RelayConnectionTarget({
  environmentId: EnvironmentId.make("environment-1"),
  label: "Test environment",
});

const RELAY_ENTRY: ConnectionCatalogEntry = {
  target: RELAY_TARGET,
  profile: Option.none(),
  enabled: true,
};

const PREPARED: PreparedConnection = {
  environmentId: RELAY_TARGET.environmentId,
  label: RELAY_TARGET.label,
  httpBaseUrl: "https://environment.example.test",
  socketUrl: "wss://environment.example.test/ws",
  httpAuthorization: null,
  target: RELAY_TARGET,
};

const PROBE_CAPABLE_CONFIG = {
  environment: { capabilities: { connectionProbe: true } },
} as ServerConfig;

// The first socket is silent: its probe never answers. The resume's
// replacement (the second connect) fails, so only the socket check can
// replace the socket.
const makeHarness = (options: { readonly checkHost: Effect.Effect<ConnectionDriver.RouteCheck> }) =>
  Effect.gen(function* () {
    const connects = yield* Ref.make(0);
    const frames = yield* Ref.make(0);
    const wakeups = yield* SubscriptionRef.make<{
      readonly sequence: number;
      readonly reason: ConnectionWakeups.ConnectionWakeup;
    }>({ sequence: 0, reason: "application-active" });
    const network = yield* SubscriptionRef.make<NetworkStatus>("online");

    const connect = Effect.fn("FwaiSilentSocketDriver.connect")(function* (
      reportProgress: (progress: ConnectionDriver.ConnectionDriverProgress) => Effect.Effect<void>,
    ) {
      yield* reportProgress({ stage: "preparing" });
      const attempt = yield* Ref.updateAndGet(connects, (count) => count + 1);
      if (attempt === 2) {
        return yield* new ConnectionTransientError({
          reason: "transport",
          detail: "Replacement failed.",
        });
      }
      yield* reportProgress({ stage: "opening", prepared: PREPARED });
      const closed = yield* Deferred.make<never, ConnectionTransientError>();
      const session: RpcSession.RpcSession = {
        client: {} as WsRpcProtocolClient,
        initialConfig: Effect.succeed(PROBE_CAPABLE_CONFIG),
        subscribeServerConfig: () =>
          Stream.make({
            version: 1 as const,
            type: "snapshot" as const,
            config: PROBE_CAPABLE_CONFIG,
          }),
        ready: Effect.void,
        probe: attempt === 1 ? Effect.never : Effect.void,
        inboundFrames: attempt === 1 ? Ref.get(frames) : Effect.succeed(0),
        awaitingReply: Effect.succeed(false),
        closed: Deferred.await(closed),
      };
      yield* reportProgress({ stage: "synchronizing", prepared: PREPARED });
      return { prepared: PREPARED, session, refusedRouteIds: [] };
    });

    const dependencies = Layer.mergeAll(
      Layer.succeed(Random.Random, {
        nextDoubleUnsafe: () => 1 - Number.EPSILON,
        nextIntUnsafe: () => 0,
      }),
      Layer.succeed(
        Connectivity.Connectivity,
        Connectivity.Connectivity.of({
          status: SubscriptionRef.get(network),
          changes: SubscriptionRef.changes(network),
        }),
      ),
      Layer.succeed(
        ConnectionWakeups.ConnectionWakeups,
        ConnectionWakeups.ConnectionWakeups.of({
          changes: SubscriptionRef.changes(wakeups).pipe(
            Stream.drop(1),
            Stream.map((event) => event.reason),
          ),
        }),
      ),
      Layer.succeed(
        ConnectionDriver.ConnectionDriver,
        ConnectionDriver.ConnectionDriver.of({
          connect: (_entry, reportProgress) => connect(reportProgress),
          preflight: () => Effect.succeed("unchecked"),
          checkHost: () => options.checkHost,
        }),
      ),
    );

    const supervisor = yield* EnvironmentSupervisor.make(RELAY_ENTRY, {
      initiallyDesired: true,
    }).pipe(Effect.provide(dependencies));
    yield* awaitState(supervisor.state, (state) => state.phase === "connected");

    return {
      supervisor,
      frames,
      resume: SubscriptionRef.update(wakeups, (event) => ({
        sequence: event.sequence + 1,
        reason: "application-active-probe" as const,
      })),
      generation: SubscriptionRef.get(supervisor.state).pipe(
        Effect.map((state) => state.generation),
      ),
      replaced: awaitState(
        supervisor.state,
        (state) => state.phase === "connected" && state.generation === 2,
      ),
    };
  });

function awaitState(
  state: SubscriptionRef.SubscriptionRef<SupervisorConnectionState>,
  predicate: (value: SupervisorConnectionState) => boolean,
) {
  return SubscriptionRef.changes(state).pipe(
    Stream.filter(predicate),
    Stream.runHead,
    Effect.map(Option.getOrThrow),
  );
}

const answersAfter = (delay: Duration.Input) =>
  Effect.sleep(delay).pipe(Effect.as<ConnectionDriver.RouteCheck>("answered"));

describe("EnvironmentSupervisor remote silent socket wait", () => {
  // Checked at 500 ms: 1 s + 5 × 200 ms, and 1 s + 5 × 600 ms capped at 2.5 s.
  it.effect.each([
    { check: "200 millis", replacedAt: 2000 },
    { check: "600 millis", replacedAt: 2500 },
  ] as const)(
    "waits 1 second plus 5 times a $check host check, at most 2.5 seconds",
    ({ check, replacedAt }) =>
      Effect.gen(function* () {
        const harness = yield* makeHarness({ checkHost: answersAfter(check) });

        yield* harness.resume;
        yield* TestClock.adjust(Duration.millis(replacedAt - 1));
        expect(yield* harness.generation).toBe(1);

        yield* TestClock.adjust("1 millis");
        yield* harness.replaced;
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("times the wait from the check the host answered, not an earlier miss", () =>
    Effect.gen(function* () {
      const reachable = yield* Ref.make(false);
      const harness = yield* makeHarness({
        checkHost: Ref.get(reachable).pipe(
          Effect.map((answers): ConnectionDriver.RouteCheck => (answers ? "answered" : "silent")),
        ),
      });

      // The check at 500 ms goes unanswered; the recheck at 1.5 s answers at once.
      yield* harness.resume;
      yield* TestClock.adjust("1 second");
      yield* Ref.set(reachable, true);
      yield* TestClock.adjust("499 millis");
      expect(yield* harness.generation).toBe(1);

      yield* TestClock.adjust("1 millis");
      yield* harness.replaced;
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("keeps a relay socket that delivers a frame before the shorter wait ends", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ checkHost: Effect.succeed("answered") });

      yield* harness.resume;
      yield* TestClock.adjust("900 millis");
      yield* Ref.update(harness.frames, (count) => count + 1);
      yield* TestClock.adjust("10 seconds");

      expect(yield* harness.generation).toBe(1);
      expect((yield* SubscriptionRef.get(harness.supervisor.state)).phase).toBe("connected");
    }).pipe(Effect.provide(TestClock.layer())),
  );
});
