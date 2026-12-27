// fwai: checks, downloads and applies desktop hot updates on the full update's own schedule,
// and confirms or rolls back an update's first launch.
import type { FwaiDesktopHotUpdateState } from "@t3tools/contracts";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as SubscriptionRef from "effect/SubscriptionRef";
import type * as Electron from "electron";

import * as DesktopCustomFrontend from "../../app/DesktopCustomFrontend.ts";
import * as DesktopEnvironment from "../../app/DesktopEnvironment.ts";
import * as DesktopLifecycle from "../../app/DesktopLifecycle.ts";
import { makeComponentLogger } from "../../app/DesktopObservability.ts";
import * as DesktopShutdown from "../../app/DesktopShutdown.ts";
import * as DesktopState from "../../app/DesktopState.ts";
import * as ElectronApp from "../../electron/ElectronApp.ts";
import * as ElectronPowerMonitor from "../../electron/ElectronPowerMonitor.ts";
import { getDesktopScheme } from "../../electron/ElectronProtocol.ts";
import * as ElectronWindow from "../../electron/ElectronWindow.ts";
import * as DesktopUpdates from "../../updates/DesktopUpdates.ts";
import * as Channels from "./channels.ts";
import * as FwaiRuntimeBundle from "./FwaiRuntimeBundle.ts";
import { HOT_UPDATE_CHANNEL, HOT_UPDATE_ORIGIN_ENV } from "./hotUpdateGate.ts";
import { makeHotUpdateCore } from "./hotUpdateCore.ts";
import { watchFirstLaunch } from "./hotUpdateFirstLaunch.ts";
import { fullUpdaterOffersOnly, scheduleHotUpdateChecks } from "./hotUpdateSchedule.ts";
import {
  confirmRecord,
  pruneRuntimeDir,
  relaunchableRecord,
  rollBackRecord,
  writeActiveId,
} from "./hotUpdateRecord.ts";

const { logInfo, logWarning } = makeComponentLogger("fwai-hot-update");

/** A navigation that a newer one replaced, as a reload during startup: not a failure. */
const ERR_ABORTED = -3;
const CRASH_REASONS = new Set(["crashed", "oom", "killed", "abnormal-exit", "launch-failed"]);

