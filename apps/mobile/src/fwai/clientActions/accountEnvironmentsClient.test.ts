import { runFwaiAccountEnvironmentsClientAction } from "@t3tools/client-runtime/fwai/account-environments";
import {
  type AuthEnvironmentScope,
  EnvironmentId,
  type FwaiAccountEnvironment,
  type FwaiAccountEnvironmentsReport,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  createMobileAccountEnvironmentsClient,
  type MobileAccountEnvironmentsServices,
} from "./accountEnvironmentsClient";

const here = EnvironmentId.make("environment-here");
const laptop = EnvironmentId.make("environment-laptop");

const listed = (environmentId: EnvironmentId): FwaiAccountEnvironment => ({
  environmentId,
  name: environmentId,
  online: true,
  current: environmentId === here,
  link: "managed_tunnel",
  linkedAt: "2026-12-01T00:00:00.000Z",
});

const report = (
  environments: ReadonlyArray<FwaiAccountEnvironment>,
): FwaiAccountEnvironmentsReport => ({
  environments,
  currentEnvironmentId: here,
  tunnels: null,
});

const makeServices = (
  options: {
    readonly scopes?: ReadonlyArray<AuthEnvironmentScope>;
    readonly connection?: "direct" | "relay" | null;
    readonly preference?: "updated" | "unlinked" | "unsupported" | "disconnected";
    readonly account?: ReadonlyArray<FwaiAccountEnvironment>;
  } = {},
) => {
  const calls: Array<string> = [];
  const scopes = new Set(options.scopes ?? ["relay:write", "relay:configure"]);
  const services: MobileAccountEnvironmentsServices = {
    accountSession: () => ({ accountId: "account-1" }),
    read: async () => report(options.account ?? []),
    connection: () => (options.connection === undefined ? "direct" : options.connection),
    grants: async (_id, wanted) => wanted.every((scope) => scopes.has(scope)),
    clerkToken: async () => "clerk-token",
    liveActivitiesEnabled: () => false,
    updatePreference: async (id, enabled) => {
      calls.push(`preference:${id}:${enabled}`);
      return options.preference ?? "unlinked";
    },
    link: async (id, input) => {
      calls.push(`link:${id}:${input.clerkToken}:${input.liveActivitiesEnabled}`);
    },
    deregister: async (accountId, id) => {
      calls.push(`deregister:${accountId}:${id}`);
    },
    refreshCaches: async ({ target, discovery }) => {
      calls.push(`refresh:${target}:${discovery}`);
    },
    reportFailure: () => undefined,
  };
  return { services, calls };
};

const input = (target: EnvironmentId, account: ReadonlyArray<FwaiAccountEnvironment> = []) => ({
  target,
  current: here,
  before: report(account),
});

describe("mobile account environments client", () => {
  it("refuses a managed tunnel, as the phone's Settings never starts one", async () => {
    const { services, calls } = makeServices();
    await expect(
      createMobileAccountEnvironmentsClient(services).prepareLink({
        ...input(laptop),
        mode: "managed",
      }),
    ).rejects.toThrow("agent activity only");
    expect(calls).toEqual([]);
  });

  it("refuses without the relay scopes, and leaves a listed environment as it is", async () => {
    const noScopes = makeServices({ scopes: ["relay:write"] });
    await expect(
      createMobileAccountEnvironmentsClient(noScopes.services).prepareLink({
        ...input(laptop),
        mode: undefined,
      }),
    ).rejects.toThrow("permission to manage fwai Connect");
    const { services, calls } = makeServices();
    const client = createMobileAccountEnvironmentsClient(services);
    expect(
      await client.prepareLink({ ...input(here, [listed(here)]), mode: undefined }),
    ).toBeNull();
    expect([...noScopes.calls, ...calls]).toEqual([]);
  });

  it("fails clearly for a host linked elsewhere instead of calling it already linked", async () => {
    const { services, calls } = makeServices({ preference: "updated" });
    await expect(
      createMobileAccountEnvironmentsClient(services).prepareLink({
        ...input(laptop),
        mode: undefined,
      }),
    ).rejects.toThrow("another fwai account or relay stage");
    expect(calls).toEqual([`preference:${laptop}:false`]);
  });

  it("links for activity only with the phone's Live Activities choice, then refreshes", async () => {
    const { services, calls } = makeServices();
    const answer = await runFwaiAccountEnvironmentsClientAction(
      createMobileAccountEnvironmentsClient(services),
      { action: "account_environments", operation: "link", environmentId: laptop },
      here,
    );
    expect("outcome" in answer ? answer.outcome : answer).toMatchObject({
      type: "ok",
      result: { changed: true },
    });
    expect(calls).toEqual([
      `preference:${laptop}:false`,
      `link:${laptop}:clerk-token:false`,
      `refresh:${laptop}:false`,
    ]);
  });

  it("unlinks on the relay, answering first only for the relay route it is asked on", async () => {
    const relay = makeServices({ connection: "relay" });
    const client = createMobileAccountEnvironmentsClient(relay.services);
    const current = await client.prepareUnlink(input(here));
    expect(current.cutsRoute).toBe(true);
    const other = await client.prepareUnlink(input(laptop));
    expect(other.cutsRoute).toBe(false);
    await other.run();
    expect(relay.calls).toEqual([`deregister:account-1:${laptop}`]);
  });
});
