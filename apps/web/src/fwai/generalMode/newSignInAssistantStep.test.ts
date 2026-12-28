import {
  EnvironmentAuthorizationError,
  type EnvironmentCloudLinkStateResult,
  PersonalAgentError,
  type ServerProvider,
} from "@t3tools/contracts";
import { EnvironmentRpcUnavailableError } from "@t3tools/client-runtime/rpc";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import * as RpcClientError from "effect/rpc/RpcClientError";
import * as Socket from "effect/socket/Socket";
import { describe, expect, it } from "vite-plus/test";

import {
  agentModelSelections,
  automaticProviders,
  gatewayProgress,
  isUnanswered,
  linkProgress,
  newSignInAssistantStep,
  providerStanding,
} from "./newSignInAssistantStep";

const provider = (driver: string, change: Partial<ServerProvider> = {}) =>
  ({
    instanceId: driver,
    driver,
    enabled: true,
    installed: true,
    status: "ready",
    auth: { status: "authenticated" },
    models: [{ slug: "first" }, { slug: "best", isDefault: true }],
    ...change,
  }) as unknown as ServerProvider;
const claude = (change?: Partial<ServerProvider>) => provider("claudeAgent", change);

describe("newSignInAssistantStep", () => {
  const ready = {
    standing: "neverOn",
    wasAsked: false,
    modeChosen: true,
    othersSettled: true,
    denied: false,
    canTurnOn: true,
    gateway: "on",
    link: "linked",
    hasProvider: true,
  } as const;

  it.each([
    ["everything ready", {}, "turnOn"],
    ["it on, turned off before, or a relay too old to say", { standing: "settled" }, "never"],
    ["no answer from the relay yet", { standing: "unknown" }, "wait"],
    ["requests from the time it had one", { wasAsked: true }, "never"],
    ["another computer still connecting", { othersSettled: false }, "wait"],
    // The mode reads as general until the saved settings load and first run is over.
    ["no mode chosen yet", { modeChosen: false }, "wait"],
    ["someone else's environment", { denied: true }, "never"],
    ["the connection down", { canTurnOn: false }, "wait"],
    ["the Gateway still turning on", { gateway: "coming" }, "wait"],
    ["the Gateway off, on the owner's own plan", { gateway: "off" }, "turnOn"],
    ["a link on its way", { link: "coming" }, "wait"],
    ["no link to come", { link: "never", gateway: "coming" }, "never"],
    ["no provider yet", { gateway: "off", hasProvider: false }, "noProvider"],
    ["the providers still loading", { hasProvider: null }, "wait"],
  ] as const)("with %s", (_label, change, expected) => {
    expect(newSignInAssistantStep({ ...ready, ...change })).toBe(expected);
  });
});

describe("gatewayProgress", () => {
  const connected = { status: "connected", username: "alice" } as const;
  const on = {
    denied: false,
    turningOn: false,
    state: connected,
    routing: true,
    username: "alice",
  };
  it.each([
    ["connected and routing", {}, "on"],
    ["its step not over", { turningOn: true, state: { status: "signed-out" } }, "coming"],
    ["no state yet", { state: null }, "coming"],
    ["ended without a session", { state: { status: "signed-out" } }, "off"],
    ["failed", { state: { status: "error", message: "expired" } }, "off"],
    ["routing turned off", { routing: false }, "off"],
    ["another account's session", { username: "bob" }, "otherAccount"],
    ["not this session's to manage", { denied: true, turningOn: true, state: null }, "off"],
  ] as const)("%s", (_label, change, expected) => {
    expect(gatewayProgress({ ...on, ...change })).toBe(expected);
  });
});

describe("linkProgress", () => {
  const link: EnvironmentCloudLinkStateResult = {
    linked: true,
    cloudUserId: "alice",
    relayUrl: null,
    relayIssuer: null,
    publishAgentActivity: true,
  };
  const unlinked = { ...link, linked: false, cloudUserId: null };
  it.each([
    ["linked", link, true, "linked"],
    ["left by another account", { ...link, cloudUserId: "bob" }, true, "never"],
    ["revoked", { ...link, linkRevoked: true }, true, "never"],
    ["still loading", null, false, "coming"],
    ["linked by the desktop app soon", unlinked, true, "coming"],
    ["opted out, or a browser", unlinked, false, "never"],
  ] as const)("%s", (_label, state, linksItself, expected) => {
    expect(linkProgress({ link: state, accountId: "alice", linksItself })).toBe(expected);
  });
});

