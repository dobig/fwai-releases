// fwai: what each desktop call does in the main process. New operations call the same services as
// the renderer's IPC methods (apps/desktop/src/ipc/methods), not copies of them.
import {
  AdvertisedEndpoint,
  DesktopServerExposureStateSchema,
  DesktopWslStateSchema,
  type FwaiDesktopCall,
  type FwaiDesktopNetworkState,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as DesktopEnvironment from "../../app/DesktopEnvironment.ts";
import * as DesktopLifecycle from "../../app/DesktopLifecycle.ts";
import type { DesktopIpcMethod } from "../../ipc/DesktopIpc.ts";
import * as LocalEnvironmentIpc from "../../ipc/methods/localEnvironment.ts";
import * as ServerExposureIpc from "../../ipc/methods/serverExposure.ts";
import * as WslIpc from "../../ipc/methods/wsl.ts";
import * as DesktopAppSettings from "../../settings/DesktopAppSettings.ts";
import type { DesktopCallOutcome } from "./serveDesktopCalls.ts";

type RelaunchServices =
  ReturnType<DesktopLifecycle.DesktopLifecycle["Service"]["relaunch"]> extends Effect.Effect<
    unknown,
    unknown,
    infer R
  >
    ? R
    : never;

type IpcServices<M> = M extends DesktopIpcMethod<unknown, infer R> ? R : never;

/** What the network calls need besides the app's details: the IPC methods' own services. */
export type DesktopNetworkServices =
  | Exclude<
      | IpcServices<typeof ServerExposureIpc.setServerExposureMode>
      | IpcServices<typeof ServerExposureIpc.setTailscaleServeEnabled>
      | IpcServices<typeof ServerExposureIpc.getAdvertisedEndpoints>
      | IpcServices<typeof LocalEnvironmentIpc.setLocalEnvironmentEnabled>
      | IpcServices<typeof WslIpc.getWslState>
      | IpcServices<typeof WslIpc.setWslBackendEnabled>
      | IpcServices<typeof WslIpc.setWslDistro>
      | IpcServices<typeof WslIpc.setWslOnly>,
      DesktopLifecycle.DesktopLifecycle
    >
  | DesktopAppSettings.DesktopAppSettings
  | DesktopLifecycle.DesktopLifecycle
  | RelaunchServices;

const decodeExposure = Schema.decodeUnknownEffect(DesktopServerExposureStateSchema);
const decodeEndpoints = Schema.decodeUnknownEffect(Schema.Array(AdvertisedEndpoint));
const decodeWsl = Schema.decodeUnknownEffect(DesktopWslStateSchema);

const readNetwork = Effect.gen(function* () {
  const settings = yield* (yield* DesktopAppSettings.DesktopAppSettings).get;
  const network: FwaiDesktopNetworkState = {
    exposure: yield* ServerExposureIpc.getServerExposureState
      .handler(undefined)
      .pipe(Effect.flatMap(decodeExposure)),
    endpoints: yield* ServerExposureIpc.getAdvertisedEndpoints
      .handler(undefined)
      .pipe(Effect.flatMap(decodeEndpoints)),
    localEnvironmentEnabled: settings.localEnvironmentEnabled,
    wsl: yield* WslIpc.getWslState.handler(undefined).pipe(Effect.flatMap(decodeWsl)),
  };
  return network;
});

/**
 * Runs a Settings IPC method as the renderer would, except that its relaunch waits: the answer
 * goes first, then `afterResponding` restarts the app (and the server the call came from).
 */
const changeThenAnswer = Effect.fn("desktop.fwai.desktopCalls.changeNetwork")(function* <E, R>(
  method: DesktopIpcMethod<E, R>,
  payload: unknown,
) {
  const lifecycle = yield* DesktopLifecycle.DesktopLifecycle;
  const reasons: Array<string> = [];
  const deferred = DesktopLifecycle.DesktopLifecycle.of({
    ...lifecycle,
    relaunch: Effect.fn("desktop.fwai.desktopCalls.deferRelaunch")((reason: string) =>
      Effect.sync(() => void reasons.push(reason)),
    ),
  });
  yield* method
    .handler(payload)
    .pipe(Effect.provideService(DesktopLifecycle.DesktopLifecycle, deferred));
  const network = yield* readNetwork;
  const reason = reasons[0];
  const services = yield* Effect.context<RelaunchServices>();
  return {
    result: { action: "network", network, relaunching: reason !== undefined },
    ...(reason === undefined
      ? {}
      : {
          afterResponding: lifecycle
            .relaunch(`agent:${reason}`)
            .pipe(Effect.provideContext(services)),
        }),
  } satisfies DesktopCallOutcome;
});

export const handleDesktopCall = Effect.fn("desktop.fwai.handleDesktopCall")(function* (
  call: FwaiDesktopCall,
) {
  switch (call.action) {
    case "read": {
      const environment = yield* DesktopEnvironment.DesktopEnvironment;
      return {
        result: {
          action: "read",
          desktop: {
            appVersion: environment.appVersion,
            platform: environment.platform,
            arch: environment.processArch,
          },
        },
      } satisfies DesktopCallOutcome;
    }
    case "network":
      return {
        result: { action: "network", network: yield* readNetwork, relaunching: false },
      } satisfies DesktopCallOutcome;
    case "set_exposure":
      return yield* changeThenAnswer(ServerExposureIpc.setServerExposureMode, call.mode);
    case "set_tailscale_serve":
      return yield* changeThenAnswer(ServerExposureIpc.setTailscaleServeEnabled, {
        enabled: call.enabled,
        ...(call.port === undefined ? {} : { port: call.port }),
      });
    case "set_local_environment":
      return yield* changeThenAnswer(LocalEnvironmentIpc.setLocalEnvironmentEnabled, call.enabled);
    case "set_wsl_backend":
      return yield* changeThenAnswer(WslIpc.setWslBackendEnabled, call.enabled);
    case "set_wsl_distro":
      return yield* changeThenAnswer(WslIpc.setWslDistro, call.distro);
    case "set_wsl_only":
      return yield* changeThenAnswer(WslIpc.setWslOnly, call.enabled);
  }
});
