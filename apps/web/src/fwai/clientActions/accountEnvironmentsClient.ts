// fwai: the account environments steps of the web and desktop client, as its Settings Connect
// switch and Account page take them, on the services `accountEnvironments.ts` hands in.
import type {
  FwaiAccountEnvironmentChange,
  FwaiAccountEnvironmentsClient,
} from "@t3tools/client-runtime/fwai/account-environments";
import {
  type AuthEnvironmentScope,
  AuthRelayConfigureScope,
  AuthRelayReadScope,
  AuthRelayWriteScope,
  type EnvironmentCloudLinkStateResult,
  type EnvironmentId,
  type FwaiAccountEnvironmentsReport,
} from "@t3tools/contracts";
import type { RelayManagedEndpointProviderKind } from "@t3tools/contracts/relay";

import { cloudChangeReplacesLink, isManagedTunnelActive } from "../../cloud/t3ConnectState";

export interface WebAccountEnvironmentsServices {
  /** The app's fwai Connect session, or null signed out. */
  readonly accountSession: () => {
    readonly accountId: string;
    readonly readClerkToken: () => Promise<string | null>;
  } | null;
  readonly read: (current: EnvironmentId) => Promise<FwaiAccountEnvironmentsReport>;
  /** This app has the environment in its catalog, and whether it reaches it through the relay. */
  readonly connection: (environmentId: EnvironmentId) => "direct" | "relay" | null;
  readonly grants: (
    environmentId: EnvironmentId,
    scopes: ReadonlyArray<AuthEnvironmentScope>,
  ) => Promise<boolean>;
  readonly readLinkState: (
    environmentId: EnvironmentId,
  ) => Promise<EnvironmentCloudLinkStateResult | null>;
  readonly isLinkedToConfiguredRelay: (linkState: EnvironmentCloudLinkStateResult) => boolean;
  /** Settings' unlink: the environment drops its link, then the relay forgets it (with a token). */
  readonly unlinkLocally: (
    environmentId: EnvironmentId,
    clerkToken: string | null,
  ) => Promise<void>;
  /** Settings' link; fails with the relay's own error, the tunnel cap included. */
  readonly link: (
    environmentId: EnvironmentId,
    input: { readonly clerkToken: string; readonly managedTunnel: boolean },
  ) => Promise<void>;
  readonly setPublishAgentActivity: (
    environmentId: EnvironmentId,
    publish: boolean,
  ) => Promise<void>;
  /** Account's Deregister: the relay forgets it. */
  readonly deregister: (accountId: string, environmentId: EnvironmentId) => Promise<void>;
  /** The account's tunnel cap when `cause` is the relay refusing a tunnel for being at it. */
  readonly tunnelLimit: (cause: unknown) => number | null;
  readonly primaryEnvironmentId: () => EnvironmentId | null;
  /** As Settings' switch: whether sign-in links this machine to `accountId` again. */
  readonly setAutoEnableOptOut: (accountId: string, optedOut: boolean) => void;
  readonly refreshCaches: (input: {
    readonly target: EnvironmentId;
    readonly discovery: boolean;
  }) => Promise<void>;
  readonly reportFailure: (error: unknown) => void;
}

const MANAGE = [AuthRelayReadScope, AuthRelayWriteScope] as const;

