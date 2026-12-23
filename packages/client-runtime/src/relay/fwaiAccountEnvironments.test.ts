import { describe, expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  type FwaiAccountEnvironmentsReport,
  type FwaiClientAction,
} from "@t3tools/contracts";
import type { RelayClientEnvironmentRecord } from "@t3tools/contracts/relay";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SubscriptionRef from "effect/SubscriptionRef";

import * as ClientCapabilities from "../platform/capabilities.ts";
import type { EnvironmentCatalogState } from "../state/connections.ts";
import * as Discovery from "./discovery.ts";
import {
  type FwaiAccountEnvironmentsClient,
  fwaiEnvironmentConnection,
  readFwaiAccountEnvironments,
  runFwaiAccountEnvironmentsClientAction,
} from "./fwaiAccountEnvironments.ts";
import * as ManagedRelay from "./managedRelay.ts";

const here = EnvironmentId.make("environment-here");
const laptop = EnvironmentId.make("environment-laptop");
const box = EnvironmentId.make("environment-box");

const record = (
  environmentId: EnvironmentId,
  label: string,
  providerKind: "cloudflare_tunnel" | "manual",
): RelayClientEnvironmentRecord => ({
  environmentId,
  label,
  endpoint: { httpBaseUrl: "https://e.test", wsBaseUrl: "wss://e.test", providerKind },
  linkedAt: "2026-12-01T00:00:00.000Z",
});

const discovered = (
  environment: RelayClientEnvironmentRecord,
  availability: Discovery.RelayEnvironmentAvailability,
): Discovery.RelayDiscoveredEnvironment => ({
  environment,
  availability,
  status: Option.none(),
  error: Option.none(),
});

/** Discovery whose refresh lands `next`, as the real one does after listing and checking. */
const layerAccount = (
  next: Discovery.RelayEnvironmentDiscoveryState,
  usage: "ok" | "fails" = "ok",
) =>
  Layer.mergeAll(
    Layer.effect(
      Discovery.RelayEnvironmentDiscovery,
      Effect.gen(function* () {
        const state = yield* SubscriptionRef.make(
          Discovery.EMPTY_RELAY_ENVIRONMENT_DISCOVERY_STATE,
        );
        return Discovery.RelayEnvironmentDiscovery.of({
          state,
          refresh: SubscriptionRef.set(state, next),
        });
      }),
    ),
    Layer.succeed(ClientCapabilities.CloudSession, {
      identity: Effect.succeedNone,
      clerkToken: Effect.succeed("clerk-token"),
    } as ClientCapabilities.CloudSession["Service"]),
    Layer.succeed(ManagedRelay.ManagedRelayClient, {
      getManagedTunnelUsage: ({ clerkToken }) =>
        usage === "ok" && clerkToken === "clerk-token"
          ? Effect.succeed({ activeTunnels: 1, maxTunnels: 3 })
          : Effect.fail(
              new ManagedRelay.ManagedRelayRequestFailedError({
                action: "list relay-managed environments",
                cause: new Error("not found"),
                status: 404,
              }),
            ),
    } as Partial<
      ManagedRelay.ManagedRelayClient["Service"]
    > as ManagedRelay.ManagedRelayClient["Service"]),
  );

const listedState = (
  environments: ReadonlyArray<Discovery.RelayDiscoveredEnvironment>,
): Discovery.RelayEnvironmentDiscoveryState => ({
  ...Discovery.EMPTY_RELAY_ENVIRONMENT_DISCOVERY_STATE,
  listed: true,
  environments: new Map(environments.map((entry) => [entry.environment.environmentId, entry])),
});

