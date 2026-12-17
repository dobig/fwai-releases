// fwai: on Windows and Linux the app keeps running in the tray after its last window closes, so
// sync and commands from the cloud environment carry on. macOS is unchanged.
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as SynchronizedRef from "effect/SynchronizedRef";
import { syncHoldNotificationId, type FwaiSyncHeldBinding } from "@t3tools/contracts";
import * as Electron from "electron";
import { msg } from "gt-i18n";

import * as DesktopAssets from "../../app/DesktopAssets.ts";
import * as DesktopEnvironment from "../../app/DesktopEnvironment.ts";
import { makeComponentLogger } from "../../app/DesktopObservability.ts";
import * as DesktopState from "../../app/DesktopState.ts";
import * as ElectronApp from "../../electron/ElectronApp.ts";
import * as ElectronWindow from "../../electron/ElectronWindow.ts";
import { m, onLocaleChange } from "../../i18n/messages.ts";
import * as DesktopIpc from "../../ipc/DesktopIpc.ts";
import * as DesktopWindow from "../../window/DesktopWindow.ts";
import { currentSyncHolds, onSyncHoldsChanged } from "../sync/syncHolds.ts";
import * as Channels from "./channels.ts";
import { FwaiTray } from "./FwaiTrayService.ts";
import { detectLinuxTraySupport } from "./linuxTraySupport.ts";
import {
  decideOnLastWindowClosed,
  type FwaiTrayCloseNotice,
  type FwaiTrayPreferences,
  type FwaiTraySupport,
} from "./trayDecision.ts";
import {
  FWAI_TRAY_PREFERENCES_FILE,
  readTrayPreferences,
  writeTrayPreferences,
} from "./trayPreferences.ts";

const { logInfo, logWarning } = makeComponentLogger("fwai-tray");

const NotificationsRequest = Schema.NullOr(Schema.Struct({ itemId: Schema.NullOr(Schema.String) }));

const WindowCloseBehavior = Schema.Struct({
  supported: Schema.Boolean,
  quitOnWindowClose: Schema.Boolean,
});

