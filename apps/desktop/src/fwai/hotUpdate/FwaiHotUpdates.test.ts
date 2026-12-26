import * as NodeServices from "@effect/platform-node/NodeServices";
import type { DesktopUpdateState, FwaiDesktopHotUpdateState } from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";

import * as DesktopCustomFrontend from "../../app/DesktopCustomFrontend.ts";
import * as DesktopEnvironment from "../../app/DesktopEnvironment.ts";
import * as DesktopLifecycle from "../../app/DesktopLifecycle.ts";
import * as DesktopShutdown from "../../app/DesktopShutdown.ts";
import * as DesktopState from "../../app/DesktopState.ts";
import * as ElectronApp from "../../electron/ElectronApp.ts";
import * as ElectronPowerMonitor from "../../electron/ElectronPowerMonitor.ts";
import { getDesktopScheme } from "../../electron/ElectronProtocol.ts";
import * as ElectronTheme from "../../electron/ElectronTheme.ts";
import * as ElectronWindow from "../../electron/ElectronWindow.ts";
import * as DesktopUpdates from "../../updates/DesktopUpdates.ts";
import * as DesktopWindow from "../../window/DesktopWindow.ts";
import { FWAI_HOT_UPDATE_STATE_CHANNEL } from "./channels.ts";
import * as FwaiHotUpdates from "./FwaiHotUpdates.ts";
import * as FwaiRuntimeBundle from "./FwaiRuntimeBundle.ts";
import {
  bundleFiles,
  fakeSiteLayer,
  type FakeSite,
  makeFakeSite,
  makeRelease,
  publish,
  RUNTIME,
  signedAt,
  signedAtTime,
  testChain,
} from "./hotUpdate.testkit.ts";
import { UI_CONFIRM_TIMEOUT } from "./hotUpdateFirstLaunch.ts";
import { emptyRecord, type HotUpdateRecord, readRecord } from "./hotUpdateRecord.ts";
import { POLL_INTERVAL, STARTUP_DELAY } from "./hotUpdateSchedule.ts";

const PACKAGE = { version: "1.0.0", fingerprint: RUNTIME, commit: "pkg" };
const MAIN_CONTENTS_ID = 1;
const PAGE = `${getDesktopScheme(false)}://app/index.html`;

const fullState = (patch: Partial<DesktopUpdateState> = {}): DesktopUpdateState => ({
  enabled: false,
  status: "disabled",
  channel: "latest",
  currentVersion: "1.0.0",
  hostArch: "arm64",
  appArch: "arm64",
  runningUnderArm64Translation: false,
  availableVersion: null,
  downloadedVersion: null,
  releaseNotes: [],
  omittedReleaseCount: 0,
  downloadPercent: null,
  checkedAt: null,
  message: null,
  errorContext: null,
  canRetry: false,
  ...patch,
});
/** What `configure` publishes in a build without a full update feed, such as staging. */
const NO_FEED = fullState({
  message: "Automatic updates are not available because no update feed is configured.",
});
const ENABLED = fullState({ enabled: true, status: "idle" });

type Listener = (...args: ReadonlyArray<never>) => void;

/** A WebContents as the window watcher sees it. */
const makeContents = (id: number) => {
  const handlers = new Map<string, Listener>();
  return {
    contents: {
      id,
      getURL: () => PAGE,
      on: (event: string, listener: Listener) => handlers.set(event, listener),
    },
    failLoad: (code: number) =>
      (handlers.get("did-fail-load") as unknown as (...args: ReadonlyArray<unknown>) => void)(
        {},
        code,
        "net::ERR_FAILED",
        PAGE,
        true,
      ),
  };
};

const manifestChecks = (site: FakeSite) =>
  site.requests.filter((request) => request.path.endsWith("/manifest")).length;

/** Takes events up to and including the first one `matches` accepts. */
const takeUntil = <A>(queue: Queue.Queue<A>, matches: (item: A) => boolean): Effect.Effect<A> =>
  Queue.take(queue).pipe(Effect.filterOrElse(matches, () => takeUntil(queue, matches)));