describe("readFwaiAccountEnvironments", () => {
  it.effect("lists the account as Account does, marking this environment and the tunnels", () =>
    Effect.gen(function* () {
      const report = yield* readFwaiAccountEnvironments(here);
      expect(report).toEqual({
        currentEnvironmentId: here,
        tunnels: { activeTunnels: 1, maxTunnels: 3 },
        environments: [
          {
            environmentId: here,
            name: "Here",
            online: true,
            current: true,
            link: "managed_tunnel",
            linkedAt: "2026-12-01T00:00:00.000Z",
          },
          expect.objectContaining({ environmentId: laptop, online: false, link: "publish_only" }),
          expect.objectContaining({ environmentId: box, online: null, current: false }),
        ],
      });
    }).pipe(
      Effect.provide(
        layerAccount(
          listedState([
            discovered(record(here, "Here", "cloudflare_tunnel"), "online"),
            discovered(record(laptop, "Laptop", "manual"), "offline"),
            discovered(record(box, "Box", "cloudflare_tunnel"), "error"),
          ]),
        ),
      ),
    ),
  );

  it.effect("still lists when the relay has no tunnel usage", () =>
    Effect.gen(function* () {
      const report = yield* readFwaiAccountEnvironments(here);
      expect(report.tunnels).toBeNull();
      expect(report.environments).toHaveLength(1);
    }).pipe(
      Effect.provide(
        layerAccount(listedState([discovered(record(here, "Here", "manual"), "online")]), "fails"),
      ),
    ),
  );

  it.effect("fails clearly signed out or offline instead of an empty list", () =>
    Effect.gen(function* () {
      const signedOut = yield* readFwaiAccountEnvironments(here).pipe(
        Effect.provide(layerAccount(Discovery.EMPTY_RELAY_ENVIRONMENT_DISCOVERY_STATE)),
        Effect.flip,
      );
      expect(signedOut.message).toContain("not signed in");
      const offline = yield* readFwaiAccountEnvironments(here).pipe(
        Effect.provide(
          layerAccount({ ...Discovery.EMPTY_RELAY_ENVIRONMENT_DISCOVERY_STATE, offline: true }),
        ),
        Effect.flip,
      );
      expect(offline.message).toContain("offline");
    }),
  );
});

/** An account held in memory; prepares checks as a client would, each step recorded. */
const fakeClient = (
  options: {
    readonly cutsRoute?: boolean;
    readonly refuse?: string;
    readonly already?: boolean;
  } = {},
) => {
  const linked = new Set<EnvironmentId>([here, laptop]);
  const calls: Array<string> = [];
  let relisted = () => {};
  const afterAnswerDone = new Promise<void>((resolve) => {
    relisted = resolve;
  });
  const report = (): FwaiAccountEnvironmentsReport => ({
    currentEnvironmentId: here,
    tunnels: null,
    environments: [...linked].map((environmentId) => ({
      environmentId,
      name: environmentId,
      online: true,
      current: environmentId === here,
      link: "managed_tunnel",
      linkedAt: "2026-12-01T00:00:00.000Z",
    })),
  });
  const prepared = (step: string, change: () => void) => {
    calls.push(`check:${step}`);
    if (options.refuse !== undefined) throw new Error(options.refuse);
    if (options.already === true) return null;
    return {
      cutsRoute: options.cutsRoute === true,
      run: async () => {
        calls.push(step);
        change();
      },
    };
  };
  const client: FwaiAccountEnvironmentsClient = {
    read: async () => {
      calls.push("read");
      return report();
    },
    prepareLink: async ({ target, mode }) =>
      prepared(`link:${target}:${mode ?? "default"}`, () => linked.add(target)),
    prepareUnlink: async ({ target }) => {
      const change = prepared(`unlink:${target}`, () => linked.delete(target));
      if (change === null) throw new Error("an unlink is never a no-op here");
      return change;
    },
    refreshCaches: async ({ discovery }) => {
      calls.push(discovery ? "refresh+discovery" : "refresh");
      if (discovery) relisted();
    },
  };
  return { client, calls, linked, afterAnswerDone };
};

const ask = (
  request: Omit<Extract<FwaiClientAction, { action: "account_environments" }>, "action">,
) => ({ action: "account_environments" as const, ...request });

const resultOf = (answer: Awaited<ReturnType<typeof runFwaiAccountEnvironmentsClientAction>>) => {
  const outcome = "outcome" in answer ? answer.outcome : answer;
  if (outcome.type !== "ok" || outcome.result.action !== "account_environments") {
    throw new Error("not an account_environments answer");
  }
  return outcome.result;
};