const make = Effect.gen(function* () {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const assets = yield* DesktopAssets.DesktopAssets;
  const desktopWindow = yield* DesktopWindow.DesktopWindow;
  const desktopState = yield* DesktopState.DesktopState;
  const electronApp = yield* ElectronApp.ElectronApp;
  const ipc = yield* DesktopIpc.DesktopIpc;
  const electronWindow = yield* ElectronWindow.ElectronWindow;
  const fileContext = yield* Effect.context<FileSystem.FileSystem | Path.Path>();
  const runFork = Effect.runForkWith(yield* Effect.context<never>());
  const supported = environment.platform === "win32" || environment.platform === "linux";
  const appName = environment.displayName;
  const preferencesPath = environment.path.join(
    environment.path.dirname(environment.desktopSettingsPath),
    FWAI_TRAY_PREFERENCES_FILE,
  );
  const preferences = yield* SynchronizedRef.make(
    yield* readTrayPreferences(preferencesPath).pipe(Effect.provideContext(fileContext)),
  );
  const savePreferences = (update: (current: FwaiTrayPreferences) => FwaiTrayPreferences) =>
    SynchronizedRef.modifyEffect(preferences, (current) => {
      const next = update(current);
      return writeTrayPreferences(preferencesPath, next).pipe(
        Effect.provideContext(fileContext),
        Effect.catchCause((cause) => logWarning("could not save tray preferences", { cause })),
        Effect.as([undefined, next] as const),
      );
    });

  let tray: Electron.Tray | null = null;
  // Held until shown: Windows drops a notification whose object was collected.
  let notification: Electron.Notification | null = null;
  let rebuildsOnLocaleChange = false;

  const reopen = supported
    ? desktopWindow.revealOrCreateMain.pipe(
        Effect.asVoid,
        Effect.catchCause((cause) => logWarning("could not reopen the main window", { cause })),
        Effect.withSpan("fwai.tray.reopen"),
      )
    : Effect.void;

  // The notification center a notification or the tray asked for; a window takes it once.
  let notificationsRequest: { readonly itemId: string | null } | null = null;
  const openNotifications = (itemId: string | null) => {
    notificationsRequest = { itemId };
    runFork(
      desktopWindow.revealOrCreateMain.pipe(
        Effect.andThen(electronWindow.sendAll(Channels.FWAI_TRAY_OPEN_NOTIFICATIONS_CHANNEL)),
        Effect.catchCause((cause) =>
          logWarning("could not open the notification center", { cause }),
        ),
      ),
    );
  };
  const holdLabel = (hold: FwaiSyncHeldBinding) =>
    m(
      msg`${{ name: hold.name }}: ${{ deletions: hold.deletions }} files deleted at once, sync paused`,
    );
  const holdMenuItems = (): Array<Electron.MenuItemConstructorOptions> =>
    currentSyncHolds().map((hold) => ({
      label: holdLabel(hold),
      click: () => openNotifications(syncHoldNotificationId(hold)),
    }));

  const buildMenu = () => {
    const holds = holdMenuItems();
    return Electron.Menu.buildFromTemplate([
      ...holds,
      ...(holds.length > 0 ? [{ type: "separator" as const }] : []),
      {
        label: m(msg({ context: "tray menu, shows the app window" })`Open ${{ appName }}`),
        click: () => runFork(reopen),
      },
      { type: "separator" },
      {
        label: m(msg`Quit ${{ appName }}`),
        click: () => runFork(electronApp.quit),
      },
    ]);
  };

  const iconImage = Effect.gen(function* () {
    const paths = yield* assets.iconPaths;
    const iconPath = environment.platform === "win32" ? paths.ico : paths.png;
    if (Option.isNone(iconPath)) return null;
    const image = Electron.nativeImage.createFromPath(iconPath.value);
    if (image.isEmpty()) return null;
    // Linux panels scale the image themselves but choke on the 1024 px source.
    return environment.platform === "linux" ? image.resize({ width: 64, height: 64 }) : image;
  });

  const ensureTray = Effect.gen(function* () {
    if (tray !== null) return;
    const image = yield* iconImage;
    if (image === null) {
      yield* logWarning("no tray icon image found; running without a tray icon");
      return;
    }
    const created = new Electron.Tray(image);
    created.setToolTip(appName);
    created.setContextMenu(buildMenu());
    // Windows opens the app on a click; Linux StatusNotifier hosts show the menu instead.
    if (environment.platform === "win32") created.on("click", () => runFork(reopen));
    tray = created;
    if (!rebuildsOnLocaleChange) {
      rebuildsOnLocaleChange = true;
      onLocaleChange(() => tray?.setContextMenu(buildMenu()));
    }
    yield* logInfo("tray icon shown");
  });

  const destroyNow = () => {
    const current = tray;
    tray = null;
    if (current !== null && !current.isDestroyed()) current.destroy();
  };
  const destroy = Effect.sync(destroyNow);

  const noticeText = (notice: FwaiTrayCloseNotice) =>
    notice === "in-tray"
      ? m(msg`${{ appName }} is still running in the background. You can quit it from the tray.`)
      : notice === "no-tray-running"
        ? m(
            msg`${{ appName }} is still running in the background. This desktop has no tray icon area, so open ${{ appName }} again to show its window.`,
          )
        : m(msg`Closing the window stops sync and local commands.`);

  const showNotice = (notice: FwaiTrayCloseNotice) =>
    Effect.sync(() => {
      if (!Electron.Notification.isSupported()) return;
      const shown = new Electron.Notification({ title: appName, body: noticeText(notice) });
      notification = shown;
      shown.once("close", () => {
        if (notification === shown) notification = null;
      });
      shown.show();
    });

  const traySupport: Effect.Effect<FwaiTraySupport> =
    environment.platform === "linux"
      ? Effect.promise(detectLinuxTraySupport)
      : Effect.succeed("available");

  const keepRunningAfterLastWindow = Effect.gen(function* () {
    if (!supported || (yield* Ref.get(desktopState.quitting))) return false;
    const support = yield* traySupport;
    const decision = decideOnLastWindowClosed({
      preferences: yield* SynchronizedRef.get(preferences),
      traySupport: support,
    });
    yield* Effect.annotateCurrentSpan({ traySupport: support, ...decision });
    if (decision.notice !== null) {
      const notice = decision.notice;
      yield* savePreferences((current) => ({ ...current, closeNoticeShown: true }));
      yield* showNotice(notice).pipe(
        Effect.catchCause((cause) => logWarning("could not show the close notice", { cause })),
      );
    }
    if (decision.showTray) {
      yield* ensureTray.pipe(
        Effect.catchCause((cause) => logWarning("could not show the tray icon", { cause })),
      );
    }
    return !decision.quit;
  }).pipe(Effect.withSpan("fwai.tray.keepRunningAfterLastWindow"));

  if (supported) {
    yield* Effect.addFinalizer(() => destroy);
    // Every quit passes before-quit, including the tray's own Quit.
    yield* electronApp.on("before-quit", () => runFork(destroy));
    // Synchronous: the updater quits as soon as its listeners return.
    yield* electronApp.onBeforeQuitForUpdate(() => {
      destroyNow();
    });
  }

  yield* ipc.handle(
    DesktopIpc.makeIpcMethod({
      channel: Channels.FWAI_TRAY_GET_WINDOW_CLOSE_BEHAVIOR_CHANNEL,
      payload: Schema.Void,
      result: WindowCloseBehavior,
      handler: () =>
        SynchronizedRef.get(preferences).pipe(
          Effect.map((current) => ({
            supported,
            quitOnWindowClose: current.quitOnWindowClose,
          })),
        ),
    }),
  );
  yield* ipc.handle(
    DesktopIpc.makeIpcMethod({
      channel: Channels.FWAI_TRAY_SET_QUIT_ON_WINDOW_CLOSE_CHANNEL,
      payload: Schema.Struct({ quitOnWindowClose: Schema.Boolean }),
      result: Schema.Void,
      handler: ({ quitOnWindowClose }) =>
        savePreferences((current) => ({ ...current, quitOnWindowClose })),
    }),
  );

  // Held notifications are kept until closed: Windows drops one whose object was collected.
  const holdNotifications = new Set<Electron.Notification>();
  const notifyHold = (hold: FwaiSyncHeldBinding) => {
    if (!Electron.Notification.isSupported()) return;
    const shown = new Electron.Notification({
      title: holdLabel(hold),
      body: m(msg`Sync waits until you delete them in the cloud too or bring them back.`),
    });
    holdNotifications.add(shown);
    shown.once("click", () => openNotifications(syncHoldNotificationId(hold)));
    shown.once("close", () => holdNotifications.delete(shown));
    shown.show();
  };
  const showHolds = () => {
    tray?.setContextMenu(buildMenu());
    // macOS has no tray here; the Dock menu reaches the holds while every window is closed.
    if (environment.platform === "darwin") {
      Electron.app.dock?.setMenu(Electron.Menu.buildFromTemplate(holdMenuItems()));
    }
  };
  const stopHolds = onSyncHoldsChanged((fresh) => {
    for (const hold of fresh) notifyHold(hold);
    showHolds();
  });
  yield* Effect.addFinalizer(() => Effect.sync(stopHolds));
  onLocaleChange(showHolds);

  yield* ipc.handle(
    DesktopIpc.makeIpcMethod({
      channel: Channels.FWAI_TRAY_TAKE_NOTIFICATIONS_REQUEST_CHANNEL,
      payload: Schema.Void,
      result: NotificationsRequest,
      handler: () =>
        Effect.sync(() => {
          const request = notificationsRequest;
          notificationsRequest = null;
          return request;
        }),
    }),
  );

  return FwaiTray.of({ keepRunningAfterLastWindow, reopen, destroy });
});

export const layer = Layer.effect(FwaiTray, make);