/** `FwaiHotUpdates` with Electron and the full updater in memory, on a packaged launch. */
const start = Effect.fn("test.start")(function* (input: {
  readonly site: FakeSite;
  readonly full?: DesktopUpdateState;
  /** A pending first launch of bundle `b1`. */
  readonly pending?: boolean;
  readonly customFrontend?: () => DesktopCustomFrontend.CustomFrontendSource | undefined;
}) {
  const fs = yield* FileSystem.FileSystem;
  yield* TestClock.setTime(DateTime.toEpochMillis(signedAtTime(60)));
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "fwai-hot-updates-" });
  const runtimeDir = `${root}/desktop-runtime`;
  yield* fs.makeDirectory(runtimeDir, { recursive: true });
  const b1 = makeRelease({
    id: "b1",
    createdAt: signedAt(1),
    files: bundleFiles("b1"),
    signer: testChain().desktop,
  });
  const record: HotUpdateRecord =
    input.pending === true
      ? { ...emptyRecord(PACKAGE), pending: { id: "b1", launched: true } }
      : emptyRecord(PACKAGE);
  const startup: FwaiRuntimeBundle.FwaiRuntimeStartup = {
    active:
      input.pending === true && b1.manifest.type === "update"
        ? {
            _tag: "Bundle",
            id: "b1",
            root: `${runtimeDir}/b1`,
            manifest: { format: 1, fingerprint: RUNTIME, version: "1.0.0", commit: "commit-b1" },
            update: b1.manifest,
            pending: true,
          }
        : { _tag: "Builtin", reason: "no active runtime bundle" },
    hotUpdates: { runtimeDir, rootPem: testChain().rootPem, package: PACKAGE, record },
  };

  const full = yield* Ref.make(input.full ?? fullState());
  const fullChanges = yield* PubSub.unbounded<DesktopUpdateState>();
  const setFull = (state: DesktopUpdateState) =>
    Ref.set(full, state).pipe(Effect.andThen(PubSub.publish(fullChanges, state)), Effect.asVoid);
  let webContentsCreated: Listener | undefined;
  let resume: (() => void) | undefined;
  // Milestones of the forked checks and watchers, which run on real file I/O and HTTP bodies.
  const relaunches = yield* Queue.unbounded<string>();
  const states = yield* Queue.unbounded<FwaiDesktopHotUpdateState>();
  const sleeps = yield* Queue.unbounded<Duration.Duration>();
  const renamed = yield* Queue.unbounded<string>();
  const clock = yield* Clock.Clock;

  const services = Layer.mergeAll(
    Layer.succeed(Clock.Clock, {
      ...clock,
      sleep: (duration) =>
        Queue.offer(sleeps, duration).pipe(Effect.andThen(clock.sleep(duration))),
    }),
    Layer.effect(
      FileSystem.FileSystem,
      Effect.map(FileSystem.FileSystem, (files) =>
        FileSystem.FileSystem.of({
          ...files,
          rename: (from, to) =>
            files.rename(from, to).pipe(Effect.tap(() => Queue.offer(renamed, to))),
        }),
      ),
    ),
    Layer.succeed(
      DesktopEnvironment.DesktopEnvironment,
      DesktopEnvironment.DesktopEnvironment.of({
        isDevelopment: false,
        appVersion: "1.0.0",
        serverRoot: `${root}/app`,
      } as DesktopEnvironment.DesktopEnvironment["Service"]),
    ),
    Layer.succeed(
      ElectronWindow.ElectronWindow,
      ElectronWindow.ElectronWindow.of({
        sendAll: (channel: string, state: FwaiDesktopHotUpdateState) =>
          channel === FWAI_HOT_UPDATE_STATE_CHANNEL
            ? Queue.offer(states, state).pipe(Effect.asVoid)
            : Effect.void,
        main: Effect.succeedSome({ webContents: { id: MAIN_CONTENTS_ID } }),
      } as unknown as ElectronWindow.ElectronWindow["Service"]),
    ),
    Layer.succeed(
      ElectronApp.ElectronApp,
      ElectronApp.ElectronApp.of({
        on: (event: string, listener: Listener) =>
          Effect.sync(() => {
            if (event === "web-contents-created") webContentsCreated = listener;
          }),
      } as unknown as ElectronApp.ElectronApp["Service"]),
    ),
    Layer.succeed(
      ElectronPowerMonitor.ElectronPowerMonitor,
      ElectronPowerMonitor.ElectronPowerMonitor.of({
        onSimpleEvent: (event: string, listener: () => void) =>
          Effect.sync(() => {
            if (event === "resume") resume = listener;
          }),
      } as unknown as ElectronPowerMonitor.ElectronPowerMonitor["Service"]),
    ),
    Layer.succeed(
      DesktopUpdates.DesktopUpdates,
      DesktopUpdates.DesktopUpdates.of({
        getState: Ref.get(full),
        subscribe: Effect.gen(function* () {
          const subscription = yield* PubSub.subscribe(fullChanges);
          return { latest: yield* Ref.get(full), changes: Stream.fromSubscription(subscription) };
        }),
      } as unknown as DesktopUpdates.DesktopUpdates["Service"]),
    ),
    Layer.succeed(
      DesktopLifecycle.DesktopLifecycle,
      DesktopLifecycle.DesktopLifecycle.of({
        relaunch: (reason: string) => Queue.offer(relaunches, reason).pipe(Effect.asVoid),
        register: Effect.void,
      }),
    ),
    Layer.succeed(
      FwaiRuntimeBundle.FwaiRuntimeBundle,
      FwaiRuntimeBundle.FwaiRuntimeBundle.of(startup),
    ),
    input.customFrontend === undefined
      ? Layer.empty
      : Layer.succeed(
          DesktopCustomFrontend.DesktopCustomFrontend,
          DesktopCustomFrontend.DesktopCustomFrontend.of({
            current: input.customFrontend,
          } as DesktopCustomFrontend.DesktopCustomFrontend["Service"]),
        ),
    Layer.succeed(DesktopWindow.DesktopWindow, {} as DesktopWindow.DesktopWindow["Service"]),
    Layer.succeed(ElectronTheme.ElectronTheme, {} as ElectronTheme.ElectronTheme["Service"]),
    DesktopState.layer,
    DesktopShutdown.layer,
    fakeSiteLayer(input.site),
  );
  const context = yield* Layer.buildWithScope(
    Layer.provideMerge(FwaiHotUpdates.layerWithoutLifecycle, services),
    yield* Effect.scope,
  );
  const hot = Option.getOrThrow(yield* FwaiHotUpdates.current.pipe(Effect.provideContext(context)));
  const desktopState = yield* DesktopState.DesktopState.pipe(Effect.provideContext(context));
  return {
    hot,
    runtimeDir,
    setFull,
    /** Runs after the record and the active id are written. */
    relaunched: Queue.take(relaunches),
    relaunchCount: Queue.size(relaunches),
    /** A forked check ended. */
    checked: takeUntil(states, (state) => state.status !== "checking"),
    /** A fiber is asleep for `duration`, so `TestClock.adjust` wakes it. */
    slept: (duration: Duration.Duration) =>
      takeUntil(sleeps, (slept) => Duration.equals(slept, duration)),
    recordWritten: takeUntil(renamed, (path) => path.endsWith("/hot-update.json")),
    serverReady: SubscriptionRef.set(desktopState.primaryBackendStartup, { _tag: "Ready" }),
    resume: () => resume?.(),
    created: (contents: ReturnType<typeof makeContents>) =>
      webContentsCreated?.(...([{}, contents.contents] as unknown as ReadonlyArray<never>)),
    record: Effect.map(readRecord(runtimeDir), Option.getOrUndefined),
  };
});

