// fwai: what a chat push notification carries, shared by the relay that writes it and the
// phone that opens it. The relay and the phone must agree on every field here.
import { hashTelemetryId } from "./telemetryId.ts";

/** `environmentId` of every chat notification, so the phone tells them from agent alerts. */
export const FWAI_CHAT_PUSH_SOURCE = "fwai-chat";

/** What tapping a chat notification opens. */
export type FwaiChatPushTarget =
  | { readonly kind: "conversation"; readonly conversationId: string }
  | { readonly kind: "invitation"; readonly invitationId: string }
  | { readonly kind: "contact_request"; readonly requestId: string }
  | {
      readonly kind: "thread";
      readonly environmentId: string;
      readonly threadId: string;
      /** Where an approval waits, opened instead of `threadId` by phones that know this field. */
      readonly sideChatThreadId?: string | undefined;
    };

/**
 * The account and phone a notification is for, hashed: Apple and Google see the payload, and the
 * phone id keeps one account's tag from matching across devices. A phone signed into another
 * account since it registered ignores the notification.
 */
export const fwaiChatPushRecipient = (userId: string, deviceId: string): string =>
  hashTelemetryId(`fwai-chat-push:${deviceId}:${userId}`).slice(0, 32);

/** The account and phone a notification must match. */
export interface FwaiChatPushIdentity {
  readonly userId: string;
  readonly deviceId: string;
}

const segment = (value: string) => encodeURIComponent(value);

export function fwaiChatPushPath(target: FwaiChatPushTarget): string {
  switch (target.kind) {
    case "conversation":
      return `/chat/${segment(target.conversationId)}`;
    case "invitation":
      return `/chat/invitations/${segment(target.invitationId)}`;
    case "contact_request":
      return `/chat/contact-requests/${segment(target.requestId)}`;
    case "thread":
      return `/threads/${segment(target.environmentId)}/${segment(target.threadId)}`;
  }
}

/** The notification's data: APNs `body`, and the JSON in FCM's `body` field. */
export type FwaiChatPushData = {
  readonly environmentId: typeof FWAI_CHAT_PUSH_SOURCE;
  /** Groups notifications: one conversation's, the invitations, one thread's. */
  readonly threadId: string;
  readonly deepLink: string;
  readonly fwaiRecipient: string;
  /** Unique per notification and phone: what a tap is deduplicated by. */
  readonly pushId: string;
  /**
   * A thread target's side chat in the same environment; older phones read only `deepLink`,
   * which names the bound thread.
   */
  readonly sideChatThreadId?: string;
};

const fwaiChatPushThreadId = (target: FwaiChatPushTarget): string =>
  target.kind === "conversation"
    ? target.conversationId
    : target.kind === "invitation"
      ? "invitations"
      : target.kind === "contact_request"
        ? "contact-requests"
        : `${target.environmentId}/${target.threadId}`;

export function fwaiChatPushData(
  input: FwaiChatPushIdentity & { readonly pushId: string; readonly target: FwaiChatPushTarget },
): FwaiChatPushData {
  return {
    environmentId: FWAI_CHAT_PUSH_SOURCE,
    threadId: fwaiChatPushThreadId(input.target),
    deepLink: fwaiChatPushPath(input.target),
    fwaiRecipient: fwaiChatPushRecipient(input.userId, input.deviceId),
    pushId: input.pushId,
    ...(input.target.kind === "thread" && input.target.sideChatThreadId !== undefined
      ? { sideChatThreadId: input.target.sideChatThreadId }
      : {}),
  };
}

const decode = (value: string) => {
  try {
    const decoded = decodeURIComponent(value);
    return decoded.length > 0 ? decoded : null;
  } catch {
    return null;
  }
};

/** The target of a chat deep link, or null for anything else (a forged or unknown path). */
export function parseFwaiChatPushPath(path: string): FwaiChatPushTarget | null {
  if (path.trim() !== path || path.includes("?") || path.includes("#")) return null;
  const parts = path.split("/");
  if (parts[0] !== "") return null;
  if (parts.length === 3 && parts[1] === "chat") {
    const conversationId = decode(parts[2]!);
    // `contacts` and `invite` are pages of their own, never a conversation.
    if (conversationId === null || conversationId === "contacts" || conversationId === "invite") {
      return null;
    }
    return { kind: "conversation", conversationId };
  }
  if (parts.length === 4 && parts[1] === "chat" && parts[2] === "invitations") {
    const invitationId = decode(parts[3]!);
    return invitationId === null ? null : { kind: "invitation", invitationId };
  }
  if (parts.length === 4 && parts[1] === "chat" && parts[2] === "contact-requests") {
    const requestId = decode(parts[3]!);
    return requestId === null ? null : { kind: "contact_request", requestId };
  }
  if (parts.length === 4 && parts[1] === "threads") {
    const environmentId = decode(parts[2]!);
    const threadId = decode(parts[3]!);
    return environmentId === null || threadId === null
      ? null
      : { kind: "thread", environmentId, threadId };
  }
  return null;
}

/**
 * What a chat notification's data asks the phone to do: `null` when it is not a chat
 * notification, `ignore` when it is for another account or malformed, else the path to open.
 */
export function readFwaiChatPushData(
  data: Readonly<Record<string, unknown>> | null,
  identity: FwaiChatPushIdentity | null,
): null | { readonly action: "ignore" } | { readonly action: "open"; readonly path: string } {
  if (data?.environmentId !== FWAI_CHAT_PUSH_SOURCE) return null;
  const { deepLink, fwaiRecipient } = data;
  if (
    identity === null ||
    typeof fwaiRecipient !== "string" ||
    fwaiRecipient !== fwaiChatPushRecipient(identity.userId, identity.deviceId) ||
    typeof deepLink !== "string"
  ) {
    return { action: "ignore" };
  }
  const target = parseFwaiChatPushPath(deepLink);
  if (target === null) return { action: "ignore" };
  const sideChat = data.sideChatThreadId;
  if (target.kind === "thread" && typeof sideChat === "string" && sideChat.trim().length > 0) {
    return {
      action: "open",
      path: fwaiChatPushPath({ ...target, threadId: sideChat.trim() }),
    };
  }
  return { action: "open", path: fwaiChatPushPath(target) };
}
