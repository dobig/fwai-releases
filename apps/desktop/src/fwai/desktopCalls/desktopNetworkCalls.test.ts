// fwai: network desktop calls change what Settings changes, through its own IPC methods, and a
// change that relaunches the app answers first.
import { assert, describe, it } from "@effect/vitest";
import {
  type FwaiDesktopCall,
  FwaiDesktopRequestId,
  type FwaiDesktopRequest,
  type FwaiDesktopResponse,
} from "@t3tools/contracts";
import type * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import * as DesktopAppSettings from "../../settings/DesktopAppSettings.ts";
import { handleDesktopCall } from "./desktopCallHandlers.ts";
import { layerNetwork } from "./desktopCalls.testkit.ts";
import { type DesktopCallOutcome, serveDesktopCalls } from "./serveDesktopCalls.ts";

const network = (call: FwaiDesktopCall) =>
  handleDesktopCall(call).pipe(
    Effect.map((outcome) => {
      assert.equal(outcome.result.action, "network");
      if (outcome.result.action !== "network") throw new Error("not a network answer");
      const outcomeOf: DesktopCallOutcome = outcome;
      return { ...outcome.result, deferred: outcomeOf.afterResponding !== undefined };
    }),
  );

describe("network desktop calls", () => {
  it.effect("reads exposure, the local environment and WSL without relaunching", () =>
    Effect.gen(function* () {
      const read = yield* network({ action: "network" });
      assert.equal(read.network.exposure.mode, "local-only");
      assert.equal(read.network.localEnvironmentEnabled, true);
      assert.equal(read.network.wsl.enabled, false);
      assert.deepEqual([read.relaunching, read.deferred], [false, false]);
    }).pipe(Effect.provide(layerNetwork())),
  );

  it.effect("network exposure on and off: the relaunch waits until the answer is sent", () =>
    Effect.gen(function* () {
      const lan = yield* network({ action: "set_exposure", mode: "network-accessible" });
      assert.equal(lan.network.exposure.mode, "network-accessible");
      assert.deepEqual([lan.relaunching, lan.deferred], [true, true]);
      const local = yield* network({ action: "set_exposure", mode: "local-only" });
      assert.equal(local.network.exposure.mode, "local-only");
      assert.equal(local.relaunching, true);
      // Already local: nothing to restart.
      const same = yield* network({ action: "set_exposure", mode: "local-only" });
      assert.deepEqual([same.relaunching, same.deferred], [false, false]);
    }).pipe(Effect.provide(layerNetwork())),
  );

  it.effect("Tailscale Serve on with a port, then off", () =>
    Effect.gen(function* () {
      const on = yield* network({ action: "set_tailscale_serve", enabled: true, port: 8443 });
      assert.deepEqual(
        [on.network.exposure.tailscaleServeEnabled, on.network.exposure.tailscaleServePort],
        [true, 8443],
      );
      const off = yield* network({ action: "set_tailscale_serve", enabled: false });
      assert.equal(off.network.exposure.tailscaleServeEnabled, false);
      assert.equal(off.relaunching, true);
    }).pipe(Effect.provide(layerNetwork())),
  );

  it.effect("local environment off and on", () =>
    Effect.gen(function* () {
      const off = yield* network({ action: "set_local_environment", enabled: false });
      assert.equal(off.network.localEnvironmentEnabled, false);
      assert.equal(off.relaunching, true);
      const settings = yield* DesktopAppSettings.DesktopAppSettings;
      assert.equal((yield* settings.get).localEnvironmentEnabled, false);
      const on = yield* network({ action: "set_local_environment", enabled: true });
      assert.equal(on.network.localEnvironmentEnabled, true);
    }).pipe(Effect.provide(layerNetwork())),
  );

  it.effect("WSL backend, distro and WSL-only on and off", () =>
    Effect.gen(function* () {
      const enabled = yield* network({ action: "set_wsl_backend", enabled: true });
      assert.equal(enabled.network.wsl.enabled, true);
      // Not WSL-only: the backend reconciles in place.
      assert.equal(enabled.relaunching, false);
      const distro = yield* network({ action: "set_wsl_distro", distro: "Debian" });
      assert.equal(distro.network.wsl.distro, "Debian");
      const defaultDistro = yield* network({ action: "set_wsl_distro", distro: null });
      assert.equal(defaultDistro.network.wsl.distro, null);
      const only = yield* network({ action: "set_wsl_only", enabled: true });
      assert.deepEqual([only.network.wsl.wslOnly, only.relaunching], [true, true]);
      const notOnly = yield* network({ action: "set_wsl_only", enabled: false });
      assert.equal(notOnly.network.wsl.wslOnly, false);
      const disabled = yield* network({ action: "set_wsl_backend", enabled: false });
      assert.equal(disabled.network.wsl.enabled, false);
    }).pipe(Effect.provide(layerNetwork())),
  );

  it.effect("a change that relaunches answers the server before the app relaunches", () => {
    const order: Array<string> = [];
    return Effect.gen(function* () {
      const relaunched = yield* Deferred.make<void>();
      const requests = yield* Queue.unbounded<FwaiDesktopRequest, Cause.Done>();
      const client = {
        serve: Stream.fromQueue(requests),
        respond: (response: FwaiDesktopResponse) =>
          Effect.sync(() => void order.push(`respond:${response.outcome.type}`)),
      };
      yield* serveDesktopCalls(client, handleDesktopCall, yield* Effect.scope).pipe(
        Effect.provide(
          layerNetwork({}, undefined, (reason) =>
            Effect.sync(() => void order.push(`relaunch:${reason}`)).pipe(
              Effect.andThen(Deferred.succeed(relaunched, undefined)),
            ),
          ),
        ),
        Effect.forkScoped,
      );
      yield* Queue.offer(requests, {
        requestId: FwaiDesktopRequestId.make("request-lan"),
        call: { action: "set_exposure", mode: "network-accessible" },
      });
      yield* Deferred.await(relaunched);
      assert.deepEqual(order, [
        "respond:ok",
        "relaunch:agent:serverExposureMode=network-accessible",
      ]);
    }).pipe(Effect.scoped);
  });
});