export function createWebAccountEnvironmentsClient(
  services: WebAccountEnvironmentsServices,
): FwaiAccountEnvironmentsClient {
  const session = () => {
    const current = services.accountSession();
    if (current === null) {
      throw new Error("This app is not signed in to fwai Connect; ask the user to sign in first.");
    }
    return current;
  };
  const clerkToken = async () => {
    const token = await session().readClerkToken();
    if (!token) throw new Error("This app's fwai account session has no token; sign in again.");
    return token;
  };
  const canManage = async (environmentId: EnvironmentId) =>
    services.connection(environmentId) !== null && (await services.grants(environmentId, MANAGE));
  /** Settings' switch turned the primary machine's link on or off: sign-in follows that choice. */
  const rememberChoice = (accountId: string, environmentId: EnvironmentId, linked: boolean) => {
    if (environmentId === services.primaryEnvironmentId()) {
      services.setAutoEnableOptOut(accountId, !linked);
    }
  };

  return {
    read: async (current) => {
      session();
      return services.read(current);
    },

    prepareLink: async ({ target, current, before, mode }) => {
      const { accountId } = session();
      if (!(await canManage(target))) {
        throw new Error(
          "This app is not connected to that environment with permission to manage fwai Connect.",
        );
      }
      const desired = { managedTunnel: (mode ?? "managed") === "managed", publish: true };
      const linkState = await services.readLinkState(target);
      if (linkState === null) throw new Error("That environment cannot be linked from this app.");
      // The kind the relay lists, read just now, as Settings reads it from discovery.
      const listed = before.environments.find((entry) => entry.environmentId === target);
      const relayProviderKind: RelayManagedEndpointProviderKind | undefined =
        listed === undefined
          ? undefined
          : listed.link === "managed_tunnel"
            ? "cloudflare_tunnel"
            : "manual";
      const tunnelActive = isManagedTunnelActive(linkState, relayProviderKind);
      const foreignLink = linkState.linked && !services.isLinkedToConfiguredRelay(linkState);
      // Linked here, but this account's list lacks it: deregistered elsewhere, or another account's.
      const unlisted =
        !foreignLink && linkState.linked && linkState.linkRevoked !== true && listed === undefined;
      if (unlisted && linkState.cloudUserId !== null && linkState.cloudUserId !== accountId) {
        throw new Error(
          "That environment is linked to another fwai account; unlink it there first.",
        );
      }
      const replaces =
        foreignLink || unlisted || cloudChangeReplacesLink(linkState, relayProviderKind, desired);
      if (
        !replaces &&
        linkState.publishAgentActivity === desired.publish &&
        tunnelActive === desired.managedTunnel
      ) {
        return null;
      }
      const token = replaces ? await clerkToken() : null;
      if (replaces && !(await services.grants(target, [AuthRelayConfigureScope]))) {
        throw new Error(
          "This app's connection to that environment lacks the relay configuration permission linking needs.",
        );
      }
      const change: FwaiAccountEnvironmentChange = {
        // Dropping the tunnel this app reaches the asking environment through.
        cutsRoute:
          replaces &&
          target === current &&
          services.connection(target) === "relay" &&
          tunnelActive &&
          !desired.managedTunnel,
        run: async () => {
          if (token !== null) {
            if (foreignLink) {
              // Another relay stage's link can only be dropped locally; this stage's token cannot.
              await services.unlinkLocally(target, null);
            }
            try {
              await services.link(target, {
                clerkToken: token,
                managedTunnel: desired.managedTunnel,
              });
            } catch (cause) {
              const limit = services.tunnelLimit(cause);
              if (limit === null) throw cause;
              throw new Error(
                `The account already has its ${limit} managed tunnels; unlink one, or link with mode publish_only.`,
                { cause },
              );
            }
          }
          await services.setPublishAgentActivity(target, desired.publish);
          rememberChoice(accountId, target, true);
        },
      };
      return change;
    },

    prepareUnlink: async ({ target, current }) => {
      const { accountId } = session();
      const connection = services.connection(target);
      // Reached through the relay, the environment's own unlink would cut the request carrying it
      // before the relay forgets it: the relay is told directly, as Account's Deregister does.
      const locally = connection === "direct" && (await canManage(target));
      const token = locally ? await clerkToken().catch(() => null) : null;
      return {
        cutsRoute: target === current && connection === "relay",
        run: async () => {
          if (locally) await services.unlinkLocally(target, token);
          else await services.deregister(accountId, target);
          rememberChoice(accountId, target, false);
        },
      };
    },

    refreshCaches: services.refreshCaches,
    reportFailure: services.reportFailure,
  };
}
