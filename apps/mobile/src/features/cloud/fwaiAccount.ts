import {
  createFwaiAccountSession,
  type FwaiAccountSession,
  type FwaiAccountState,
} from "@t3tools/client-runtime/account";
import { UNKNOWN_COLLEAGUE_NAME } from "@t3tools/client-runtime/sharing/colleagues";
import {
  createFwaiOrganizationDirectory,
  type FwaiOrganizationDirectory,
  type OrganizationLoadState,
} from "@t3tools/client-runtime/sharing/organization-directory";
import type * as Effect from "effect/Effect";
import { FetchHttpClient } from "effect/http";
import Constants from "expo-constants";
import * as Device from "expo-device";
import { useSyncExternalStore } from "react";
import { Platform } from "react-native";

import { setFwaiChatNotificationIdentity } from "../../fwai/chat/chatPushNotifications";
import { runtime } from "../../lib/runtime";
import { loadOrCreateAgentAwarenessDeviceId } from "../../persistence/imperative";
import { MobileSecureStorage } from "../../persistence/mobile-secure-storage";
import { resolveCloudPublicConfig } from "./publicConfig";

const SESSION_STORAGE_KEY = "fwai.account-session";

const withSecureStorage = <A, E>(
  use: (storage: MobileSecureStorage["Service"]) => Effect.Effect<A, E>,
) => runtime.runPromise(MobileSecureStorage.use(use));

function resolveGateway() {
  const config = resolveCloudPublicConfig();
  if (!config.fwai.gatewayUrl || !config.relay.url) return null;
  return { gatewayUrl: config.fwai.gatewayUrl, clientId: config.fwai.clientId };
}

const gateway = resolveGateway();

function createSession(): FwaiAccountSession | null {
  if (gateway === null) return null;
  return createFwaiAccountSession({
    gateway,
    device: {
      deviceName: `fwai mobile (${Device.modelName?.trim() || Platform.OS})`,
      platform: Platform.OS,
      appVersion: Constants.expoConfig?.version ?? "0.0.0",
    },
    storage: {
      load: () => withSecureStorage((storage) => storage.getItem(SESSION_STORAGE_KEY)),
      save: (value) => withSecureStorage((storage) => storage.setItem(SESSION_STORAGE_KEY, value)),
      clear: () => withSecureStorage((storage) => storage.removeItem(SESSION_STORAGE_KEY)),
    },
    httpClient: FetchHttpClient.layer,
    onBackgroundError: (label, error) => console.warn(`[fwai-account] ${label} failed`, error),
  });
}

/** Build-time constant: null when this build has no gateway or relay configured. */
export const fwaiAccountSession = createSession();
// Chat notification taps check the account and phone they were sent to.
setFwaiChatNotificationIdentity(fwaiAccountSession, loadOrCreateAgentAwarenessDeviceId());

const subscribeNever = () => () => undefined;
const getNoState = () => null;

/** The account state, or null in builds without cloud config. */
export function useFwaiAccount(): FwaiAccountState | null {
  return useSyncExternalStore(
    fwaiAccountSession?.subscribe ?? subscribeNever,
    fwaiAccountSession?.getState ?? getNoState,
  );
}

export function signedInFwaiUserId(state: FwaiAccountState | null): string | null {
  return state?.status === "signedIn" ? state.user.id : null;
}

export async function getFwaiAccessToken(): Promise<string | null> {
  return fwaiAccountSession ? await fwaiAccountSession.getAccessToken() : null;
}

let organizationDirectory: {
  readonly userId: string;
  readonly directory: FwaiOrganizationDirectory;
} | null = null;

/** One directory per signed-in account, so its username cache never outlives the account. */
function organizationDirectoryFor(userId: string): FwaiOrganizationDirectory | null {
  if (gateway === null) return null;
  if (organizationDirectory?.userId !== userId) {
    organizationDirectory = {
      userId,
      directory: createFwaiOrganizationDirectory({
        gateway,
        httpClient: FetchHttpClient.layer,
        getAccessToken: getFwaiAccessToken,
      }),
    };
  }
  return organizationDirectory.directory;
}

/** The signed-in account's organization store outside React; null while signed out. */
export function currentOrganizationStore() {
  const userId = signedInFwaiUserId(fwaiAccountSession?.getState() ?? null);
  return userId === null ? null : (organizationDirectoryFor(userId)?.organization ?? null);
}

/** The signed-in account's organization directory; null while signed out. */
export function useOrganizationDirectory(): FwaiOrganizationDirectory | null {
  const userId = signedInFwaiUserId(useFwaiAccount());
  return userId === null ? null : organizationDirectoryFor(userId);
}

const getNoName = () => undefined;
const NO_ORGANIZATION: OrganizationLoadState = { status: "none" };
const getNoOrganization = () => NO_ORGANIZATION;

/** The signed-in account's organization, read once per account; `none` while signed out. */
export function useOrganizationState(): OrganizationLoadState {
  const store = useOrganizationDirectory()?.organization ?? null;
  const state = useSyncExternalStore(
    store?.subscribe ?? subscribeNever,
    store?.get ?? getNoOrganization,
  );
  // Idempotent and settles asynchronously: one read per account, shared with every caller.
  if (state.status === "loading") void store?.load();
  return state;
}

/** The signed-in account is in an organization: the app shows its team edition. */
export function useIsTeamEdition(): boolean {
  return useOrganizationState().status === "ready";
}

/** A colleague's username from the organization directory, never their email. */
export function useColleagueName(userId: string): string {
  const signedInUserId = signedInFwaiUserId(useFwaiAccount());
  const usernames =
    signedInUserId === null ? null : (organizationDirectoryFor(signedInUserId)?.usernames ?? null);
  // Idempotent and deferred to a microtask, so asking while rendering never updates mid-render.
  usernames?.request([userId]);
  const name = useSyncExternalStore(
    usernames?.subscribe ?? subscribeNever,
    usernames ? () => usernames.get(userId) : getNoName,
  );
  return name ?? UNKNOWN_COLLEAGUE_NAME;
}
