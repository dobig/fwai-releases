import { runFwaiAccountEnvironmentsClientAction } from "@t3tools/client-runtime/fwai/account-environments";
import {
  AuthRelayConfigureScope,
  type AuthEnvironmentScope,
  type EnvironmentCloudLinkStateResult,
  EnvironmentId,
  type FwaiAccountEnvironment,
  type FwaiAccountEnvironmentsReport,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  createWebAccountEnvironmentsClient,
  type WebAccountEnvironmentsServices,
} from "./accountEnvironmentsClient";

const here = EnvironmentId.make("environment-here");
const laptop = EnvironmentId.make("environment-laptop");

const listed = (
  environmentId: EnvironmentId,
  link: FwaiAccountEnvironment["link"],
): FwaiAccountEnvironment => ({
  environmentId,
  name: environmentId,
  online: true,
  current: environmentId === here,
  link,
  linkedAt: "2026-12-01T00:00:00.000Z",
});

const report = (
  environments: ReadonlyArray<FwaiAccountEnvironment>,
): FwaiAccountEnvironmentsReport => ({
  environments,
  currentEnvironmentId: here,
  tunnels: null,
});

const linkState = (
  patch: Partial<EnvironmentCloudLinkStateResult> = {},
): EnvironmentCloudLinkStateResult => ({
  linked: false,
  cloudUserId: null,
  relayUrl: null,
  relayIssuer: null,
  publishAgentActivity: false,
  ...patch,
});

/** Services recording each step; `options` say what the app holds. */
const makeServices = (
  options: {
    readonly scopes?: ReadonlyArray<AuthEnvironmentScope>;
    readonly connection?: "direct" | "relay" | null;
    readonly linkState?: EnvironmentCloudLinkStateResult;
    readonly foreign?: boolean;
    readonly tunnelLimit?: number;
    readonly account?: ReadonlyArray<FwaiAccountEnvironment>;
  } = {},
) => {
  const calls: Array<string> = [];
  const optOut: Array<boolean> = [];
  const scopes = new Set(options.scopes ?? ["relay:read", "relay:write", AuthRelayConfigureScope]);
  const services: WebAccountEnvironmentsServices = {
    accountSession: () => ({ accountId: "account-1", readClerkToken: async () => "clerk-token" }),
    read: async () => report(options.account ?? []),
    connection: () => (options.connection === undefined ? "direct" : options.connection),
    grants: async (_id, wanted) => wanted.every((scope) => scopes.has(scope)),
    readLinkState: async () => options.linkState ?? linkState(),
    isLinkedToConfiguredRelay: () => options.foreign !== true,
    unlinkLocally: async (id, token) => {
      calls.push(`unlinkLocally:${id}:${token}`);
    },
    link: async (id, input) => {
      calls.push(`link:${id}:${input.managedTunnel ? "managed" : "publish_only"}`);
      if (options.tunnelLimit !== undefined) throw new Error("relay refused");
    },
    setPublishAgentActivity: async (id, publish) => {
      calls.push(`publish:${id}:${publish}`);
    },
    deregister: async (accountId, id) => {
      calls.push(`deregister:${accountId}:${id}`);
    },
    tunnelLimit: () => options.tunnelLimit ?? null,
    primaryEnvironmentId: () => here,
    setAutoEnableOptOut: (accountId, optedOut) => {
      expect(accountId).toBe("account-1");
      optOut.push(optedOut);
    },
    refreshCaches: async ({ target, discovery }) => {
      calls.push(`refresh:${target}:${discovery}`);
    },
    reportFailure: () => undefined,
  };
  return { services, calls, optOut };
};

const input = (target: EnvironmentId, account: ReadonlyArray<FwaiAccountEnvironment> = []) => ({
  target,
  current: here,
  before: report(account),
});

