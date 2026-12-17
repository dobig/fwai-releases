// oxlint-disable effecttsgo/node-builtin-import -- Resolves the sync directory paths.
import * as NodePath from "node:path";

import {
  heldSyncBindings,
  type FwaiSyncAgentAccessRequest,
  type FwaiSyncBindingCreateInput,
  type FwaiSyncBindingView,
  type FwaiSyncDeletionGuard,
  type FwaiSyncEvent,
  type FwaiSyncFlushResult,
} from "@t3tools/contracts";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";

import type * as Electron from "electron";

import * as DesktopEnvironment from "../../app/DesktopEnvironment.ts";
import { makeComponentLogger } from "../../app/DesktopObservability.ts";
import * as DesktopState from "../../app/DesktopState.ts";
import * as ElectronApp from "../../electron/ElectronApp.ts";
import * as ElectronPowerMonitor from "../../electron/ElectronPowerMonitor.ts";
import { getDesktopOrigin } from "../../electron/ElectronProtocol.ts";
import * as ElectronWindow from "../../electron/ElectronWindow.ts";
import { installMainWindowRemoteRequestHeaderPolicy } from "../../window/RemoteRequestHeaders.ts";
import { trustFwaiSender } from "../trustedSenders.ts";
import {
  FWAI_SYNC_AGENT_ACCESS_REQUEST_CHANNEL,
  FWAI_SYNC_BINDINGS_CHANGED_CHANNEL,
  FWAI_SYNC_EVENT_CHANNEL,
  FWAI_SYNC_STATUS_CHANNEL,
} from "./channels.ts";
import { HiddenSyncHost, type HiddenHostWindow } from "./hiddenSyncHost.ts";
import { FwaiSyncError, type SyncManager } from "./syncManager.ts";
import {
  FWAI_MUTAGEN_PATH_ENV as MUTAGEN_PATH_ENV,
  resolveMutagenBinary,
  syncRunsInServer,
} from "./syncLocation.ts";
import { fwaiSyncHoldsReported } from "./syncHolds.ts";
import { startSyncRuntime, type SyncRuntime } from "./syncRuntime.ts";

const ACCESS_TIMEOUT = "15 seconds";

/** The web build's page that runs only the sync host (apps/web/fwai-sync-host.html). */
const HIDDEN_HOST_PAGE = "fwai-sync-host.html";

const { logInfo, logWarning } = makeComponentLogger("fwai-sync");

export class FwaiSyncUnavailableError extends Schema.TaggedError<FwaiSyncUnavailableError>()(
  "FwaiSyncUnavailableError",
  { reason: Schema.String },
) {
  override get message(): string {
    return this.reason;
  }
}

export class FwaiSyncOperationError extends Schema.TaggedError<FwaiSyncOperationError>()(
  "FwaiSyncOperationError",
  { reason: Schema.String },
) {
  override get message(): string {
    return this.reason;
  }
}

type SyncFailure = FwaiSyncUnavailableError | FwaiSyncOperationError;

export class FwaiSync extends Context.Service<
  FwaiSync,
  {
    /** Starts the daemon, shim and sessions for the app's lifetime; stops them when `scope` closes. */
    readonly start: Effect.Effect<void, never, Scope.Scope>;
    readonly list: Effect.Effect<ReadonlyArray<FwaiSyncBindingView>, SyncFailure>;
    readonly create: (
      input: FwaiSyncBindingCreateInput,
    ) => Effect.Effect<FwaiSyncBindingView, SyncFailure>;
    readonly pause: (bindingId: string) => Effect.Effect<void, SyncFailure>;
    readonly resume: (bindingId: string) => Effect.Effect<void, SyncFailure>;
    readonly remove: (bindingId: string) => Effect.Effect<void, SyncFailure>;
    readonly flush: (bindingId: string) => Effect.Effect<FwaiSyncFlushResult, SyncFailure>;
    readonly setUploadLimit: (
      bindingId: string,
      bytesPerSecond: number | null,
    ) => Effect.Effect<void, SyncFailure>;
    readonly resolveAgentAccess: (input: {
      readonly requestId: string;
      readonly url: string | null;
    }) => Effect.Effect<void>;
    /** Mass-delete protection: let a held batch through, or bring it back. */
    readonly confirmDeletions: (bindingId: string) => Effect.Effect<void, SyncFailure>;
    readonly discardDeletions: (bindingId: string) => Effect.Effect<void, SyncFailure>;
    readonly setDeletionGuard: (
      bindingId: string,
      guard: FwaiSyncDeletionGuard | null,
    ) => Effect.Effect<void, SyncFailure>;
    /** Conflicts settled, deletions held, problems: newest last. */
    readonly listEvents: (
      bindingId?: string,
    ) => Effect.Effect<ReadonlyArray<FwaiSyncEvent>, SyncFailure>;
  }
