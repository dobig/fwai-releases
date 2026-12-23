// fwai: in-memory stand-ins for what desktop calls reach in the main process.
import type { DesktopServerExposureState } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as DesktopEnvironment from "../../app/DesktopEnvironment.ts";
import * as DesktopLifecycle from "../../app/DesktopLifecycle.ts";
import * as DesktopShutdown from "../../app/DesktopShutdown.ts";
import * as DesktopState from "../../app/DesktopState.ts";
import * as DesktopServerExposure from "../../backend/DesktopServerExposure.ts";
import * as ElectronApp from "../../electron/ElectronApp.ts";
import * as ElectronTheme from "../../electron/ElectronTheme.ts";
import * as DesktopAppSettings from "../../settings/DesktopAppSettings.ts";
import * as DesktopWindow from "../../window/DesktopWindow.ts";
import * as DesktopWslBackend from "../../wsl/DesktopWslBackend.ts";
import * as DesktopWslEnvironment from "../../wsl/DesktopWslEnvironment.ts";

const environment = DesktopEnvironment.DesktopEnvironment.of({
  appVersion: "1.0.21",
  platform: "darwin",
  processArch: "arm64",
} as DesktopEnvironment.DesktopEnvironment["Service"]);

/** Server exposure as Settings changes it: a new mode or Tailscale Serve needs a relaunch. */
const layerServerExposure = (initial?: Partial<DesktopServerExposureState>) => {
  let state: DesktopServerExposureState = {
    mode: "local-only",
    endpointUrl: null,
    advertisedHost: null,
    tailscaleServeEnabled: false,
    tailscaleServePort: 443,
    ...initial,
  };
  return Layer.succeed(
    DesktopServerExposure.DesktopServerExposure,
    DesktopServerExposure.DesktopServerExposure.of({
      getState: Effect.sync(() => state),
      getAdvertisedEndpoints: Effect.succeed([]),
      setMode: (mode) =>
        Effect.sync(() => {
          const changed = state.mode !== mode;
          state = {
            ...state,
            mode,
            endpointUrl: mode === "network-accessible" ? "http://192.168.1.20:3773" : null,
          };
          return { state, requiresRelaunch: changed };
        }),
      setTailscaleServeEnabled: (input) =>
        Effect.sync(() => {
          const changed = state.tailscaleServeEnabled !== input.enabled;
          state = {
            ...state,
            tailscaleServeEnabled: input.enabled,
            tailscaleServePort: input.port ?? state.tailscaleServePort,
          };
          return { state, requiresRelaunch: changed || input.enabled };
        }),
    } as Partial<
      DesktopServerExposure.DesktopServerExposure["Service"]
    > as DesktopServerExposure.DesktopServerExposure["Service"]),
  );
};

/** A lifecycle that records each relaunch instead of restarting the app. */
const layerRecordingLifecycle = (onRelaunch: (reason: string) => Effect.Effect<void>) =>
  Layer.succeed(
    DesktopLifecycle.DesktopLifecycle,
    DesktopLifecycle.DesktopLifecycle.of({
      relaunch: Effect.fn("test.relaunch")((reason: string) => onRelaunch(reason)),
      register: Effect.void,
    }),
  );

/** Settings, exposure and WSL for network calls; what a relaunch needs is never reached. */
export const layerNetwork = (
  settings: Partial<DesktopAppSettings.DesktopSettings> = {},
  exposure?: Partial<DesktopServerExposureState>,
  onRelaunch: (reason: string) => Effect.Effect<void> = () => Effect.void,
) =>
  Layer.mergeAll(
    layerRecordingLifecycle(onRelaunch),
    DesktopAppSettings.layerTest({ ...DesktopAppSettings.DEFAULT_DESKTOP_SETTINGS, ...settings }),
    layerServerExposure(exposure),
    DesktopWslEnvironment.layerTest({ isAvailable: true }),
    Layer.succeed(
      DesktopWslBackend.DesktopWslBackend,
      DesktopWslBackend.DesktopWslBackend.of({
        reconcile: Effect.void,
        lastPreflightError: Effect.succeedNone,
      }),
    ),
    Layer.succeed(DesktopEnvironment.DesktopEnvironment, environment),
    DesktopShutdown.layer,
    DesktopState.layer,
    Layer.succeed(DesktopWindow.DesktopWindow, {} as DesktopWindow.DesktopWindow["Service"]),
    Layer.succeed(ElectronApp.ElectronApp, {} as ElectronApp.ElectronApp["Service"]),
    Layer.succeed(ElectronTheme.ElectronTheme, {} as ElectronTheme.ElectronTheme["Service"]),
  );
