import { describe, expect, it } from "vite-plus/test";

import { promptLinkAppPath, promptLinkDeepLink } from "./promptLinks.ts";
import { isInviteAppPath } from "./threadInvites.ts";

const token = "abcdefghijklmnopqrstuvwx";

describe("chat invite links", () => {
  it("opens them in the app, from the hosted page or the app scheme", () => {
    expect(promptLinkAppPath(`https://chat.fwaii.com/chat/invite/${token}`)).toBe(
      `/chat/invite/${token}`,
    );
    expect(promptLinkAppPath(`fwai://chat/invite/${token}`)).toBe(`/chat/invite/${token}`);
    expect(promptLinkAppPath(`fwai-dev://chat/invite/${token}/`)).toBe(`/chat/invite/${token}`);
  });

  it("turns the app path back into the app scheme link", () => {
    expect(promptLinkDeepLink(`/chat/invite/${token}`)).toBe(`fwai://chat/invite/${token}`);
    expect(promptLinkDeepLink(`/chat/invite/${token}`, "fwai-dev")).toBe(
      `fwai-dev://chat/invite/${token}`,
    );
    expect(promptLinkAppPath(promptLinkDeepLink(`/chat/invite/${token}`))).toBe(
      `/chat/invite/${token}`,
    );
  });

  it("refuses malformed tokens and other chat paths", () => {
    expect(promptLinkAppPath("https://chat.fwaii.com/chat/invite/short")).toBeNull();
    expect(promptLinkAppPath("fwai://chat/invite/short")).toBeNull();
    expect(promptLinkAppPath("fwai://chat/messages")).toBeNull();
    expect(promptLinkAppPath(`https://elsewhere.example/chat/invite/${token}`)).toBeNull();
  });

  it("lets both invite pages skip the open-in-app landing", () => {
    expect(isInviteAppPath(`/chat/invite/${token}`)).toBe(true);
    expect(isInviteAppPath(`/invite/${token}`)).toBe(true);
    expect(isInviteAppPath("/new?prompt=x")).toBe(false);
  });
});
