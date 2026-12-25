import type { FwaiAccountState } from "@t3tools/client-runtime/account";
import { type FwaiChatPushTarget, fwaiChatPushData } from "@t3tools/shared/fwaiChatPush";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  androidForegroundChatNotification,
  createFwaiChatNotificationRouter,
  decideFwaiChatNotification,
  type FwaiChatIdentity,
  type FwaiChatIdentitySource,
  fwaiChatTapKey,
  notificationData,
} from "./chatPushLinks";
import { chatNotificationsToAllow, pushLocaleToReport } from "./chatPushLocale";

const signedIn = (id: string) =>
  ({ status: "signedIn", user: { id }, access: {} }) as unknown as FwaiAccountState;
const bobPhone: FwaiChatIdentity = { account: signedIn("bob"), deviceId: "phone-1" };

let pushes = 0;
/** What the relay sends bob's phone-1, each with its own push id. */
const dataFor = (
  target: FwaiChatPushTarget,
  to: { readonly userId: string; readonly deviceId: string } = {
    userId: "bob",
    deviceId: "phone-1",
  },
) => fwaiChatPushData({ ...to, pushId: `push-${++pushes}`, target });
const conversation = (id = "c1"): FwaiChatPushTarget => ({
  kind: "conversation",
  conversationId: id,
});

/** Android names a notification after its `tag`, the same for every one in a conversation. */
const response = (data: unknown, identifier = "fwai-chat:c1") => ({
  notification: { request: { identifier, content: { data } } },
});

