// fwai: the account environments steps of the phone, as its Settings > Notifications link and its
// Account page's Deregister take them, on the services `accountEnvironments.ts` hands in.
import type { FwaiAccountEnvironmentsClient } from "@t3tools/client-runtime/fwai/account-environments";
import {
  type AuthEnvironmentScope,
  AuthRelayConfigureScope,
  AuthRelayWriteScope,
  type EnvironmentId,
  type FwaiAccountEnvironmentsReport,
} from "@t3tools/contracts";

export interface MobileAccountEnvironmentsServices {
  readonly accountSession: () => { readonly accountId: string } | null;
  readonly read: (current: EnvironmentId) => Promise<FwaiAccountEnvironmentsReport>;
  readonly connection: (environmentId: EnvironmentId) => "direct" | "relay" | null;
  /** The scopes, and no policy on the environment turning Connect off. */
  readonly grants: (
    environmentId: EnvironmentId,
    scopes: ReadonlyArray<AuthEnvironmentScope>,
  ) => Promise<boolean>;
  readonly clerkToken: () => Promise<string | null>;
  /** The phone's own Live Activities choice, which Settings links each environment with. */
  readonly liveActivitiesEnabled: () => boolean;
  /** Settings' preference update; `updated` means the environment already holds a working link. */
  readonly updatePreference: (
    environmentId: EnvironmentId,
    liveActivitiesEnabled: boolean,
  ) => Promise<"updated" | "unlinked" | "unsupported" | "disconnected">;
  readonly link: (
    environmentId: EnvironmentId,
    input: { readonly clerkToken: string; readonly liveActivitiesEnabled: boolean },
  ) => Promise<void>;
  readonly deregister: (accountId: string, environmentId: EnvironmentId) => Promise<void>;
  readonly refreshCaches: (input: {
    readonly target: EnvironmentId;
    readonly discovery: boolean;
  }) => Promise<void>;
  readonly reportFailure: (error: unknown) => void;
}

export function createMobileAccountEnvironmentsClient(
  services: MobileAccountEnvironmentsServices,
): FwaiAccountEnvironmentsClient {
  const session = () => {
    const current = services.accountSession();
    if (current === null) {
      throw new Error(
        "This phone is not signed in to fwai Connect; ask the user to sign in first.",
      );
    }
    return current;
  };

  return {
    read: async (current) => {
      session();
      return services.read(current);
    },

    // A phone never starts a tunnel on the host: it links for agent activity only.
    prepareLink: async ({ target, before, mode }) => {
      session();
      if (mode === "managed") {
        throw new Error(
          "The phone links environments for agent activity only, as its Settings does; use mode publish_only, or ask from the desktop or web app for a managed tunnel.",
        );
      }
      if (before.environments.some((entry) => entry.environmentId === target)) return null;
      if (
        services.connection(target) === null ||
        !(await services.grants(target, [AuthRelayConfigureScope, AuthRelayWriteScope]))
      ) {
        throw new Error(
          "This phone is not connected to that environment with permission to manage fwai Connect.",
        );
      }
      const clerkToken = await services.clerkToken();
      if (clerkToken === null) throw new Error("This phone's fwai account session has no token.");
      const liveActivitiesEnabled = services.liveActivitiesEnabled();
      const state = await services.updatePreference(target, liveActivitiesEnabled);
      if (state === "disconnected") {
        throw new Error("This phone is not connected to that environment.");
      }
      if (state === "updated") {
        // Linked, yet not on this account's list: another account's or relay stage's link.
        throw new Error(
          "That environment is linked to another fwai account or relay stage; unlink it there first.",
        );
      }
      return {
        cutsRoute: false,
        run: () => services.link(target, { clerkToken, liveActivitiesEnabled }),
      };
    },

    prepareUnlink: async ({ target, current }) => {
      const { accountId } = session();
      return {
        cutsRoute: target === current && services.connection(target) === "relay",
        run: () => services.deregister(accountId, target),
      };
    },

    refreshCaches: services.refreshCaches,
    reportFailure: services.reportFailure,
  };
}
