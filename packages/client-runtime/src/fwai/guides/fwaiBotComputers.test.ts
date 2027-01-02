// What the account's computers say about fwai Bot turning itself on.
import {
  EnvironmentId,
  type PersonalAgentState,
  type ProviderInstanceId,
  type ServerProvider,
  type ThreadId,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/reactivity";
import { describe, expect, it } from "vite-plus/test";

import {
  askOtherComputers,
  knowsEveryComputer,
  mayTurnOnElsewhere,
  needsComputersRead,
} from "./fwaiBotComputers.ts";

const provider = (driver: string, change: object = {}) =>
  ({
    driver,
    enabled: true,
    installed: true,
    status: "ready",
    auth: { status: "authenticated" },
    models: [{ slug: "only" }],
    ...change,
  }) as unknown as ServerProvider;
const claude = (change?: object) => provider("claudeAgent", change);

describe("whether a computer may still turn it on by itself", () => {
  const codex = provider("codex");
  it.each([
    ["a Claude that works", "connected", [codex, claude()], true],
    [
      "a Claude not looked for yet",
      "connected",
      [claude({ installed: false, status: "warning" })],
      true,
    ],
    ["its providers still loading", "connected", undefined, true],
    ["the connection on its way", "connecting", undefined, true],
    ["only Codex", "connected", [codex], true],
    ["a Claude that cannot run", "connected", [claude({ status: "error" })], false],
    ["a Claude signed out", "connected", [claude({ auth: { status: "unauthenticated" } })], false],
    ["a Claude turned off", "connected", [claude({ enabled: false })], false],
    ["nothing at all", "connected", [], false],
  ] as const)("%s", (_label, phase, providers, may) => {
    expect(mayTurnOnElsewhere([{ phase, providers, hasApp: true }], { needsOne: false })).toBe(may);
  });

  it("does not wait for a server nobody opened the app on", () => {
    const server = { phase: "connected", providers: [claude()], hasApp: false } as const;
    expect(mayTurnOnElsewhere([server], { needsOne: true })).toBe(false);
    expect(mayTurnOnElsewhere([{ ...server, hasApp: null }], { needsOne: true })).toBe(true);
  });

  it("waits for a computer that is away only while none is there, on a client without its own", () => {
    const away = { phase: "reconnecting", providers: [codex], hasApp: true } as const;
    const server = { phase: "connected", providers: [codex], hasApp: false } as const;
    expect(mayTurnOnElsewhere([away], { needsOne: false })).toBe(false);
    expect(mayTurnOnElsewhere([away], { needsOne: true })).toBe(true);
    expect(mayTurnOnElsewhere([away, server], { needsOne: true })).toBe(false);
    expect(mayTurnOnElsewhere([], { needsOne: true })).toBe(false);
  });
});

describe("whether it was on before the relay remembered who turned it off", () => {
  const NEVER = { threadId: null, providerInstanceId: null };
  const ask = (
    states: ReadonlyArray<
      Pick<PersonalAgentState, "threadId" | "providerInstanceId"> | "away" | "failed"
    >,
    knowsEvery = true,
  ) =>
    askOtherComputers({
      others: () =>
        states.map((state, index) => ({
          environmentId: EnvironmentId.make(String(index)),
          phase: state === "away" ? "reconnecting" : "connected",
        })),
      knowsEvery: async () => knowsEvery,
      getState: async (id) => {
        const state = states[Number(id)];
        return typeof state === "string"
          ? AsyncResult.failure(Cause.fail("no answer"))
          : AsyncResult.success(state as PersonalAgentState);
      },
    });
  const thread = { ...NEVER, threadId: "old" as ThreadId };
  const saved = { ...NEVER, providerInstanceId: "codex" as ProviderInstanceId };

  it.each([
    ["no other computer", [], true, "neverOn"],
    ["none ever had it", [NEVER, NEVER], true, "neverOn"],
    ["one still has its conversation", [NEVER, thread], true, "wasOn"],
    ["one still has its provider, another is away", [saved, "away"], true, "wasOn"],
    ["one is away", [NEVER, "away"], true, "unseen"],
    ["one did not answer", [NEVER, "failed"], true, "unseen"],
    ["one this client never connected to", [NEVER], false, "unseen"],
  ] as const)("%s", async (_label, states, knowsEvery, expected) => {
    expect(await ask(states, knowsEvery)).toBe(expected);
  });

  it("knows every computer only from the relay's own list", () => {
    const account = {
      listed: true,
      offline: false,
      error: Option.none(),
      environments: new Map([["laptop", {} as never]]),
    };
    expect(knowsEveryComputer(account, new Set(["laptop", "more"]))).toBe(true);
    expect(knowsEveryComputer(account, new Set(["more"]))).toBe(false);
    expect(knowsEveryComputer({ ...account, listed: false }, new Set(["laptop"]))).toBe(false);
    expect(knowsEveryComputer({ ...account, offline: true }, new Set(["laptop"]))).toBe(false);
    expect(needsComputersRead(account)).toBe(false);
    for (const change of [
      { listed: false },
      { offline: true },
      { error: Option.some({} as never) },
    ]) {
      expect(needsComputersRead({ ...account, ...change })).toBe(true);
    }
  });
});
