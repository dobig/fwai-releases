import { describe, expect, it } from "vite-plus/test";

import { fwaiChatPushData, parseFwaiChatPushPath } from "./fwaiChatPush.ts";

describe("fwaiChatPush contact requests", () => {
  it("opens a contact request's card and groups its notifications apart", () => {
    const data = fwaiChatPushData({
      userId: "bob",
      deviceId: "phone",
      pushId: "p1",
      target: { kind: "contact_request", requestId: "r/1" },
    });
    expect(data).toMatchObject({
      threadId: "contact-requests",
      deepLink: "/chat/contact-requests/r%2F1",
    });
    expect(parseFwaiChatPushPath(data.deepLink)).toEqual({
      kind: "contact_request",
      requestId: "r/1",
    });
    expect(parseFwaiChatPushPath("/chat/contact-requests/")).toBeNull();
  });
});
