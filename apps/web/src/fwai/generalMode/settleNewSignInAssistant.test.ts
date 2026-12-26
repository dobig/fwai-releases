import {
  EMPTY_PERSONAL_AGENT_PERMISSIONS,
  PersonalAgentError,
  type PersonalAgentState,
  type ServerProvider,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import {
  clearNewSignIn,
  finishNewSignIn,
  readNewSignInPending,
  recordNewSignIn,
} from "./generalModeSignIn";
import { claudeStanding, newSignInAssistantStep } from "./newSignInAssistantStep";
import { settleNewSignInAssistant } from "./settleNewSignInAssistant";

beforeEach(() => {
  const stored = new Map<string, string>();
  const localStorage = {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => void stored.set(key, value),
    removeItem: (key: string) => void stored.delete(key),
  };
  vi.stubGlobal("window", { localStorage });
  recordNewSignIn("ada");
});
afterEach(() => vi.unstubAllGlobals());

const claude = (status: "ready" | "error") =>
  ({
    instanceId: "claudeAgent",
    driver: "claudeAgent",
    enabled: true,
    installed: true,
    status,
    auth: { status: status === "ready" ? "authenticated" : "unauthenticated" },
    models: [{ slug: "best", isDefault: true }],
  }) as unknown as ServerProvider;

/** An environment that, like the real one, refuses a turn-on while no Claude can run. */
function startEnvironment() {
  const app = {
    providers: [] as ReadonlyArray<ServerProvider>,
    mode: "general" as "general" | "professional",
    enabled: 0,
    opened: [] as Array<string | null>,
    /** Already on when asked, as after another window turned it on. */
    wasOn: false,
    /** False once the component that asks is gone, as after a sign-out. */
    mounted: true,
    /** Runs while the environment reads its state. */
    during: () => {},
    pending: () => readNewSignInPending("assistant", "ada"),
    settle: () =>
      settleNewSignInAssistant({
        accountId: "ada",
        isCurrent: () => app.mounted,
        readStep: () =>
          newSignInAssistantStep({
            mode: app.mode,
            denied: false,
            canTurnOn: true,
            gateway: "off",
            routesClaude: false,
            link: "linked",
            hasClaude: claudeStanding(app.providers) !== null,
          }),
        readProviders: () => app.providers,
        getState: async () => {
          app.during();
          return AsyncResult.success({
            enabled: app.wasOn,
            providerInstanceId: null,
            modelSelection: null,
            permissions: EMPTY_PERSONAL_AGENT_PERMISSIONS,
          } as unknown as PersonalAgentState);
        },
        enable: async () => {
          if (!app.providers.some((provider) => provider.status === "ready")) {
            return AsyncResult.failure(Cause.fail(new PersonalAgentError({ reason: "invalid" })));
          }
          app.enabled += 1;
          return AsyncResult.success({
            enabled: true,
            threadId: "assistant",
          } as unknown as PersonalAgentState);
        },
        onTurnedOn: ({ threadId }) => void app.opened.push(threadId),
      }),
  };
  return app;
}

it("turns on once a Claude is installed and signed in later, and only then", async () => {
  const app = startEnvironment();
  expect(await app.settle()).toBe("unanswered");
  app.providers = [claude("error")];
  expect(await app.settle()).toBe("noClaude");
  expect([app.pending(), app.enabled]).toEqual([true, 0]);
  app.providers = [claude("ready")];
  expect(await app.settle()).toBe("over");
  expect([app.pending(), app.enabled]).toEqual([false, 1]);
  await app.settle();
  expect(app.enabled).toBe(1);
});

it.each([
  ["the owner used its controls", () => finishNewSignIn("assistant", "ada")],
  ["the account signed out", () => clearNewSignIn()],
  ["another account signed in", () => recordNewSignIn("grace")],
  [
    "professional mode was switched on",
    (app: ReturnType<typeof startEnvironment>) => void (app.mode = "professional"),
  ],
] as const)("stays off when %s before or while it asks", async (_label, act) => {
  for (const when of ["before", "during"] as const) {
    recordNewSignIn("ada");
    const app = startEnvironment();
    await app.settle();
    app.providers = [claude("ready")];
    if (when === "before") act(app);
    else app.during = () => act(app);
    await app.settle();
    expect([app.enabled, app.pending()]).toEqual([0, false]);
  }
});

it("leaves the step to a later sign-in of the same account", async () => {
  const app = startEnvironment();
  app.providers = [claude("ready")];
  app.during = () => {
    clearNewSignIn();
    app.mounted = false;
    recordNewSignIn("ada");
  };
  expect(await app.settle()).toBe("unanswered");
  expect([app.enabled, app.pending()]).toEqual([0, true]);
});

it("says it turned the assistant on only when it did, for the sign-in it began with", async () => {
  const app = startEnvironment();
  app.providers = [claude("error")];
  await app.settle();
  expect(app.opened).toEqual([]);
  app.providers = [claude("ready")];
  await app.settle();
  await app.settle();
  expect(app.opened).toEqual(["assistant"]);

  recordNewSignIn("ada");
  const already = startEnvironment();
  already.providers = [claude("ready")];
  already.wasOn = true;
  await already.settle();
  expect(already.opened).toEqual([]);
});
