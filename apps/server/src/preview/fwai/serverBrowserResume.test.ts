import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  PreviewTabId,
  ProviderInstanceId,
  ThreadId,
  type PreviewAutomationStatus,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import { chromium, type Browser, type BrowserContext } from "playwright-core";
import { vi } from "vite-plus/test";

import * as ServerConfig from "../../config.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as Broker from "../../mcp/PreviewAutomationBroker.ts";
import * as VaultService from "../../vault/VaultService.ts";
import * as DesktopChannel from "../DesktopBrowserChannel.ts";
import * as Manager from "../Manager.ts";
import * as PreviewAgentActivity from "../PreviewAgentActivity.ts";
import * as PreviewBrowser from "../PreviewBrowser.ts";
import * as ServerBrowser from "../ServerBrowser.ts";

// The resume hooks in ServerBrowser.ts, driven through the real service and headless Chromium.
vi.mock("../ServerBrowserContexts.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../ServerBrowserContexts.ts")>()),
  // Playwright's own headless shell, which tests have, instead of the preview browser install.
  ServerBrowserContexts: class {
    private browser: Promise<Browser> | undefined;
    private readonly contexts = new Map<string, Promise<BrowserContext>>();
    private launched() {
      this.browser ??= chromium.launch({ headless: true });
      return this.browser;
    }
    contextFor(profileId: string, isolationKey?: string) {
      const key = JSON.stringify([profileId, isolationKey ?? null]);
      const context =
        this.contexts.get(key) ??
        this.launched().then((browser) =>
          browser.newContext({ viewport: { width: 1280, height: 800 } }),
        );
      this.contexts.set(key, context);
      return context;
    }
    async scratchPage() {
      return (await this.contextFor("scratch")).newPage();
    }
    async clearProfile() {}
    async connectDesktopPage(): Promise<never> {
      throw new Error("No desktop in this test.");
    }
    async close() {
      await (await this.browser)?.close();
    }
  },
}));

const thread = {
  threadId: ThreadId.make("resume-test-thread"),
  providerSessionId: "agent-a",
  providerInstanceId: ProviderInstanceId.make("codex"),
};
const scope = {
  environmentId: EnvironmentId.make("resume-test-environment"),
  thread,
  client: undefined,
  requestNamespace: "resume-test",
  capabilities: new Set(["preview"] as const),
  issuedAt: 1,
};
const layer = ServerBrowser.layer.pipe(
  Layer.provideMerge(
    Layer.mergeAll(
      Broker.layer,
      Manager.layer,
      DesktopChannel.layer,
      PreviewAgentActivity.layer,
      Layer.succeed(ServerEnvironment.ServerEnvironment, {
        getEnvironmentId: Effect.succeed(scope.environmentId),
        getDescriptor: Effect.die("unused descriptor"),
      }),
      Layer.succeed(
        PreviewBrowser.PreviewBrowser,
        PreviewBrowser.PreviewBrowser.of({
          executable: Effect.die("Contexts come from Playwright's headless shell."),
          installed: Effect.succeedNone,
        }),
      ),
      Layer.mock(VaultService.VaultService)({}),
    ),
  ),
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-fwai-resume-" })),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

const agentTab = Effect.gen(function* () {
  const browser = yield* ServerBrowser.ServerBrowser;
  const broker = yield* Broker.PreviewAutomationBroker;
  // The server browser registers as the automation host on a forked fiber.
  yield* Effect.yieldNow;
  const opened = yield* broker.invoke<PreviewAutomationStatus>({
    scope,
    operation: "open",
    input: { reuseExistingTab: false, show: false },
  });
  const tabId = PreviewTabId.make(opened.tabId!);
  const phone = {
    threadId: thread.threadId,
    tabId,
    canOperate: true,
    maxWidth: 860,
    maxHeight: 1570,
    quality: 70,
    resumeKey: "phone-session:phone-1234",
  };
  const controlOf = (viewer: ServerBrowser.ServerBrowserViewer) =>
    Queue.takeAll(viewer.output).pipe(
      Effect.map((outputs) => outputs.filter((output) => output._tag === "control").at(-1)),
    );
  /** The phone takes control of the agent's tab, then its connection drops. */
  const phoneDrops = Effect.gen(function* () {
    const connection = yield* Scope.fork(yield* Effect.scope);
    const first = yield* browser.attachViewer(phone).pipe(Scope.provide(connection));
    expect(yield* controlOf(first)).toMatchObject({ controller: "agent" });
    yield* first.input({ type: "takeControl" });
    expect(yield* controlOf(first)).toMatchObject({ controller: "you" });
    yield* Scope.close(connection, Exit.void);
  });
  return { browser, broker, tabId, phone, controlOf, phoneDrops };
});

it.live("a reconnecting viewer takes back its control of an agent's tab; a reader cannot", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { browser, phone, controlOf, phoneDrops } = yield* agentTab;
      yield* phoneDrops;

      const reader = yield* browser.attachViewer({ ...phone, canOperate: false });
      expect(yield* controlOf(reader)).toMatchObject({ controller: "agent" });
      const second = yield* browser.attachViewer(phone);
      expect(yield* controlOf(second)).toMatchObject({ controller: "you" });
    }),
  ).pipe(Effect.provide(layer)),
);

it.live("an agent reopening a tab whose control is held meets the viewer that took it back", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { browser, broker, tabId, phone, controlOf, phoneDrops } = yield* agentTab;
      yield* phoneDrops;

      const reopen = yield* broker
        .invoke<PreviewAutomationStatus>({
          scope,
          tabId,
          operation: "open",
          input: { url: "http://127.0.0.1:9/" },
        })
        .pipe(Effect.flip, Effect.forkChild);
      const second = yield* browser.attachViewer(phone);
      expect(yield* Fiber.join(reopen)).toMatchObject({ reason: "humanControl" });
      expect(yield* controlOf(second)).toMatchObject({ controller: "you" });
      const status = yield* broker.invoke<PreviewAutomationStatus>({
        scope,
        tabId,
        operation: "status",
        input: {},
      });
      // It never navigated away from the blank page.
      expect(status.url).toBeNull();
    }),
  ).pipe(Effect.provide(layer)),
);
