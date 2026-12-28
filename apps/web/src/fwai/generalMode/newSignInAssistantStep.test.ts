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
  claudeModelSelections,
  claudeStanding,
  gatewayProgress,
  isUnanswered,
  linkProgress,
  newSignInAssistantStep,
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
    mode: "general",
    denied: false,
    canTurnOn: true,
    gateway: "on",
    routesClaude: true,
    link: "linked",
    hasClaude: true,
  } as const;

  it.each([
    ["everything ready", {}, "turnOn"],
    ["professional mode", { mode: "professional" }, "finish"],
    // The mode reads as general until the saved settings load and first run is over.
    ["no mode chosen yet", { mode: "unchosen" }, "wait"],
    ["someone else's environment", { denied: true }, "finish"],
    ["the connection down", { canTurnOn: false }, "wait"],
    ["the Gateway still turning on", { gateway: "coming" }, "wait"],
    ["the Gateway off, on the owner's Claude", { gateway: "off" }, "turnOn"],
    ["Claude on another account's Gateway", { gateway: "otherAccount" }, "finish"],
    ["a link on its way", { link: "coming" }, "wait"],
    ["no link to come", { link: "never", gateway: "coming" }, "finish"],
    ["no Claude yet", { gateway: "off", hasClaude: false }, "wait"],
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

it.each([
  ["no answer yet", undefined, false],
  ["only Codex", [provider("codex")], false],
  ["not installed", [claude({ installed: false, status: "error" })], false],
  ["turned off", [claude({ enabled: false, status: "disabled" })], false],
  // The environment checks these again when asked.
  ["not looked for yet", [claude({ installed: false, status: "warning" })], true],
  ["signed out", [claude({ status: "error" })], true],
  ["signed in", [claude()], true],
] as const)("claudeStanding: %s", (_label, providers, mayRun) => {
  expect(claudeStanding(providers) !== null).toBe(mayRun);
});

it("claudeStanding changes when a Claude is signed in or added, not with each check", () => {
  const signedOut = claude({ status: "error", auth: { status: "unauthenticated" } });
  const before = claudeStanding([signedOut, provider("codex")]);
  const checked = { ...signedOut, checkedAt: "later" } as ServerProvider;
  expect(claudeStanding([checked])).toBe(before);
  expect(claudeStanding([claude()])).not.toBe(before);
  expect(claudeStanding([signedOut, claude({ instanceId: "claude2" as never })])).not.toBe(before);
});

it("offers a ready Claude's default model first, then the others, never Codex", () => {
  const codexBefore = { providerInstanceId: "codex", modelSelection: null } as never;
  const signedOut = claude({ instanceId: "claude2" as never, status: "error" });
  const absent = claude({ instanceId: "claude3" as never, installed: false, status: "error" });
  const providers = [provider("codex"), signedOut, absent, claude()];
  expect(claudeModelSelections(providers, codexBefore)).toEqual([
    { instanceId: "claudeAgent", model: "best" },
    { instanceId: "claude2", model: "best" },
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
