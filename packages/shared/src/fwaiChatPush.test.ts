import { describe, expect, it } from "vite-plus/test";

import {
  type FwaiChatPushTarget,
  fwaiChatPushData,
  fwaiChatPushPath,
  fwaiChatPushRecipient,
  parseFwaiChatPushPath,
  readFwaiChatPushData,
} from "./fwaiChatPush.ts";

describe("fwaiChatPush", () => {
  it("parses back every path it writes, escaping included", () => {
    const targets: ReadonlyArray<FwaiChatPushTarget> = [
      { kind: "conversation", conversationId: "a/b c" },
      { kind: "invitation", invitationId: "inv?1" },
      { kind: "thread", environmentId: "env#1", threadId: "thread/2" },
    ];
    for (const target of targets) {
      expect(parseFwaiChatPushPath(fwaiChatPushPath(target))).toEqual(target);
    }
  });

  it("hashes the recipient so the push services never see the account id", () => {
    const tag = fwaiChatPushRecipient("user-123", "phone-1");
    expect(tag).toMatch(/^[0-9a-f]{32}$/);
    expect(tag).not.toContain("user-123");
    expect(fwaiChatPushRecipient("user-124", "phone-1")).not.toBe(tag);
    // The same account on another phone gets another tag.
    expect(fwaiChatPushRecipient("user-123", "phone-2")).not.toBe(tag);
  });

  it("reads only chat data, and only for the account it names", () => {
    const bob = { userId: "bob", deviceId: "phone-1" };
    const data = fwaiChatPushData({
      ...bob,
      pushId: "p1",
      target: { kind: "conversation", conversationId: "c1" },
    });
    expect(data.pushId).toBe("p1");
    expect(readFwaiChatPushData(data, bob)).toEqual({ action: "open", path: "/chat/c1" });
    expect(readFwaiChatPushData(data, { ...bob, userId: "alice" })).toEqual({ action: "ignore" });
    expect(readFwaiChatPushData(data, { ...bob, deviceId: "phone-2" })).toEqual({
      action: "ignore",
    });
    expect(readFwaiChatPushData(data, null)).toEqual({ action: "ignore" });
    expect(readFwaiChatPushData({ ...data, environmentId: "env-1" }, bob)).toBeNull();
    expect(readFwaiChatPushData(null, bob)).toBeNull();
  });

  it("opens an approval's side chat, while older phones open the bound thread", () => {
    const bob = { userId: "bob", deviceId: "phone-1" };
    const data = fwaiChatPushData({
      ...bob,
      pushId: "p2",
      target: {
        kind: "thread",
        environmentId: "env-1",
        threadId: "thread-bot",
        sideChatThreadId: "chat-bot-delivery-d1",
      },
    });
    expect(data.deepLink).toBe("/threads/env-1/thread-bot");
    expect(readFwaiChatPushData(data, bob)).toEqual({
      action: "open",
      path: "/threads/env-1/chat-bot-delivery-d1",
    });
    // What a phone from before the field reads: the deep link alone.
    expect(parseFwaiChatPushPath(data.deepLink)).toEqual({
      kind: "thread",
      environmentId: "env-1",
      threadId: "thread-bot",
    });
    // From a relay from before the field: the bound thread.
    const { sideChatThreadId: _side, ...older } = data;
    expect(readFwaiChatPushData(older, bob)).toEqual({
      action: "open",
      path: "/threads/env-1/thread-bot",
    });
  });
});