/** An identity whose account and device id the test moves, as they load at a cold start. */
function identitySource(initial: FwaiChatIdentity) {
  let identity = initial;
  const listeners = new Set<() => void>();
  const source: FwaiChatIdentitySource = {
    get: () => identity,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  return {
    source,
    listeners,
    set: (next: FwaiChatIdentity) => {
      identity = next;
      for (const listener of listeners) listener();
    },
  };
}

describe("decideFwaiChatNotification", () => {
  it("opens a conversation, an invitation and an AI's thread for their account and phone", () => {
    expect(decideFwaiChatNotification(dataFor(conversation("c 1")), bobPhone)).toEqual({
      action: "open",
      path: "/chat/c%201",
    });
    expect(
      decideFwaiChatNotification(dataFor({ kind: "invitation", invitationId: "inv-1" }), bobPhone),
    ).toEqual({ action: "open", path: "/chat/invitations/inv-1" });
    expect(
      decideFwaiChatNotification(
        dataFor({ kind: "thread", environmentId: "env/1", threadId: "t-1" }),
        bobPhone,
      ),
    ).toEqual({ action: "open", path: "/threads/env%2F1/t-1" });
  });

  it("ignores a notification for another account or another phone, or with nobody signed in", () => {
    const data = dataFor(conversation());
    expect(decideFwaiChatNotification(data, { ...bobPhone, account: signedIn("carol") })).toEqual({
      action: "ignore",
    });
    expect(decideFwaiChatNotification(data, { ...bobPhone, deviceId: "phone-2" })).toEqual({
      action: "ignore",
    });
    expect(
      decideFwaiChatNotification(data, {
        account: { status: "signedOut", error: null } as FwaiAccountState,
        deviceId: "phone-1",
      }),
    ).toEqual({ action: "ignore" });
    expect(decideFwaiChatNotification(data, { account: null, deviceId: null })).toEqual({
      action: "ignore",
    });
  });

  it("waits while the account or the device id is still loading", () => {
    const data = dataFor(conversation());
    expect(
      decideFwaiChatNotification(data, { account: { status: "loading" }, deviceId: "phone-1" }),
    ).toEqual({ action: "wait" });
    expect(decideFwaiChatNotification(data, { ...bobPhone, deviceId: undefined })).toEqual({
      action: "wait",
    });
  });

  it("ignores links that are not chat pages, however they are dressed up", () => {
    const base = dataFor(conversation());
    for (const deepLink of [
      "/chat/contacts",
      "/chat/invite",
      "/chat/c1?x=1",
      "//evil.example/chat/c1",
      "https://evil.example",
      "/settings",
      "/chat/",
      "/chat/%E0%A4%A",
    ]) {
      expect(decideFwaiChatNotification({ ...base, deepLink }, bobPhone)).toEqual({
        action: "ignore",
      });
    }
    expect(decideFwaiChatNotification({ ...base, deepLink: 3 }, bobPhone)).toEqual({
      action: "ignore",
    });
  });
});

describe("createFwaiChatNotificationRouter", () => {
  it("opens taps for this account and leaves agent notifications alone", () => {
    const identity = identitySource(bobPhone);
    const router = createFwaiChatNotificationRouter(() => identity.source);
    const navigate = vi.fn();
    expect(router.routeResponse(response(dataFor(conversation())), navigate)).toBe(true);
    expect(navigate).toHaveBeenCalledWith("/chat/c1");

    const agent = { environmentId: "env-1", threadId: "t-1", deepLink: "/threads/env-1/t-1" };
    expect(router.routeResponse(response(agent, "agent-1"), navigate)).toBe(false);
    expect(navigate).toHaveBeenCalledTimes(1);
  });

  it("opens every tap in one conversation, though Android gives them one identifier", () => {
    const identity = identitySource(bobPhone);
    const router = createFwaiChatNotificationRouter(() => identity.source);
    const navigate = vi.fn();
    router.routeResponse(response(dataFor(conversation()), "fwai-chat:c1"), navigate);
    router.routeResponse(response(dataFor(conversation()), "fwai-chat:c1"), navigate);
    // Every invitation shares one tag too.
    const invitation = { kind: "invitation", invitationId: "inv-1" } as const;
    const second = { kind: "invitation", invitationId: "inv-2" } as const;
    router.routeResponse(response(dataFor(invitation), "fwai-chat:invitations"), navigate);
    router.routeResponse(response(dataFor(second), "fwai-chat:invitations"), navigate);
    expect(navigate.mock.calls).toEqual([
      ["/chat/c1"],
      ["/chat/c1"],
      ["/chat/invitations/inv-1"],
      ["/chat/invitations/inv-2"],
    ]);
  });

  it("opens one tap once when it is delivered twice (cold start, then the listener)", () => {
    const identity = identitySource(bobPhone);
    const router = createFwaiChatNotificationRouter(() => identity.source);
    const navigate = vi.fn();
    const tap = response(dataFor(conversation()));
    router.routeResponse(tap, navigate);
    expect(router.routeResponse(tap, navigate)).toBe(true);
    expect(navigate).toHaveBeenCalledTimes(1);
  });

  it("swallows another account's tap without navigating", () => {
    const identity = identitySource({ ...bobPhone, account: signedIn("carol") });
    const router = createFwaiChatNotificationRouter(() => identity.source);
    const navigate = vi.fn();
    expect(router.routeResponse(response(dataFor(conversation())), navigate)).toBe(true);
    expect(navigate).not.toHaveBeenCalled();
  });

  it("holds a cold-start tap until the stored account and device id load, then checks them", () => {
    const identity = identitySource({ account: { status: "loading" }, deviceId: undefined });
    const router = createFwaiChatNotificationRouter(() => identity.source);
    const navigate = vi.fn();
    router.routeResponse(response(dataFor(conversation())), navigate);
    identity.set({ account: signedIn("bob"), deviceId: undefined });
    expect(navigate).not.toHaveBeenCalled();
    identity.set(bobPhone);
    expect(navigate).toHaveBeenCalledWith("/chat/c1");
    expect(identity.listeners.size).toBe(0);

    const other = identitySource({ account: { status: "loading" }, deviceId: "phone-1" });
    const otherRouter = createFwaiChatNotificationRouter(() => other.source);
    otherRouter.routeResponse(response(dataFor(conversation())), navigate);
    other.set({ account: signedIn("carol"), deviceId: "phone-1" });
    expect(navigate).toHaveBeenCalledTimes(1);
    expect(other.listeners.size).toBe(0);
  });

  it("keeps only the latest waiting tap", () => {
    const identity = identitySource({ account: { status: "loading" }, deviceId: "phone-1" });
    const router = createFwaiChatNotificationRouter(() => identity.source);
    const navigate = vi.fn();
    router.routeResponse(response(dataFor(conversation())), navigate);
    router.routeResponse(
      response(dataFor({ kind: "invitation", invitationId: "inv-1" }), "fwai-chat:invitations"),
      navigate,
    );
    identity.set(bobPhone);
    expect(navigate.mock.calls).toEqual([["/chat/invitations/inv-1"]]);
  });

  it("hides in the foreground another account's notification and the conversation on screen", () => {
    const identity = identitySource(bobPhone);
    const router = createFwaiChatNotificationRouter(() => identity.source);
    const notification = response(dataFor(conversation())).notification;
    expect(router.hidesInForeground(notification)).toBe(false);
    router.setPathname("/chat/c1");
    expect(router.hidesInForeground(notification)).toBe(true);
    router.setPathname("/chat/c2");
    expect(router.hidesInForeground(notification)).toBe(false);
    identity.set({ ...bobPhone, account: signedIn("carol") });
    expect(router.hidesInForeground(notification)).toBe(true);
    expect(router.hidesInForeground({ request: { content: { data: { threadId: "x" } } } })).toBe(
      false,
    );
  });
});

describe("fwaiChatTapKey", () => {
  it("keys a tap by its push id, falling back to the identifier", () => {
    const data = dataFor(conversation());
    expect(fwaiChatTapKey(response(data))).toBe(`push:${data.pushId}`);
    expect(fwaiChatTapKey(response({ environmentId: "fwai-chat" }, "n-9"))).toBe("id:n-9");
    expect(fwaiChatTapKey(null)).toBeNull();
  });
});

describe("androidForegroundChatNotification", () => {
  const remote = (data: unknown, title = "alice", body = "lunch?") => ({
    request: {
      identifier: "fwai-chat:c1",
      content: { title, body, data },
      trigger: { type: "push" },
    },
  });

  it("posts a local copy of a chat push that arrives while the app is in front", () => {
    const data = dataFor(conversation());
    expect(androidForegroundChatNotification(remote(data), "active")).toEqual({
      identifier: "fwai-chat:c1",
      content: {
        title: "alice",
        body: "lunch?",
        data: { ...data, fwaiLocal: true },
        sound: "default",
      },
      trigger: { channelId: "fwai-chat" },
    });
  });

  it("R136: keeps the push's identifier, so a conversation's copies replace each other", () => {
    const first = androidForegroundChatNotification(remote(dataFor(conversation())), "active");
    const second = androidForegroundChatNotification(
      remote(dataFor(conversation()), "alice", "still there?"),
      "active",
    );
    expect(first?.identifier).toBe("fwai-chat:c1");
    expect(second?.identifier).toBe(first?.identifier);
    const unnamed = remote(dataFor(conversation()));
    const { identifier: _identifier, ...request } = unnamed.request;
    expect(androidForegroundChatNotification({ request }, "active")).not.toHaveProperty(
      "identifier",
    );
  });

  it("leaves alone the local copy, agent pushes, the background and empty pushes", () => {
    const data = dataFor(conversation());
    expect(
      androidForegroundChatNotification(remote({ ...data, fwaiLocal: true }), "active"),
    ).toBeNull();
    expect(
      androidForegroundChatNotification(remote({ environmentId: "env-1" }), "active"),
    ).toBeNull();
    expect(androidForegroundChatNotification(remote(data), "background")).toBeNull();
    expect(androidForegroundChatNotification(remote(data, "", ""), "active")).toBeNull();
    expect(
      androidForegroundChatNotification(
        {
          request: { content: { title: "a", body: "b", data }, trigger: { type: "timeInterval" } },
        },
        "active",
      ),
    ).toBeNull();
  });
});

describe("notificationData", () => {
  it("reads the data of a notification and of a tap's response", () => {
    expect(notificationData(response({ a: 1 }))).toEqual({ a: 1 });
    expect(notificationData(response({ a: 1 }).notification)).toEqual({ a: 1 });
    expect(notificationData(null)).toBeNull();
    expect(notificationData({ notification: { request: {} } })).toBeNull();
  });
});

describe("pushLocaleToReport", () => {
  const ready = {
    loaded: true,
    signedIn: true,
    enabled: true,
    saving: false,
    pushLocale: "en" as string | null,
  };

  it("reports the app's language once it differs from the relay's", () => {
    expect(pushLocaleToReport({ preferences: ready, locale: "zh", alreadyAsked: null })).toBe("zh");
    expect(pushLocaleToReport({ preferences: ready, locale: "en", alreadyAsked: null })).toBeNull();
    expect(pushLocaleToReport({ preferences: ready, locale: "zh", alreadyAsked: "zh" })).toBeNull();
  });

  it("waits for the relay's answer, a signed-in account, messages on and no write in flight", () => {
    for (const change of [
      { loaded: false },
      { signedIn: false },
      { enabled: false },
      { saving: true },
    ]) {
      expect(
        pushLocaleToReport({
          preferences: { ...ready, ...change },
          locale: "zh",
          alreadyAsked: null,
        }),
      ).toBeNull();
    }
  });
});

describe("chatNotificationsToAllow", () => {
  const on = { loaded: true, signedIn: true, enabled: true };

  it("asks once per account when messages are on, though they were turned on elsewhere", () => {
    // The phone's own switch was never touched: the relay says messages are on (from the web).
    expect(
      chatNotificationsToAllow({ preferences: on, userId: "bob", alreadyAllowedFor: null }),
    ).toBe("bob");
    expect(
      chatNotificationsToAllow({ preferences: on, userId: "bob", alreadyAllowedFor: "bob" }),
    ).toBeNull();
    expect(
      chatNotificationsToAllow({ preferences: on, userId: "carol", alreadyAllowedFor: "bob" }),
    ).toBe("carol");
  });

  it("waits for the relay's answer, a signed-in account and messages on", () => {
    for (const change of [{ loaded: false }, { signedIn: false }, { enabled: false }]) {
      expect(
        chatNotificationsToAllow({
          preferences: { ...on, ...change },
          userId: "bob",
          alreadyAllowedFor: null,
        }),
      ).toBeNull();
    }
    expect(
      chatNotificationsToAllow({ preferences: on, userId: null, alreadyAllowedFor: null }),
    ).toBeNull();
  });
});
