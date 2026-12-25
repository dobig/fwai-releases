import type { FwaiAccountState } from "@t3tools/client-runtime/account";
import { FWAI_CHAT_PUSH_SOURCE, readFwaiChatPushData } from "@t3tools/shared/fwaiChatPush";

type NotificationData = Readonly<Record<string, unknown>>;

const record = (value: unknown): NotificationData | null =>
  typeof value === "object" && value !== null ? (value as NotificationData) : null;

const requestOf = (value: unknown) => {
  const outer = record(value);
  const notification = record(outer?.notification) ?? outer;
  return record(notification?.request);
};

/** `notification.request.content.data` of a notification or of a tap's response. */
export function notificationData(value: unknown): NotificationData | null {
  return record(record(requestOf(value)?.content)?.data);
}

export const isFwaiChatNotification = (data: NotificationData | null) =>
  data?.environmentId === FWAI_CHAT_PUSH_SOURCE;

/**
 * What a tap is deduplicated by: the relay's push id, unique per notification and phone. Android
 * names a notification after its `tag`, which a conversation's notifications share.
 */
export function fwaiChatTapKey(response: unknown): string | null {
  const pushId = notificationData(response)?.pushId;
  if (typeof pushId === "string" && pushId.length > 0) return `push:${pushId}`;
  const identifier = requestOf(response)?.identifier;
  return typeof identifier === "string" ? `id:${identifier}` : null;
}

/** Who this phone is for chat notifications: the account, and the id it registered with. */
export interface FwaiChatIdentity {
  readonly account: FwaiAccountState | null;
  /** `undefined` while it is still being read from storage. */
  readonly deviceId: string | null | undefined;
}

export type FwaiChatNotificationDecision =
  | { readonly action: "ignore" }
  | { readonly action: "open"; readonly path: string }
  /** The stored account or device id has not loaded yet (a cold start from the notification). */
  | { readonly action: "wait" };

/** What a tap on a chat notification does for the account on this phone. */
export function decideFwaiChatNotification(
  data: NotificationData,
  identity: FwaiChatIdentity,
): FwaiChatNotificationDecision {
  if (identity.account?.status === "loading" || identity.deviceId === undefined) {
    return { action: "wait" };
  }
  const userId = identity.account?.status === "signedIn" ? identity.account.user.id : null;
  const matched =
    userId === null || identity.deviceId === null ? null : { userId, deviceId: identity.deviceId };
  return readFwaiChatPushData(data, matched) ?? { action: "ignore" };
}

/** Whether the page on screen already shows what the notification is about. */
export function fwaiChatNotificationOnScreen(path: string, pathname: string): boolean {
  return pathname === path || pathname.startsWith(`${path}/`);
}

export interface FwaiChatIdentitySource {
  readonly get: () => FwaiChatIdentity;
  readonly subscribe: (listener: () => void) => () => void;
}

/** Taps remembered so a response delivered twice (cold start, then listener) opens once. */
const HANDLED_TAPS_MAX = 64;

/**
 * Chat notification taps and foreground presentation for one identity source. Taps on another
 * account's (or phone's) notification do nothing; a cold-start tap waits for the stored account
 * and device id to load.
 */
export function createFwaiChatNotificationRouter(source: () => FwaiChatIdentitySource | null) {
  let pathnameOnScreen: string | null = null;
  let waiting: (() => void) | null = null;
  const handled: Array<string> = [];
  const identity = (): FwaiChatIdentity => source()?.get() ?? { account: null, deviceId: null };

  return {
    setPathname: (pathname: string) => {
      pathnameOnScreen = pathname;
    },
    /** True when the response was a chat notification, handled or ignored here. */
    routeResponse: (response: unknown, navigate: (path: string) => void): boolean => {
      const data = notificationData(response);
      if (data === null || !isFwaiChatNotification(data)) return false;
      const key = fwaiChatTapKey(response);
      if (key !== null) {
        if (handled.includes(key)) return true;
        handled.push(key);
        if (handled.length > HANDLED_TAPS_MAX) handled.shift();
      }
      const decision = decideFwaiChatNotification(data, identity());
      if (decision.action === "open") navigate(decision.path);
      const current = source();
      if (decision.action === "wait" && current !== null) {
        // Only the latest tap waits: an older one would land after it.
        waiting?.();
        const unsubscribe = current.subscribe(() => {
          const next = decideFwaiChatNotification(data, identity());
          if (next.action === "wait") return;
          unsubscribe();
          waiting = null;
          if (next.action === "open") navigate(next.path);
        });
        waiting = unsubscribe;
      }
      return true;
    },
    /** Hides a chat notification in the foreground: another account's, or one already on screen. */
    hidesInForeground: (notification: unknown): boolean => {
      const data = notificationData(notification);
      if (data === null || !isFwaiChatNotification(data)) return false;
      const decision = decideFwaiChatNotification(data, identity());
      if (decision.action === "ignore") return true;
      return (
        decision.action === "open" &&
        pathnameOnScreen !== null &&
        fwaiChatNotificationOnScreen(decision.path, pathnameOnScreen)
      );
    },
  };
}

/** The Android channel the relay sends chat notifications on (`CHAT_PUSH_ANDROID_CHANNEL`). */
export const CHAT_NOTIFICATION_CHANNEL = "fwai-chat";

/**
 * Android hands a data-only push to the app while it is in front without showing it, and Expo
 * skips its foreground handler for those. This is the local notification to post instead, or
 * null: only for a remote chat push in the foreground, never for the local copy itself. Whether
 * it shows is then the foreground handler's call (another account's, the conversation on screen).
 */
export function androidForegroundChatNotification(
  notification: unknown,
  appState: string | null | undefined,
): {
  readonly identifier?: string;
  readonly content: {
    readonly title: string;
    readonly body: string;
    readonly data: NotificationData;
    readonly sound: "default";
  };
  readonly trigger: { readonly channelId: string };
} | null {
  if (appState !== "active") return null;
  const request = requestOf(notification);
  const content = record(request?.content);
  const data = record(content?.data);
  if (data === null || !isFwaiChatNotification(data) || data.fwaiLocal === true) return null;
  if (record(request?.trigger)?.type !== "push") return null;
  const title = typeof content?.title === "string" ? content.title : "";
  const body = typeof content?.body === "string" ? content.body : "";
  if (title.length === 0 && body.length === 0) return null;
  // The relay's per-conversation tag: a newer message replaces the copy instead of stacking.
  const identifier = typeof request?.identifier === "string" ? request.identifier : "";
  return {
    ...(identifier.length > 0 ? { identifier } : {}),
    content: { title, body, data: { ...data, fwaiLocal: true }, sound: "default" },
    trigger: { channelId: CHAT_NOTIFICATION_CHANNEL },
  };
}