>()("@t3tools/desktop/fwai/sync/FwaiSync") {}

const errorMessage = (error: unknown) => (error instanceof Error ? error.message : String(error));

const make = Effect.gen(function* () {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const electronWindow = yield* ElectronWindow.ElectronWindow;
  const powerMonitor = yield* ElectronPowerMonitor.ElectronPowerMonitor;
  const electronApp = yield* ElectronApp.ElectronApp;
  const desktopState = yield* DesktopState.DesktopState;
  const services = yield* Effect.context<never>();
  const runFork = Effect.runForkWith(services);
  const runPromise = Effect.runPromiseWith(services);
  const runSync = Effect.runSyncWith(services);
  let manager: SyncManager | null = null;
  let hiddenHost: HiddenSyncHost | null = null;
  let unavailable = "Cloud sync is starting.";
  const pendingAccess = new Map<string, Deferred.Deferred<string | null>>();
  let accessCount = 0;

  // The renderer owns environment credentials and picks the route, so it is asked per
  // connection, the way the preview tunnel asks (docs/internals/05_remote.md).
  // With every window closed, the hidden host answers instead.
  const requestAgentUrl = Effect.fn("FwaiSync.requestAgentUrl")(function* (environmentId: string) {
    const window = yield* electronWindow.currentMainOrFirst;
    const host: Pick<HiddenHostWindow, "send"> | null =
      Option.isSome(window) && !window.value.isDestroyed()
        ? { send: (channel, payload) => window.value.webContents.send(channel, payload) }
        : (hiddenHost?.current ?? null);
    if (host === null) return null;
    const requestId = `fwai-sync-${accessCount++}`;
    const answer = yield* Deferred.make<string | null>();
    pendingAccess.set(requestId, answer);
    host.send(FWAI_SYNC_AGENT_ACCESS_REQUEST_CHANNEL, {
      requestId,
      environmentId,
    } as FwaiSyncAgentAccessRequest);
    return yield* Deferred.await(answer).pipe(
      Effect.timeoutOption(ACCESS_TIMEOUT),
      Effect.map(Option.getOrNull),
      Effect.ensuring(Effect.sync(() => pendingAccess.delete(requestId))),
    );
  });

  const reportHolds = () =>
    runFork(fwaiSyncHoldsReported("main-process", heldSyncBindings(manager?.list() ?? [])));

  const startSync = Effect.fn("FwaiSync.startSync")(function* () {
    if (environment.platform === "win32") {
      unavailable = "Cloud sync is not available on Windows yet.";
      return null;
    }
    const override = yield* Config.String(MUTAGEN_PATH_ENV).pipe(
      Config.option,
      Effect.map(Option.getOrUndefined),
      Effect.orElseSucceed(() => undefined),
    );
    const binary = resolveMutagenBinary({
      platform: environment.platform,
      override,
      isPackaged: environment.isPackaged,
      resourcesPath: environment.resourcesPath,
    });
    if (binary === null) {
      unavailable = "Cloud sync is not available in this build (Mutagen is missing).";
      return null;
    }
    const runtime = yield* Effect.tryPromise({
      try: () =>
        startSyncRuntime({
          platform: environment.platform,
          syncDir: NodePath.join(environment.stateDir, "fwai-sync"),
          daemonLogPath: NodePath.join(environment.logDir, "mutagen-daemon.log"),
          binary,
          nodeExecutable: process.execPath,
          requestAgentUrl: (environmentId) => runPromise(requestAgentUrl(environmentId)),
          onStatus: (status) => {
            runFork(electronWindow.sendAll(FWAI_SYNC_STATUS_CHANNEL, status));
            reportHolds();
          },
          onBindingsChanged: () => {
            runFork(electronWindow.sendAll(FWAI_SYNC_BINDINGS_CHANGED_CHANNEL, {}));
            hiddenHost?.bindingsChanged();
            reportHolds();
          },
          onEvent: (event) => {
            runFork(electronWindow.sendAll(FWAI_SYNC_EVENT_CHANNEL, event));
          },
          log: (message, fields) => {
            runFork(logInfo(message, fields));
          },
        }),
      catch: (error) => new FwaiSyncUnavailableError({ reason: errorMessage(error) }),
    });
    yield* logInfo("cloud sync started", {
      mutagen: binary,
      version: runtime.version,
      daemonPid: runtime.daemonPid,
    });
    return runtime;
  });

  const start: FwaiSync["Service"]["start"] = Effect.gen(function* () {
    // The local server syncs instead; starting here too would share its Mutagen data.
    if (syncRunsInServer(process.env, environment.platform)) {
      unavailable = "Cloud sync runs in the local fwai server.";
      yield* logInfo("cloud sync runs in the local server");
      return;
    }
    let running: SyncRuntime | null = null;
    let stopping = false;
    yield* Effect.addFinalizer(() =>
      Effect.promise(async () => {
        stopping = true;
        manager = null;
        await running?.stop();
      }),
    );
    yield* powerMonitor.onSimpleEvent("resume", () => manager?.networkChanged());
    yield* startHiddenHost;
    yield* startSync().pipe(
      Effect.flatMap((started) =>
        Effect.promise(async () => {
          if (stopping) await started?.stop();
          else {
            running = started;
            manager = started?.manager ?? null;
            // The window may have listed before sync was up; have it list again.
            if (manager !== null) {
              runFork(electronWindow.sendAll(FWAI_SYNC_BINDINGS_CHANGED_CHANNEL, {}));
            }
          }
        }),
      ),
      Effect.catch((error) => {
        unavailable = `Cloud sync could not start: ${error.reason}`;
        return logWarning("cloud sync could not start", { error: error.reason });
      }),
      Effect.forkScoped,
    );
  });

  const createHiddenHostWindow = (onGone: () => void): HiddenHostWindow | null => {
    let window: Electron.BrowserWindow;
    try {
      window = runSync(
        electronWindow.create(
          {
            show: false,
            width: 480,
            height: 320,
            skipTaskbar: true,
            focusable: false,
            paintWhenInitiallyHidden: false,
            title: environment.displayName,
            webPreferences: {
              preload: environment.preloadPath,
              // Hidden windows are throttled hard after minutes; the socket pings and flush
              // answers must keep their timing.
              backgroundThrottling: false,
              contextIsolation: true,
              nodeIntegration: false,
              sandbox: true,
              spellcheck: false,
            },
          },
          // Never the main-or-first window, so reopening the app still opens a real window.
          { auxiliary: true },
        ),
      );
    } catch (error) {
      runFork(logWarning("hidden sync host could not open", { error: errorMessage(error) }));
      return null;
    }
    const contents = window.webContents;
    const untrust = trustFwaiSender(contents);
    // Its requests leave like the main window's. The policy only matches this renderer, so it is
    // left for the next main window's own policy to replace rather than removed.
    installMainWindowRemoteRequestHeaderPolicy(contents.session, {
      desktopOrigin: getDesktopOrigin(environment.isDevelopment),
      mainWebContentsId: contents.id,
      devServerOrigin: Option.getOrUndefined(
        Option.map(environment.devServerUrl, (url) => url.origin),
      ),
      isDevelopment: environment.isDevelopment,
    });
    contents.setWindowOpenHandler(() => ({ action: "deny" }));
    contents.on("will-navigate", (event) => event.preventDefault());
    contents.on("render-process-gone", onGone);
    window.on("closed", () => {
      untrust();
      onGone();
    });
    window
      .loadURL(`${getDesktopOrigin(environment.isDevelopment)}/${HIDDEN_HOST_PAGE}`)
      .catch((error: unknown) => {
        runFork(logWarning("hidden sync host failed to load", { error: errorMessage(error) }));
        onGone();
      });
    return {
      send: (channel, payload) => {
        if (!window.isDestroyed()) contents.send(channel, payload);
      },
      destroy: () => {
        if (!window.isDestroyed()) window.destroy();
      },
    };
  };

  // Outside macOS the app quits with its last window, so there is nothing to keep alive.
  const startHiddenHost = Effect.gen(function* () {
    if (environment.platform !== "darwin") return;
    const host = new HiddenSyncHost({
      hasBindings: () => manager !== null && manager.list().length > 0,
      hasAppWindow: () => Option.isSome(runSync(electronWindow.currentMainOrFirst)),
      createWindow: createHiddenHostWindow,
      schedule: (ms, run) => {
        const fiber = runFork(Effect.sleep(ms).pipe(Effect.andThen(Effect.sync(run))));
        return () => runFork(Fiber.interrupt(fiber));
      },
      log: (message, fields) => runFork(logInfo(message, fields)),
    });
    hiddenHost = host;
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        host.stop();
        hiddenHost = null;
      }),
    );
    yield* electronApp.on("before-quit", () => host.stop());
    yield* electronApp.on("window-all-closed", () => {
      runFork(
        Ref.get(desktopState.quitting).pipe(
          Effect.flatMap((quitting) =>
            quitting ? Effect.void : Effect.sync(() => host.allWindowsClosed()),
          ),
        ),
      );
    });
    // After the creating call returns, so an auxiliary window is already marked as one.
    yield* electronApp.on("browser-window-created", () => {
      runFork(Effect.yieldNow.pipe(Effect.andThen(Effect.sync(() => host.windowOpened()))));
    });
  });

  const withManager = <A>(
    run: (manager: SyncManager) => A | Promise<A>,
  ): Effect.Effect<A, SyncFailure> =>
    Effect.suspend((): Effect.Effect<A, SyncFailure> => {
      const current = manager;
      if (current === null)
        return Effect.fail(new FwaiSyncUnavailableError({ reason: unavailable }));
      return Effect.tryPromise({
        try: async () => run(current),
        catch: (error) =>
          new FwaiSyncOperationError({
            reason: error instanceof FwaiSyncError ? error.message : errorMessage(error),
          }),
      });
    });

  return FwaiSync.of({
    start,
    list: Effect.suspend(() =>
      manager === null ? Effect.succeed([]) : withManager((current) => current.list()),
    ),
    create: Effect.fn("FwaiSync.create")(function* (input) {
      return yield* withManager((current) => current.create(input));
    }),
    pause: Effect.fn("FwaiSync.pause")(function* (bindingId) {
      yield* withManager((current) => current.pause(bindingId));
    }),
    resume: Effect.fn("FwaiSync.resume")(function* (bindingId) {
      yield* withManager((current) => current.resume(bindingId));
    }),
    remove: Effect.fn("FwaiSync.remove")(function* (bindingId) {
      yield* withManager((current) => current.remove(bindingId));
    }),
    flush: Effect.fn("FwaiSync.flush")(function* (bindingId) {
      return yield* withManager((current) => current.flush(bindingId));
    }),
    setUploadLimit: Effect.fn("FwaiSync.setUploadLimit")(function* (bindingId, bytesPerSecond) {
      yield* withManager((current) => current.setUploadLimit(bindingId, bytesPerSecond));
    }),
    confirmDeletions: Effect.fn("FwaiSync.confirmDeletions")(function* (bindingId) {
      yield* withManager((current) => current.confirmDeletions(bindingId));
    }),
    discardDeletions: Effect.fn("FwaiSync.discardDeletions")(function* (bindingId) {
      yield* withManager((current) => current.discardDeletions(bindingId));
    }),
    setDeletionGuard: Effect.fn("FwaiSync.setDeletionGuard")(function* (bindingId, guard) {
      yield* withManager((current) => current.setDeletionGuard(bindingId, guard));
    }),
    listEvents: Effect.fn("FwaiSync.listEvents")(function* (bindingId) {
      return yield* withManager((current) => current.listEvents(bindingId));
    }),
    resolveAgentAccess: Effect.fn("FwaiSync.resolveAgentAccess")(function* ({ requestId, url }) {
      const answer = pendingAccess.get(requestId);
      if (answer !== undefined) yield* Deferred.succeed(answer, url);
    }),
  });
});

export const layer = Layer.effect(FwaiSync, make);