describe("web account environments client", () => {
  it("refuses a link without the relay scopes, before changing anything", async () => {
    const { services, calls } = makeServices({ scopes: ["relay:read"] });
    const client = createWebAccountEnvironmentsClient(services);
    await expect(client.prepareLink({ ...input(here), mode: undefined })).rejects.toThrow(
      "permission to manage fwai Connect",
    );
    const noConfigure = makeServices({ scopes: ["relay:read", "relay:write"] });
    await expect(
      createWebAccountEnvironmentsClient(noConfigure.services).prepareLink({
        ...input(here),
        mode: undefined,
      }),
    ).rejects.toThrow("relay configuration permission");
    expect([...calls, ...noConfigure.calls]).toEqual([]);
  });

  it("links a managed tunnel with publishing by default, and remembers the choice", async () => {
    const { services, calls, optOut } = makeServices();
    const change = await createWebAccountEnvironmentsClient(services).prepareLink({
      ...input(here),
      mode: undefined,
    });
    expect(change?.cutsRoute).toBe(false);
    await change?.run();
    expect(calls).toEqual([`link:${here}:managed`, `publish:${here}:true`]);
    expect(optOut).toEqual([false]);
  });

  it("leaves a link that already is so, reading the tunnel from the fresh list", async () => {
    const { services } = makeServices({
      linkState: linkState({ linked: true, managedTunnelActive: true, publishAgentActivity: true }),
    });
    const client = createWebAccountEnvironmentsClient(services);
    const account = [listed(here, "managed_tunnel")];
    expect(await client.prepareLink({ ...input(here, account), mode: "managed" })).toBeNull();
    // The relay lists it publish-only: the tunnel is not really there, so it is linked again.
    const stale = await client.prepareLink({
      ...input(here, [listed(here, "publish_only")]),
      mode: "managed",
    });
    expect(stale).not.toBeNull();
  });

  it("relinks a host this account deregistered elsewhere, refuses another account's", async () => {
    const stale = linkState({
      linked: true,
      managedTunnelActive: true,
      publishAgentActivity: true,
      cloudUserId: "account-1",
    });
    const own = makeServices({ linkState: stale });
    const relink = await createWebAccountEnvironmentsClient(own.services).prepareLink({
      ...input(laptop),
      mode: "managed",
    });
    expect(relink).not.toBeNull();
    await relink?.run();
    expect(own.calls).toEqual([`link:${laptop}:managed`, `publish:${laptop}:true`]);

    const theirs = makeServices({ linkState: { ...stale, cloudUserId: "account-2" } });
    await expect(
      createWebAccountEnvironmentsClient(theirs.services).prepareLink({
        ...input(laptop),
        mode: "managed",
      }),
    ).rejects.toThrow("linked to another fwai account");
    expect(theirs.calls).toEqual([]);
  });

  it("drops another relay stage's link locally before linking here", async () => {
    const { services, calls } = makeServices({
      linkState: linkState({ linked: true, publishAgentActivity: true }),
      foreign: true,
    });
    const change = await createWebAccountEnvironmentsClient(services).prepareLink({
      ...input(laptop),
      mode: "publish_only",
    });
    await change?.run();
    expect(calls).toEqual([
      `unlinkLocally:${laptop}:null`,
      `link:${laptop}:publish_only`,
      `publish:${laptop}:true`,
    ]);
  });

  it("names the account's tunnel cap when the relay refuses a tunnel", async () => {
    const { services } = makeServices({ tunnelLimit: 2 });
    const change = await createWebAccountEnvironmentsClient(services).prepareLink({
      ...input(laptop),
      mode: "managed",
    });
    await expect(change?.run()).rejects.toThrow(
      "already has its 2 managed tunnels; unlink one, or link with mode publish_only",
    );
  });

  it("answers first only when dropping the tunnel the asking environment is reached through", async () => {
    const tunnel = linkState({
      linked: true,
      managedTunnelActive: true,
      publishAgentActivity: true,
    });
    const account = [listed(here, "managed_tunnel")];
    const viaRelay = makeServices({ connection: "relay", linkState: tunnel });
    const client = createWebAccountEnvironmentsClient(viaRelay.services);
    const drop = await client.prepareLink({ ...input(here, account), mode: "publish_only" });
    expect(drop?.cutsRoute).toBe(true);
    const direct = makeServices({ linkState: tunnel });
    const local = await createWebAccountEnvironmentsClient(direct.services).prepareLink({
      ...input(here, account),
      mode: "publish_only",
    });
    expect(local?.cutsRoute).toBe(false);
  });

  it("unlinks a relay-reached environment on the relay, a direct one as Settings does", async () => {
    const relay = makeServices({ connection: "relay" });
    const relayChange = await createWebAccountEnvironmentsClient(relay.services).prepareUnlink(
      input(here),
    );
    expect(relayChange.cutsRoute).toBe(true);
    await relayChange.run();
    expect(relay.calls).toEqual([`deregister:account-1:${here}`]);
    expect(relay.optOut).toEqual([true]);

    const direct = makeServices();
    const directChange = await createWebAccountEnvironmentsClient(direct.services).prepareUnlink(
      input(laptop),
    );
    expect(directChange.cutsRoute).toBe(false);
    await directChange.run();
    expect(direct.calls).toEqual([`unlinkLocally:${laptop}:clerk-token`]);
    // Not this machine: sign-in's own link is left as it was.
    expect(direct.optOut).toEqual([]);

    const notHere = makeServices({ connection: null });
    const away = await createWebAccountEnvironmentsClient(notHere.services).prepareUnlink(
      input(laptop),
    );
    await away.run();
    expect(notHere.calls).toEqual([`deregister:account-1:${laptop}`]);
  });

  it("refreshes the caches after a change, without relisting twice", async () => {
    const { services, calls } = makeServices({ account: [listed(laptop, "managed_tunnel")] });
    await runFwaiAccountEnvironmentsClientAction(
      createWebAccountEnvironmentsClient(services),
      { action: "account_environments", operation: "unlink", environmentId: laptop },
      here,
    );
    expect(calls).toEqual([`unlinkLocally:${laptop}:clerk-token`, `refresh:${laptop}:false`]);
  });
});
