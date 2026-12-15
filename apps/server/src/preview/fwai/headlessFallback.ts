// oxlint-disable effecttsgo/global-timers -- Playwright callbacks run outside the Effect runtime.
import type { PreviewSessionSnapshot } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import type { BrowserContext, CDPSession, Page } from "playwright-core";

import * as DesktopBrowserChannel from "../DesktopBrowserChannel.ts";
import * as PreviewManager from "../Manager.ts";
import * as ServerBrowserPage from "../ServerBrowserPage.ts";
import { BrowserControlInterrupted } from "../SessionControl.ts";

/** How long a viewer waits for a desktop guest's first frame before its tab moves to headless. */
export class DesktopFirstFrameTimeout extends Context.Reference<number>(
  "t3/preview/ServerBrowser/DesktopFirstFrameTimeout",
  { defaultValue: () => 4_000 },
) {}

const DESKTOP_COOKIE_READ_MS = 2_000;

const isServerBrowserOperationError = Schema.is(ServerBrowserPage.ServerBrowserOperationError);

/** Settles with `fallback` if `work` has not settled within `ms`; `work` keeps running. */
const within = <A>(work: Promise<A>, ms: number, fallback: A) =>
  new Promise<A>((resolve) => {
    const timer = setTimeout(() => resolve(fallback), ms);
    void work.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      () => {
        clearTimeout(timer);
        resolve(fallback);
      },
    );
  });

interface CdpCookie {
  readonly name: string;
  readonly value: string;
  readonly domain: string;
  readonly path: string;
  readonly expires: number;
  readonly httpOnly: boolean;
  readonly secure: boolean;
  readonly sameSite?: "Strict" | "Lax" | "None";
  readonly partitionKey?: unknown;
}

const playwrightCookies = (cookies: ReadonlyArray<CdpCookie>) =>
  cookies
    // Playwright takes partition keys in another shape; those cookies stay behind.
    .filter((cookie) => cookie.partitionKey === undefined)
    .map((cookie) => ({
      name: cookie.name,
      value: cookie.value,
      domain: cookie.domain,
      path: cookie.path,
      expires: cookie.expires,
      httpOnly: cookie.httpOnly,
      secure: cookie.secure,
      ...(cookie.sameSite === undefined ? {} : { sameSite: cookie.sameSite }),
    }));
type CarriedCookies = ReturnType<typeof playwrightCookies>;

interface MovableTab {
  readonly threadId: string;
  readonly tabId: string;
  readonly desktop: unknown;
  readonly page: Pick<Page, "url">;
  readonly cdp: Pick<CDPSession, "send">;
  readonly viewers: { readonly size: number };
}

/**
 * A desktop guest only paints while its window is on screen and the session is unlocked.
 * Without frames, viewers and screenshots wait forever, so such a tab moves to headless
 * Chromium for good: it keeps the URL and cookies, and viewers reconnect to it.
 */
