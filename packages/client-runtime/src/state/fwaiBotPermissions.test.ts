import { type ChatBotPermissionRequest, EnvironmentId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  fwaiCanWithdrawPermissionCard,
  fwaiPermissionAboveGroupCap,
  fwaiPermissionApproval,
  fwaiPermissionCardOutcome,
  fwaiPermissionCardView,
  fwaiPermissionCardsOfAi,
  fwaiPermissionCeilingNote,
  fwaiPermissionCeilingPlan,
  fwaiPermissionDefaultSelection,
  fwaiPermissionSelectionAfter,
} from "./fwaiBotPermissions.ts";
import type { ChatGroupAccess } from "./chatGroups.ts";

// fwai: how clients shape a group AI's permission card (the permissions design §7); the relay
// decides everything again.

const card = (overrides: Partial<ChatBotPermissionRequest> = {}): ChatBotPermissionRequest =>
  ({
    id: "card-1",
    botId: "bot-1",
    conversationId: "group-1",
    environmentId: "env-B",
    threadId: "thread-B",
    state: "pending",
    requesters: [
      { deliveryId: "d1", rootUserId: "alice", triggerSeq: 10, replySeq: 11, excerpt: "merge" },
    ],
    items: [
      { permission: "fwai.threads.read" },
      { permission: "fwai.pulls.merge" },
      { permission: "chat.schedules.create" },
    ],
    reason: "",
    createdAt: "2026-12-23T00:00:00.000Z",
    expiresAt: "2026-12-23T01:00:00.000Z",
    decidedAt: null,
    ...overrides,
  }) as ChatBotPermissionRequest;

const member: ChatGroupAccess = { role: "member" };
const admin: ChatGroupAccess = { role: "admin" };
const bot = {
  id: "bot-1",
  ownerUserId: "bob",
  environmentId: EnvironmentId.make("env-B"),
  threadId: ThreadId.make("thread-B"),
};

describe("permission card selection", () => {
  it("starts with the plain items checked, never ★ ones or those past the group's cap", () => {
    expect(fwaiPermissionDefaultSelection(card())).toEqual([
      "fwai.threads.read",
      "chat.schedules.create",
    ]);
    expect(fwaiPermissionDefaultSelection(card(), ["chat.messages.send"])).toEqual([
      "fwai.threads.read",
    ]);
    expect(fwaiPermissionAboveGroupCap("chat.schedules.create", ["chat.messages.send"])).toBe(true);
    expect(fwaiPermissionAboveGroupCap("fwai.threads.read", ["chat.messages.send"])).toBe(false);
  });

  it("checks plain items merged in later and drops those no longer asked for", () => {
    const before = [
      { permission: "fwai.threads.read" as const },
      { permission: "fwai.issues.write" as const },
    ];
    const after = [
      { permission: "fwai.threads.read" as const },
      { permission: "fwai.projects.read" as const },
      { permission: "fwai.pulls.merge" as const },
    ];
    expect(fwaiPermissionSelectionAfter(["fwai.issues.write"], before, after)).toEqual([
      "fwai.projects.read",
    ]);
  });

  it("sends ★ ones only for this once, confirmed", () => {
    expect(fwaiPermissionApproval(["fwai.threads.read", "fwai.pulls.merge"], true)).toEqual({
      decision: "approve",
      once: ["fwai.pulls.merge"],
      always: ["fwai.threads.read"],
      confirmHighRisk: ["fwai.pulls.merge"],
    });
  });

  it("adds what is approved for good on the machine side to the ceiling, only that", () => {
    const always = fwaiPermissionApproval(
      ["fwai.threads.read", "fwai.pulls.merge", "chat.messages.send"],
      true,
    );
    const items = [
      { permission: "fwai.threads.read" as const, aboveCap: true },
      { permission: "fwai.pulls.merge" as const, aboveCap: true },
      { permission: "chat.messages.send" as const },
    ];
    // Offline: as the card said. Read now: only what the ceiling truly lacks.
    expect(fwaiPermissionCeilingPlan(always, items, null)).toEqual({
      add: { fwai: ["fwai.threads.read"], mcpServers: [] },
      once: ["fwai.pulls.merge"],
    });
    expect(
      fwaiPermissionCeilingPlan(always, items, { fwai: ["fwai.threads.read"], mcpServers: [] }),
    ).toEqual({ add: null, once: ["fwai.pulls.merge"] });
    // A ceiling lowered since the card was sent is never raised unseen.
    const lowered = [{ permission: "fwai.threads.read" as const }];
    expect(
      fwaiPermissionCeilingPlan(fwaiPermissionApproval(["fwai.threads.read"], true), lowered, {
        fwai: [],
        mcpServers: [],
      }).add,
    ).toEqual({ fwai: ["fwai.threads.read"], mcpServers: [] });
    expect(
      fwaiPermissionCeilingPlan(fwaiPermissionApproval(["fwai.threads.read"], false), items, null),
    ).toEqual({ add: null, once: ["fwai.threads.read"] });
    expect(fwaiPermissionCeilingNote("fwai.threads.read", true, true)).toBe("adds");
    expect(fwaiPermissionCeilingNote("fwai.pulls.merge", true, true)).toBe("once");
    expect(fwaiPermissionCeilingNote("fwai.threads.read", true, false)).toBe("once");
    expect(fwaiPermissionCeilingNote("fwai.threads.read", false, true)).toBeNull();
  });
});

