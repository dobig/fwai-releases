import type { FwaiAccountState } from "@t3tools/client-runtime/account";

import {
  createFwaiChatNotificationRouter,
  type FwaiChatIdentity,
  type FwaiChatIdentitySource,
} from "./chatPushLinks";

// fwai: chat push notifications, hooked into the agent notification handlers. The account
// module hands over its session and device id when it loads, so these handlers stay free of
// native imports.

interface AccountSession {
  readonly getState: () => FwaiAccountState | null;
  readonly subscribe: (listener: () => void) => () => void;
}

let source: FwaiChatIdentitySource | null = null;

/** The signed-in account and the device id the phone registers its push token with. */
export function setFwaiChatNotificationIdentity(
  session: AccountSession | null,
  deviceId: Promise<string | null>,
): void {
  let loadedDeviceId: string | null | undefined;
  const listeners = new Set<() => void>();
  const notify = () => {
    for (const listener of listeners) listener();
  };
  void deviceId.then(
    (id) => {
      loadedDeviceId = id;
      notify();
    },
    () => {
      loadedDeviceId = null;
      notify();
    },
  );
  source = {
    get: (): FwaiChatIdentity => ({
      account: session?.getState() ?? null,
      deviceId: loadedDeviceId,
    }),
    subscribe: (listener) => {
      listeners.add(listener);
      const unsubscribeSession = session?.subscribe(listener);
      return () => {
        listeners.delete(listener);
        unsubscribeSession?.();
      };
    },
  };
}

const router = createFwaiChatNotificationRouter(() => source);

export const setFwaiChatNotificationPathname = router.setPathname;
export const fwaiChatNotificationHidden = router.hidesInForeground;

/** True when the tap was a chat notification, which this handled (or ignored) by itself. */
export function routeFwaiChatNotification(input: {
  readonly response: unknown;
  readonly navigate: (path: string) => void;
}): boolean {
  return router.routeResponse(input.response, input.navigate);
}
