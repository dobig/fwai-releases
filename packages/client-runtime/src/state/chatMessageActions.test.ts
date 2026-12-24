import type { ChatConversationSummary, ChatMessage } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { chatMessageActions, chatRecallText } from "./chatMessageActions.ts";

const SENT = "2026-12-05T10:00:00.000Z";
const at = (seconds: number) => Date.parse(SENT) + seconds * 1000;

const group = (
  roles: Record<string, "owner" | "admin" | "member">,
  canSend = true,
): Pick<ChatConversationSummary, "kind" | "canSend" | "members"> => ({
  kind: "group",
  canSend,
  members: Object.entries(roles).map(([userId, role]) => ({
    userId,
    username: userId,
    role,
    state: "active" as const,
  })),
});

const from = (
  authorId: string,
  extra: Partial<Pick<ChatMessage, "authorKind" | "recalled">> = {},
): Pick<ChatMessage, "authorKind" | "authorId" | "createdAt" | "recalled"> => ({
  authorKind: "user",
  authorId,
  createdAt: SENT,
  ...extra,
});

describe("chatMessageActions", () => {
  const roles = { owner: "owner", admin: "admin", ann: "member", bob: "member" } as const;

  it("lets the author recall for two minutes and edit for fifteen", () => {
    const summary = group(roles);
    const actions = (seconds: number) =>
      chatMessageActions({
        message: from("ann"),
        summary,
        selfUserId: "ann",
        nowMs: at(seconds),
      });
    expect(actions(120)).toEqual({ edit: true, recall: true, delete: false });
    expect(actions(121)).toEqual({ edit: true, recall: false, delete: false });
    expect(actions(15 * 60 + 1)).toEqual({ edit: false, recall: false, delete: false });
  });

  it("lets owners and admins delete what they could remove, any time", () => {
    const summary = group(roles);
    const can = (self: string, message: ReturnType<typeof from>) =>
      chatMessageActions({ message, summary, selfUserId: self, nowMs: at(86_400) }).delete;
    expect(can("admin", from("ann"))).toBe(true);
    expect(can("admin", from("owner"))).toBe(false);
    expect(can("owner", from("admin"))).toBe(true);
    expect(can("admin", from("bot-1", { authorKind: "bot" }))).toBe(true);
    expect(can("admin", from("admin"))).toBe(true);
    expect(can("bob", from("ann"))).toBe(false);
    expect(can("owner", from("owner", { authorKind: "system" }))).toBe(false);
  });

  it("R130: lets an AI's owner delete its replies without running the group", () => {
    const summary = group(roles);
    const reply = from("bot-1", { authorKind: "bot" });
    const can = (self: string, botOwnerId: string | null) =>
      chatMessageActions({
        message: reply,
        summary,
        selfUserId: self,
        nowMs: at(86_400),
        botOwnerId,
      }).delete;
    expect(can("ann", "ann")).toBe(true);
    expect(can("ann", "bob")).toBe(false);
    expect(can("ann", null)).toBe(false);
  });

  it("deletes others' messages by the relay's permissions, an AI's owner still its replies", () => {
    const can = (
      self: string,
      permissions: ChatConversationSummary["permissions"],
      message: ReturnType<typeof from>,
      botOwnerId: string | null = null,
    ) =>
      chatMessageActions({
        message,
        summary: { ...group(roles), permissions },
        selfUserId: self,
        nowMs: at(86_400),
        botOwnerId,
      }).delete;
    expect(can("admin", [], from("ann"))).toBe(false);
    expect(can("admin", [], from("bot-1", { authorKind: "bot" }))).toBe(false);
    expect(can("ann", [], from("bot-1", { authorKind: "bot" }), "ann")).toBe(true);
    expect(can("bob", ["chat.messages.recall"], from("bot-1", { authorKind: "bot" }))).toBe(true);
    expect(can("admin", ["chat.messages.recall"], from("ann"))).toBe(true);
    // The target rule stays: a permission reaches only lower roles.
    expect(can("admin", ["chat.messages.recall"], from("owner"))).toBe(false);
  });

  it("offers nothing read-only, in a direct message to the peer, or once taken back", () => {
    const none = { edit: false, recall: false, delete: false };
    expect(
      chatMessageActions({
        message: from("ann"),
        summary: group(roles, false),
        selfUserId: "ann",
        nowMs: at(1),
      }),
    ).toEqual(none);
    expect(
      chatMessageActions({
        message: from("ann"),
        summary: { ...group(roles), kind: "dm" },
        selfUserId: "owner",
        nowMs: at(1),
      }),
    ).toEqual(none);
    expect(
      chatMessageActions({
        message: from("ann", { recalled: { userId: "ann", username: "ann", at: SENT } }),
        summary: group(roles),
        selfUserId: "ann",
        nowMs: at(1),
      }),
    ).toEqual(none);
  });
});

describe("chatRecallText", () => {
  const recall = (userId: string) => ({ userId, username: userId, at: SENT });
  it("says who took it back, and whether they wrote it", () => {
    expect(chatRecallText(recall("ann"), "ann", "ann")).toBe("You recalled a message");
    expect(chatRecallText(recall("ann"), "ann", "bob")).toBe("ann recalled a message");
    expect(chatRecallText(recall("owner"), "ann", "owner")).toBe("You deleted a message");
    expect(chatRecallText(recall("owner"), "ann", "bob")).toBe("owner deleted a message");
  });
});