export const make = Effect.fn("ServerBrowser.fwaiHeadlessFallback")(function* <
  Tab extends MovableTab,
>(server: {
  readonly tabs: ReadonlyMap<string, Tab>;
  readonly keyOf: (tab: { readonly threadId: string; readonly tabId: string }) => string;
  /** Drops the tab without closing its session; its viewers are told to reconnect. */
  readonly drop: (tab: Tab) => void;
  readonly open: (snapshot: PreviewSessionSnapshot) => Promise<unknown>;
}) {
  const desktopChannel = yield* DesktopBrowserChannel.DesktopBrowserChannel;
  const manager = yield* PreviewManager.PreviewManager;
  const firstFrameMs = yield* DesktopFirstFrameTimeout;
  const runFork = Effect.runForkWith(yield* Effect.context<never>());
  const runPromise = Effect.runPromiseWith(yield* Effect.context<never>());
  /** Cookies a tab brings from the desktop guest it left, for its first headless context. */
  const carriedCookies = new Map<string, CarriedCookies>();
  const movingTabs = new Map<string, Promise<void>>();

  const readDesktopCookies = async (tab: Tab) => {
    const read = tab.cdp
      .send("Network.getAllCookies")
      .then((result) => playwrightCookies(result.cookies as ReadonlyArray<CdpCookie>));
    return within(read, DESKTOP_COOKIE_READ_MS, []);
  };

  const moveToHeadless = (tab: Tab): Promise<void> => {
    const key = server.keyOf(tab);
    const pending = movingTabs.get(key);
    if (pending) return pending;
    if (!tab.desktop || server.tabs.get(key) !== tab) return Promise.resolve();
    const move = async () => {
      const url = tab.page.url();
      carriedCookies.set(key, await readDesktopCookies(tab));
      const snapshot = await runPromise(
        manager.hostHeadless({ threadId: tab.threadId, tabId: tab.tabId }),
      );
      if (server.tabs.get(key) !== tab) return;
      runFork(Effect.logInfo("desktop cannot paint a browser tab; moving it to headless", { key }));
      server.drop(tab);
      const title = snapshot.navStatus._tag === "Idle" ? "" : snapshot.navStatus.title;
      await server.open(
        /^(?:https?|file):/.test(url)
          ? { ...snapshot, navStatus: { _tag: "Loading", url, title } }
          : snapshot,
      );
    };
    const moving = move()
      .catch((cause: unknown) => {
        runFork(Effect.logWarning("could not move a desktop tab to headless", { cause }));
      })
      .finally(() => movingTabs.delete(key));
    movingTabs.set(key, moving);
    return moving;
  };

  // Someone watching a desktop tab would see it freeze; agents move theirs on their next command.
  yield* desktopChannel.paintableChanges.pipe(
    Stream.runForEach((paintable) =>
      Effect.sync(() => {
        if (paintable) return;
        // Each move reads cookies before it changes `tabs`.
        for (const tab of server.tabs.values()) {
          if (tab.desktop && tab.viewers.size > 0) void moveToHeadless(tab);
        }
      }),
    ),
    Effect.forkScoped,
  );

  return {
    moveToHeadless,
    /** Whether the desktop may host a new tab; one it cannot paint is marked headless instead. */
    desktopMayHost: async (snapshot: PreviewSessionSnapshot) => {
      if (!desktopChannel.available || snapshot.serverHost === "headless") return false;
      if (await runPromise(desktopChannel.paintable)) return true;
      // The desktop would otherwise mount a guest for it that nothing reads.
      await runPromise(manager.hostHeadless(snapshot).pipe(Effect.ignore));
      return false;
    },
    /** Gives a new headless context the cookies its tab carried from the desktop. */
    carryCookies: async (
      snapshot: Pick<PreviewSessionSnapshot, "threadId" | "tabId">,
      context: BrowserContext | null,
    ) => {
      const key = server.keyOf(snapshot);
      const carried = carriedCookies.get(key);
      carriedCookies.delete(key);
      if (!context || !carried || carried.length === 0) return;
      await context
        .addCookies(carried)
        .catch((cause: unknown) =>
          runFork(
            Effect.logWarning("could not carry desktop cookies to a headless tab", { cause }),
          ),
        );
    },
    /** True when an agent command must look its tab up again because the tab moved. */
    movedForAgent: async (tab: Tab) => {
      const key = server.keyOf(tab);
      const moving = movingTabs.get(key);
      if (moving) {
        await moving;
        return true;
      }
      if (!tab.desktop || (await runPromise(desktopChannel.paintable))) return false;
      await moveToHeadless(tab);
      // A failed move leaves the desktop tab in place; use it rather than retry forever.
      return server.tabs.get(key) !== tab;
    },
    /** A guest that stopped painting never answers, so its snapshot times out. */
    snapshotFailed:
      (tab: Tab) =>
      (cause: unknown): never => {
        if (
          !tab.desktop ||
          !isServerBrowserOperationError(cause) ||
          cause.tag !== "PreviewAutomationTimeoutError"
        ) {
          throw cause;
        }
        void moveToHeadless(tab);
        throw new BrowserControlInterrupted({
          message:
            "The desktop stopped drawing this tab, so it is moving to a headless browser. Call preview_snapshot again.",
        });
      },
    /** Finds a viewer's tab, moving it to headless first if the desktop cannot paint it. */
    viewerTab: Effect.fn("ServerBrowser.fwaiViewerTab")(function* <E, R>(
      find: Effect.Effect<Tab, E, R>,
    ) {
      const tab = yield* find;
      if (!tab.desktop || (yield* desktopChannel.paintable)) return tab;
      yield* Effect.promise(() => moveToHeadless(tab));
      return yield* find;
    }),
    /** Sends a new viewer its first still; a desktop guest that paints none moves to headless. */
    firstStill: (
      tab: Tab,
      pushStill: (crispRecovery: false) => Promise<void>,
      // The viewer's last pushed frame and its live frame count.
      state: () => readonly [lastFrame: unknown, liveFrames: number],
    ) => {
      const liveAtStart = state()[1];
      const still = () => pushStill(false).then(() => state()[0] !== null);
      return tab.desktop
        ? Effect.promise(async () => {
            const painted = await within(still(), firstFrameMs, false);
            // Its viewers, this one included, reconnect to the headless tab.
            if (!painted && state()[1] === liveAtStart) void moveToHeadless(tab);
          })
        : Effect.asVoid(Effect.forkScoped(Effect.promise(still)));
    },
  };
});
