import type { FwaiAccountState } from "@t3tools/client-runtime/account";
import { fwaiChatPushData } from "@t3tools/shared/fwaiChatPush";
import { describe, expect, it, vi } from "vite-plus/test";

import { routeAgentNotificationResponseOnce } from "../../features/agent-awareness/notificationPayload";
import { setFwaiChatNotificationIdentity } from "./chatPushNotifications";

const bob = { status: "signedIn", user: { id: "bob" }, access: {} } as unknown as FwaiAccountState;
const session = { getState: () => bob, subscribe: () => () => undefined };

/** A tap as Android reports it: named after the notification's `tag`, shared per conversation. */
const tap = (pushId: string, target = { kind: "conversation", conversationId: "c1" } as const) => ({
  notification: {
    request: {
      identifier: "fwai-chat:c1",
      content: {
        data: fwaiChatPushData({ userId: "bob", deviceId: "phone-1", pushId, target }),
      },
    },
  },
});

describe("chat taps through the agent notification handler", () => {
  it("opens a second notification of one conversation, which Android names the same", async () => {
    setFwaiChatNotificationIdentity(session, Promise.resolve("phone-1"));
    await Promise.resolve();
    const handledResponseIds = new Set<string>();
    const navigate = vi.fn();
    routeAgentNotificationResponseOnce({ handledResponseIds, response: tap("p1"), navigate });
    routeAgentNotificationResponseOnce({ handledResponseIds, response: tap("p2"), navigate });
    expect(navigate.mock.calls).toEqual([["/chat/c1"], ["/chat/c1"]]);
    // The agent handler's own memory is left alone, so it never blocks a chat tap.
    expect(handledResponseIds.size).toBe(0);
  });

  it("does not open a notification sent to this account on another phone", async () => {
    setFwaiChatNotificationIdentity(session, Promise.resolve("phone-2"));
    await Promise.resolve();
    const navigate = vi.fn();
    routeAgentNotificationResponseOnce({
      handledResponseIds: new Set(),
      response: tap("p3"),
      navigate,
    });
    expect(navigate).not.toHaveBeenCalled();
  });
});