const NOT_ROUTED = { claude: false, codex: false };

it.each([
  ["a provider that cannot be held to reading", [provider("cursor"), provider("kiro")], false],
  ["not installed", [claude({ installed: false, status: "error" })], false],
  ["turned off", [claude({ enabled: false, status: "disabled" })], false],
  // The environment checks these again when asked.
  ["not looked for yet", [claude({ installed: false, status: "warning" })], true],
  ["signed out", [claude({ status: "error" })], true],
  ["signed in", [claude()], true],
  ["only Codex", [provider("codex")], true],
] as const)("automaticProviders: %s", (_label, providers, mayRun) => {
  expect(automaticProviders(providers, "off", NOT_ROUTED).length > 0).toBe(mayRun);
});

it("leaves out a provider that would run on another account's plan", () => {
  const drivers = (routes: { claude: boolean; codex: boolean }) =>
    automaticProviders([claude(), provider("codex")], "otherAccount", routes).map((p) => p.driver);
  expect(drivers({ claude: true, codex: false })).toEqual(["codex"]);
  expect(drivers({ claude: true, codex: true })).toEqual([]);
  expect(drivers(NOT_ROUTED)).toEqual(["claudeAgent", "codex"]);
});

it("providerStanding changes when one is signed in or added, not with each check", () => {
  const signedOut = claude({ status: "error", auth: { status: "unauthenticated" } });
  const before = providerStanding([signedOut]);
  expect(providerStanding([])).toBeNull();
  expect(providerStanding([{ ...signedOut, checkedAt: "later" } as ServerProvider])).toBe(before);
  expect(providerStanding([claude()])).not.toBe(before);
  expect(providerStanding([signedOut, provider("codex")])).not.toBe(before);
});

it("offers Claude first, also one still being looked for, then Codex, each on its default", () => {
  const pending = claude({
    instanceId: "claude2" as never,
    installed: false,
    status: "warning",
    models: [{ slug: "claude-opus-5" }, { slug: "claude-opus-5-6" }] as never,
  });
  const codex = provider("codex", {
    models: [{ slug: "gpt-9-x" }, { slug: "gpt-6.1-sol" }] as never,
  });
  expect(agentModelSelections([codex, pending, claude()])).toEqual([
    { instanceId: "claudeAgent", model: "best" },
    { instanceId: "claude2", model: "claude-opus-5-6" },
    { instanceId: "codex", model: "gpt-6.1-sol" },
  ]);
});

describe("isUnanswered", () => {
  const rpcError = (reason: RpcClientError.RpcClientError["reason"]) =>
    Cause.fail(new RpcClientError.RpcClientError({ reason }));
  it.each([
    [
      "the relay out of reach",
      Cause.fail(new PersonalAgentError({ reason: "relay_unavailable" })),
      true,
    ],
    [
      "the environment out of reach",
      Cause.fail(new EnvironmentRpcUnavailableError({ environmentId: "e", message: "gone" })),
      true,
    ],
    ["a lost socket", rpcError(new Socket.SocketReadError({ cause: "closed" })), true],
    ["a closed session", Cause.interrupt(), true],
    ["a refusal", Cause.fail(new PersonalAgentError({ reason: "failed" })), false],
    [
      "a missing permission",
      Cause.fail(
        new EnvironmentAuthorizationError({ message: "no", requiredScope: "access:write" }),
      ),
      false,
    ],
    ["a server too old to know it", Cause.die("Unknown request tag: personalAgent.x"), false],
  ] as ReadonlyArray<[string, Cause.Cause<unknown>, boolean]>)("%s", (_label, cause, expected) => {
    expect(isUnanswered(AsyncResult.failure(cause))).toBe(expected);
  });
});