describe("runFwaiAccountEnvironmentsClientAction", () => {
  it("links and unlinks in place, refreshing caches once and reading the list after", async () => {
    const { client, calls, linked } = fakeClient();
    const linkedBox = resultOf(
      await runFwaiAccountEnvironmentsClientAction(
        client,
        ask({ operation: "link", environmentId: box, mode: "publish_only" }),
        here,
      ),
    );
    expect(linkedBox.changed).toBe(true);
    expect(linkedBox.report.environments.map((env) => env.environmentId)).toContain(box);
    expect(calls).toEqual([
      "read",
      `check:link:${box}:publish_only`,
      `link:${box}:publish_only`,
      "refresh",
      "read",
    ]);

    calls.length = 0;
    const unlinkedHere = resultOf(
      await runFwaiAccountEnvironmentsClientAction(client, ask({ operation: "unlink" }), here),
    );
    expect(unlinkedHere.changed).toBe(true);
    expect([...linked]).toEqual([laptop, box]);

    // Not on the account: nothing to remove, and nothing is checked or run.
    calls.length = 0;
    const again = resultOf(
      await runFwaiAccountEnvironmentsClientAction(client, ask({ operation: "unlink" }), here),
    );
    expect(again.changed).toBe(false);
    expect(calls).toEqual(["read"]);
  });

  it("answers changed false for a link that already is so", async () => {
    const { client, calls } = fakeClient({ already: true });
    const result = resultOf(
      await runFwaiAccountEnvironmentsClientAction(client, ask({ operation: "link" }), here),
    );
    expect(result).toMatchObject({ changed: false });
    expect(calls).toEqual(["read", "check:link:environment-here:default"]);
  });

  it("returns a failed check as the error, even when the change would cut the route", async () => {
    const { client, calls } = fakeClient({ cutsRoute: true, refuse: "no relay:configure" });
    await expect(
      runFwaiAccountEnvironmentsClientAction(client, ask({ operation: "unlink" }), here),
    ).rejects.toThrow("no relay:configure");
    expect(calls).toEqual(["read", "check:unlink:environment-here"]);
  });

  it("answers first only once the checks passed and the change cuts the route", async () => {
    const { client, calls, linked, afterAnswerDone } = fakeClient({ cutsRoute: true });
    const answer = await runFwaiAccountEnvironmentsClientAction(
      client,
      ask({ operation: "unlink" }),
      here,
    );
    expect(resultOf(answer)).toMatchObject({ settled: false });
    expect(calls).toEqual(["read", "check:unlink:environment-here"]);
    expect("afterAnswer" in answer).toBe(true);
    if ("afterAnswer" in answer) answer.afterAnswer();
    await afterAnswerDone;
    expect(calls.slice(2)).toEqual([`unlink:${here}`, "refresh+discovery"]);
    expect(linked.has(here)).toBe(false);
  });
});

describe("fwaiEnvironmentConnection", () => {
  const entry = (patch: object) => ({
    enabled: true,
    target: { _tag: "PrimaryConnectionTarget" },
    ...patch,
  });
  const catalog = (entries: Record<string, object>) =>
    ({
      isReady: true,
      entries: new Map(Object.entries(entries)),
    }) as unknown as EnvironmentCatalogState;

  it("names how an environment is reached, and none for one this app cannot use now", () => {
    const state = catalog({
      [here]: entry({}),
      [laptop]: entry({ target: { _tag: "RelayConnectionTarget" } }),
      [box]: entry({ enabled: false }),
      old: entry({ unsupportedReason: "too old" }),
    });
    expect(fwaiEnvironmentConnection(state, here)).toBe("direct");
    expect(fwaiEnvironmentConnection(state, laptop)).toBe("relay");
    expect(fwaiEnvironmentConnection(state, box)).toBeNull();
    expect(fwaiEnvironmentConnection(state, EnvironmentId.make("old"))).toBeNull();
    expect(fwaiEnvironmentConnection(state, EnvironmentId.make("missing"))).toBeNull();
  });
});
