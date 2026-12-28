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
  progressAfter,
  readAutomaticAssistant,
  reportAutomaticAssistant,
} from "./automaticAssistantProgress";
import { clearNewSignIn, recordAssistantByHand, recordNewSignIn } from "./generalModeSignIn";
import { newSignInAssistantStep } from "./newSignInAssistantStep";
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
    standing: "neverOn" as "neverOn" | "settled",
    others: "neverOn" as "neverOn" | "wasOn" | "unseen",
    /** What an agent that was on here before left. */
    before: {} as Partial<PersonalAgentState>,
    enabled: 0,
    opened: [] as Array<string | null>,
    /** Already on when asked, as after another window turned it on. */
    wasOn: false,
    /** False once the component that asks is gone, as after a sign-out. */
    mounted: true,
    /** Runs while the environment reads its state. */
    during: () => {},
    settle: () =>
      settleNewSignInAssistant({
        accountId: "ada",
        isCurrent: () => app.mounted,
        readStep: () =>
          newSignInAssistantStep({
            standing: app.standing,
            wasAsked: false,
            modeChosen: true,
            othersSettled: true,
            denied: false,
            canTurnOn: true,
            gateway: "off",
            link: "linked",
            hasProvider: app.providers.length > 0,
          }),
        readProviders: () => app.providers,
        getState: async () => {
          app.during();
          return AsyncResult.success({
            enabled: app.wasOn,
            threadId: null,
            providerInstanceId: null,
            modelSelection: null,
            permissions: EMPTY_PERSONAL_AGENT_PERMISSIONS,
            asksBeforeHandling: true,
            ...app.before,
          } as unknown as PersonalAgentState);
        },
        askOthers: async () => app.others,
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

it("turns on once a provider is installed and signed in later, and only then", async () => {
  const app = startEnvironment();
  expect(await app.settle()).toBe("noProvider");
  app.providers = [claude("error")];
  expect(await app.settle()).toBe("noProvider");
  expect(app.enabled).toBe(0);
  app.providers = [claude("ready")];
  expect(await app.settle()).toBe("on");
  expect(app.enabled).toBe(1);
});

it.each([
  ["the owner used its controls", () => recordAssistantByHand("ada")],
  [
    "it was turned on or off elsewhere",
    (app: ReturnType<typeof startEnvironment>) => void (app.standing = "settled"),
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
    expect(app.enabled).toBe(0);
  }
});

it("needs no new sign-in", async () => {
  clearNewSignIn();
  const app = startEnvironment();
  app.providers = [claude("ready")];
  expect(await app.settle()).toBe("on");
});

it.each([
  ["its conversation is still here", { before: { threadId: "old" as never } }, "wasOn"],
  ["its provider is still saved here", { before: { providerInstanceId: "c" as never } }, "wasOn"],
  ["another computer had it", { others: "wasOn" }, "wasOn"],
  [
    "the environment is too old to ask before a request",
    { before: { asksBeforeHandling: false } },
    "over",
  ],
  ["another computer cannot be asked", { others: "unseen" }, "unseen"],
] as const)("stays off when %s, with a Claude or without", async (_label, change, outcome) => {
  for (const providers of [[claude("ready")], []]) {
    const app = Object.assign(startEnvironment(), change, { providers });
    expect(await app.settle()).toBe(outcome);
    expect(app.enabled).toBe(0);
  }
});

it("turns on once the computer that was away is seen", async () => {
  const app = startEnvironment();
  app.providers = [claude("ready")];
  app.others = "unseen";
  await app.settle();
  app.others = "neverOn";
  expect(await app.settle()).toBe("on");
});

it("stays off for good once a computer said it was on, also when that one is gone", async () => {
  const app = startEnvironment();
  app.providers = [claude("ready")];
  app.others = "wasOn";
  expect(await app.settle()).toBe("wasOn");
  for (const others of ["unseen", "neverOn"] as const) {
    app.others = others;
    const outcome = await app.settle();
    reportAutomaticAssistant("ada", progressAfter(outcome));
    expect([outcome, readAutomaticAssistant("ada"), app.enabled]).toEqual(["wasOn", "wasOn", 0]);
  }
});

it("may turn on again after the owner's next sign-in", async () => {
  recordAssistantByHand("ada");
  const app = startEnvironment();
  app.providers = [claude("ready")];
  expect(await app.settle()).toBe("over");
  recordNewSignIn("ada");
  expect(await app.settle()).toBe("on");
});

it("does not act once the sign-in it began for is gone", async () => {
  const app = startEnvironment();
  app.providers = [claude("ready")];
  app.during = () => {
    clearNewSignIn();
    app.mounted = false;
    recordNewSignIn("ada");
  };
  expect(await app.settle()).toBe("unanswered");
  expect(app.enabled).toBe(0);
});

it("says it turned the assistant on only when it did, for the sign-in it began with", async () => {
  const app = startEnvironment();
  app.providers = [claude("error")];
  await app.settle();
  expect(app.opened).toEqual([]);
  app.providers = [claude("ready")];
  await app.settle();
  app.wasOn = true;
  await app.settle();
  expect(app.opened).toEqual(["assistant"]);

  recordNewSignIn("ada");
  const already = startEnvironment();
  already.providers = [claude("ready")];
  already.wasOn = true;
  await already.settle();
  expect(already.opened).toEqual([]);
});