export class FwaiHotUpdates extends Context.Service<
  FwaiHotUpdates,
  {
    readonly state: Effect.Effect<FwaiDesktopHotUpdateState>;
    /** Downloads an update that was only offered; true once it is ready for the next launch. */
    readonly download: Effect.Effect<boolean>;
    /** Restarts into the update that is ready, with the app's normal shutdown. */
    readonly apply: Effect.Effect<boolean>;
    readonly confirmLoaded: Effect.Effect<void>;
    /** Runs the user's full update check, and a hot check unless that check already started one. */
    readonly checkAlong: <A, E, R>(fullCheck: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
  }
>()("@t3tools/desktop/fwai/hotUpdate/FwaiHotUpdates") {}

const make = Effect.gen(function* () {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const electronWindow = yield* ElectronWindow.ElectronWindow;
  const electronApp = yield* ElectronApp.ElectronApp;
  const desktopState = yield* DesktopState.DesktopState;
  const shutdown = yield* DesktopShutdown.DesktopShutdown;
  const updates = yield* DesktopUpdates.DesktopUpdates;
  const powerMonitor = yield* ElectronPowerMonitor.ElectronPowerMonitor;
  const lifecycle = yield* DesktopLifecycle.DesktopLifecycle;
  const lifecycleContext =
    yield* Effect.context<DesktopLifecycle.DesktopLifecycleRuntimeServices>();
  const customFrontend = yield* Effect.serviceOption(DesktopCustomFrontend.DesktopCustomFrontend);
  const startup = yield* FwaiRuntimeBundle.current;
  const uiLoaded = yield* Deferred.make<void>();
  const confirmLoaded = Deferred.succeed(uiLoaded, undefined).pipe(Effect.asVoid);
  const publish = (state: FwaiDesktopHotUpdateState) =>
    electronWindow.sendAll(Channels.FWAI_HOT_UPDATE_STATE_CHANNEL, state);
  const relaunch = (reason: string) =>
    lifecycle.relaunch(reason).pipe(Effect.provideContext(lifecycleContext));

  const hotUpdates = Option.isSome(startup) ? startup.value.hotUpdates : undefined;
  if (Option.isNone(startup) || hotUpdates === undefined) {
    const state: FwaiDesktopHotUpdateState = {
      enabled: false,
      status: "idle",
      running: {
        version: environment.appVersion,
        commit: Option.isSome(startup) ? (startup.value.packageCommit ?? "") : "",
        createdAt: null,
        builtin: true,
      },
      next: null,
      downloadPercent: null,
      rolledBack: null,
    };
    return FwaiHotUpdates.of({
      state: Effect.succeed(state),
      download: Effect.succeed(false),
      apply: Effect.succeed(false),
      confirmLoaded,
      checkAlong: Effect.fn("FwaiHotUpdates.checkAlong")(function* <A, E, R>(
        fullCheck: Effect.Effect<A, E, R>,
      ) {
        return yield* fullCheck;
      }),
    });
  }
  const { active } = startup.value;
  const { runtimeDir } = hotUpdates;
  const origin = yield* Config.String(HOT_UPDATE_ORIGIN_ENV).pipe(
    Config.map((value) => value.trim().replace(/\/+$/, "")),
    Config.option,
  );
  const core = yield* makeHotUpdateCore({
    runtimeDir,
    rootPem: hotUpdates.rootPem,
    package: hotUpdates.package,
    channel: HOT_UPDATE_CHANNEL,
    origin: Option.getOrUndefined(Option.filter(origin, (value) => value !== "")),
    builtinRoot: environment.serverRoot,
    active,
    record: hotUpdates.record,
    // Where the full updater only offers what it finds (an unpacked AppImage), so does this.
    manualOnly: Effect.map(updates.getState, fullUpdaterOffersOnly),
    publish,
  });

  const runningId = active._tag === "Bundle" ? active.id : null;
  yield* pruneRuntimeDir(runtimeDir, [
    runningId,
    hotUpdates.record.confirmed,
    hotUpdates.record.previous,
    hotUpdates.record.pending?.id,
  ]).pipe(core.exclusive, Effect.ignore, Effect.forkScoped);

  const checksStarted = yield* Ref.make(0);
  const check = Ref.update(checksStarted, (count) => count + 1).pipe(Effect.andThen(core.check));
  yield* scheduleHotUpdateChecks({
    ...(yield* updates.subscribe),
    fullState: updates.getState,
    onResume: (listener) => powerMonitor.onSimpleEvent("resume", listener),
    check,
  });
  const checkAlong = Effect.fn("FwaiHotUpdates.checkAlong")(function* <A, E, R>(
    fullCheck: Effect.Effect<A, E, R>,
  ) {
    const before = yield* Ref.get(checksStarted);
    const result = yield* fullCheck;
    if ((yield* Ref.get(checksStarted)) === before) yield* check;
    return result;
  });

  if (active._tag === "Bundle" && active.pending) {
    const id = active.id;
    const windowFailure = yield* Deferred.make<string>();
    const scheme = `${getDesktopScheme(environment.isDevelopment)}:`;
    // Only the main window counts: the hidden sync host and preview guests load pages too.
    const contentsFailures = yield* Queue.unbounded<{
      readonly id: number;
      readonly reason: string;
    }>();
    yield* Queue.take(contentsFailures).pipe(
      Effect.flatMap((failure) =>
        Effect.map(electronWindow.main, (main) => {
          if (Option.isSome(main) && main.value.webContents.id === failure.id) {
            Deferred.doneUnsafe(windowFailure, Effect.succeed(failure.reason));
          }
        }),
      ),
      Effect.forever,
      Effect.forkScoped,
    );
    yield* electronApp.on(
      "web-contents-created",
      (_event: unknown, contents: Electron.WebContents) => {
        contents.on("did-fail-load", (_failEvent, code, description, url, isMainFrame) => {
          if (code !== ERR_ABORTED && isMainFrame && url.startsWith(scheme)) {
            Queue.offerUnsafe(contentsFailures, {
              id: contents.id,
              reason: `the window did not load: ${description}`,
            });
          }
        });
        contents.on("render-process-gone", (_goneEvent, details) => {
          if (CRASH_REASONS.has(details.reason) && contents.getURL().startsWith(scheme)) {
            Queue.offerUnsafe(contentsFailures, {
              id: contents.id,
              reason: `the window crashed: ${details.reason}`,
            });
          }
        });
      },
    );
    const settled = yield* Ref.make(false);
    // A quit or restart the user asked for before the launch was confirmed tries it again.
    yield* shutdown.awaitRequest.pipe(
      Effect.andThen(Ref.get(settled)),
      Effect.flatMap((done) =>
        done
          ? Effect.void
          : core.exclusive(core.updateRecord((record) => relaunchableRecord(record, id))),
      ),
      Effect.ignore,
      Effect.forkScoped,
    );
    yield* watchFirstLaunch({
      serverStartup: SubscriptionRef.changes(desktopState.primaryBackendStartup),
      uiLoaded,
      windowFailure,
      // The saved custom frontend is resolved after layers are built, during startup.
      needsUi: Effect.sync(() =>
        Option.match(customFrontend, {
          onNone: () => true,
          onSome: (frontend) => frontend.current() === undefined,
        }),
      ),
    }).pipe(
      Effect.flatMap((outcome) =>
        Effect.gen(function* () {
          yield* Ref.set(settled, true);
          if (outcome._tag === "Confirmed") {
            yield* core.exclusive(
              Effect.gen(function* () {
                const record = yield* core.updateRecord((value) => confirmRecord(value, id));
                yield* logInfo("hot update confirmed", { id });
                yield* pruneRuntimeDir(runtimeDir, [id, record.previous]);
              }),
            );
            return;
          }
          yield* logWarning("hot update failed on its first launch; going back", {
            id,
            reason: outcome.reason,
          });
          yield* core.exclusive(
            Effect.gen(function* () {
              let next: string | null = null;
              yield* core.updateRecord((value) => {
                const rolledBack = rollBackRecord(value, id, {
                  id,
                  version: active.update.version,
                  commit: active.update.commit,
                  createdAt: active.update.createdAt,
                });
                next = rolledBack.active;
                return rolledBack.record;
              });
              yield* writeActiveId(runtimeDir, next);
            }),
          );
          yield* relaunch("hot update rollback");
        }),
      ),
      Effect.catchCause((cause) =>
        logWarning("could not finish a hot update's first launch", { cause }),
      ),
      Effect.forkScoped,
    );
  }

  const apply = Effect.gen(function* () {
    if ((yield* core.state).status !== "ready") return false;
    yield* logInfo("restarting into a hot update");
    yield* relaunch("hot update");
    return true;
  });

  return FwaiHotUpdates.of({
    state: core.state,
    download: core.download,
    apply,
    confirmLoaded,
    checkAlong,
  });
});

/** Without the app's lifecycle, so tests can record relaunches. */
export const layerWithoutLifecycle = Layer.effect(FwaiHotUpdates, make);

export const layer = layerWithoutLifecycle.pipe(Layer.provide(DesktopLifecycle.layer));

/** Read optionally so tests and builds without the service keep their requirements. */
export const current = Effect.serviceOption(FwaiHotUpdates);