describe("who sees and withdraws a card", () => {
  it("shows the owner all of it, whoever asked or may cancel a waiting line, the rest nothing", () => {
    expect(fwaiPermissionCardView(card(), bot, "bob", member)).toBe("owner");
    expect(fwaiPermissionCardView(card({ items: undefined }), bot, "alice", member)).toBe(
      "waiting",
    );
    expect(fwaiPermissionCardView(card({ items: undefined }), bot, "dave", admin)).toBe("waiting");
    expect(fwaiPermissionCardView(card({ items: undefined }), bot, "carol", member)).toBeNull();
  });

  it("withdraws a waiting card, or an approved one only while its continuation is open", () => {
    expect(fwaiCanWithdrawPermissionCard(card(), bot, "alice", member)).toBe(true);
    expect(fwaiCanWithdrawPermissionCard(card(), bot, "carol", member)).toBe(false);
    const approved = card({
      state: "approved",
      requesters: [
        {
          deliveryId: "d1",
          rootUserId: "alice",
          triggerSeq: 10,
          replySeq: 11,
          continuationDeliveryId: "d2",
        },
      ],
    });
    expect(fwaiCanWithdrawPermissionCard(approved, bot, "alice", member)).toBe(false);
    expect(fwaiCanWithdrawPermissionCard(approved, bot, "alice", member, new Set(["d2"]))).toBe(
      true,
    );
    expect(fwaiCanWithdrawPermissionCard(card({ state: "denied" }), bot, "bob", member)).toBe(
      false,
    );
  });

  it("says who withdrew it", () => {
    const withdrawn = card({
      state: "void",
      end: "cancelled",
      requesters: [
        {
          deliveryId: "d1",
          rootUserId: "alice",
          triggerSeq: 10,
          replySeq: 11,
          cancelledBy: "alice",
          cancelledByUsername: "alice",
        },
      ],
    });
    expect(fwaiPermissionCardOutcome(withdrawn)).toBe("Withdrawn by @alice.");
  });

  it("tells a plain denial, a 30-day one and an ignored card apart", () => {
    expect(fwaiPermissionCardOutcome(card({ state: "denied" }))).toBe("Declined.");
    expect(fwaiPermissionCardOutcome(card({ state: "denied", end: "snoozed" }))).toBe(
      "Declined for 30 days.",
    );
    expect(fwaiPermissionCardOutcome(card({ state: "denied", end: "ignored" }))).toBe("Ignored.");
  });

  it("lists one AI's cards across its groups", () => {
    const elsewhere = card({ id: "card-2", botId: "bot-9", conversationId: "group-2" });
    const other = card({ id: "card-3", botId: "bot-7", threadId: "thread-C" });
    expect(fwaiPermissionCardsOfAi([card(), elsewhere, other], bot).map((row) => row.id)).toEqual([
      "card-1",
      "card-2",
    ]);
  });
});