describe("FwaiHotUpdates", () => {
  it.layer(NodeServices.layer)((it) => {
    it.effect("runs the full updater's schedule where that updater has no feed", () =>
      Effect.gen(function* () {
        const site = makeFakeSite();
        const run = yield* start({ site });
        yield* run.setFull(NO_FEED);
        yield* run.slept(STARTUP_DELAY);
        yield* TestClock.adjust(STARTUP_DELAY);
        yield* run.checked;
        assert.strictEqual(manifestChecks(site), 1, "the startup check");
        yield* run.slept(POLL_INTERVAL);
        yield* TestClock.adjust(POLL_INTERVAL);
        yield* run.checked;
        assert.strictEqual(manifestChecks(site), 2, "the hourly check");
        run.resume();
        yield* run.slept(STARTUP_DELAY);
        yield* TestClock.adjust(STARTUP_DELAY);
        yield* run.checked;
        assert.strictEqual(manifestChecks(site), 3, "the check after sleep");
      }).pipe(Effect.scoped),
    );

    it.effect("follows every check of a running full updater and adds no schedule", () =>
      Effect.gen(function* () {
        const site = makeFakeSite();
        const run = yield* start({ site });
        yield* run.setFull(ENABLED);
        yield* run.slept(STARTUP_DELAY);
        yield* TestClock.adjust(STARTUP_DELAY);
        assert.strictEqual(manifestChecks(site), 0);
        // The startup check, then the user's a moment later: both reach hot updates.
        for (const expected of [1, 2]) {
          yield* run.hot.checkAlong(
            Effect.gen(function* () {
              yield* run.setFull(fullState({ enabled: true, status: "checking" }));
              yield* run.checked;
              yield* run.setFull(fullState({ enabled: true, status: "up-to-date" }));
            }),
          );
          assert.strictEqual(manifestChecks(site), expected);
        }
        yield* TestClock.adjust(POLL_INTERVAL);
        assert.strictEqual(manifestChecks(site), 2, "the full updater's own poll drives checks");
      }).pipe(Effect.scoped),
    );

    it.effect("checks when the user asks, also where the full updater cannot check", () =>
      Effect.gen(function* () {
        const site = makeFakeSite();
        const run = yield* start({ site, full: NO_FEED });
        yield* run.hot.checkAlong(Effect.succeed({ checked: false }));
        assert.strictEqual(manifestChecks(site), 1);
      }).pipe(Effect.scoped),
    );

    it.effect("downloads on its own unless the full updater only offers updates", () =>
      Effect.gen(function* () {
        const release = makeRelease({
          id: "u1",
          createdAt: signedAt(1),
          files: bundleFiles("u1"),
          signer: testChain().desktop,
        });
        const staging = makeFakeSite();
        publish(staging, release);
        const noFeed = yield* start({ site: staging, full: NO_FEED });
        yield* noFeed.hot.checkAlong(Effect.void);
        assert.strictEqual((yield* noFeed.hot.state).status, "ready");

        const appImage = makeFakeSite();
        publish(appImage, release);
        const offersOnly = yield* start({
          site: appImage,
          full: fullState({ enabled: false, status: "up-to-date" }),
        });
        yield* offersOnly.hot.checkAlong(Effect.void);
        assert.strictEqual((yield* offersOnly.hot.state).status, "available");
      }).pipe(Effect.scoped),
    );

    it.effect("counts only the main window's own load failures", () =>
      Effect.gen(function* () {
        const run = yield* start({ site: makeFakeSite(), pending: true });
        const syncHost = makeContents(2);
        const main = makeContents(MAIN_CONTENTS_ID);
        run.created(syncHost);
        run.created(main);
        syncHost.failLoad(-2);
        // ERR_ABORTED: a reload during startup replaced the load.
        main.failLoad(-3);
        yield* run.serverReady;
        yield* run.hot.confirmLoaded;
        yield* run.recordWritten;
        assert.strictEqual((yield* run.record)?.confirmed, "b1");
        assert.strictEqual(yield* run.relaunchCount, 0);

        const failing = yield* start({ site: makeFakeSite(), pending: true });
        const window = makeContents(MAIN_CONTENTS_ID);
        failing.created(window);
        window.failLoad(-2);
        assert.strictEqual(yield* failing.relaunched, "hot update rollback");
        assert.deepStrictEqual((yield* failing.record)?.failed, ["b1"]);
      }).pipe(Effect.scoped),
    );

    it.effect("waits for no web client when a saved custom frontend loads after startup", () =>
      Effect.gen(function* () {
        let custom: DesktopCustomFrontend.CustomFrontendSource | undefined;
        const run = yield* start({
          site: makeFakeSite(),
          pending: true,
          customFrontend: () => custom,
        });
        custom = { assetDirectory: "/custom" };
        yield* run.serverReady;
        const first = yield* Effect.raceFirst(
          Effect.as(run.recordWritten, "confirmed"),
          Effect.as(run.slept(UI_CONFIRM_TIMEOUT), "waited for a web client"),
        );
        assert.strictEqual(first, "confirmed");
        assert.strictEqual((yield* run.record)?.confirmed, "b1");
        assert.strictEqual(yield* run.relaunchCount, 0);
      }).pipe(Effect.scoped),
    );
  });
});
