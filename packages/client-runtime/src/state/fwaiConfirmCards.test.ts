import {
  type FwaiConfirmCard,
  FwaiConfirmCardError,
  FwaiConfirmCardId,
  ThreadId,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { describe, expect, it } from "@effect/vitest";

import {
  fwaiApprovalHeading,
  fwaiConfirmCardAccess,
  fwaiConfirmCardAnswerFailure,
  fwaiConfirmCardDecisionOf,
  fwaiConfirmCardIdOf,
  fwaiConfirmCardLines,
  fwaiConfirmCardNeedText,
  fwaiConfirmCardTitle,
  fwaiGroupApprovalCards,
  fwaiConfirmCardPendingApproval,
  fwaiConfirmCardsOfDescendants,
  fwaiConfirmCardsOfDelivery,
  fwaiConfirmCardsOfThread,
} from "./fwaiConfirmCards.ts";

const card = (input: Partial<FwaiConfirmCard> = {}): FwaiConfirmCard => ({
  cardId: FwaiConfirmCardId.make("card-1"),
  threadId: ThreadId.make("thread-1"),
  tool: "t3_mcp_server_update",
  permissions: ["fwai.settings.scripts"],
  lasting: true,
  arguments: '{\n  "name": "github"\n}',
  summary: "English summary",
  createdAt: "2026-12-23T00:00:00.000Z",
  expiresAt: "2026-12-23T01:00:00.000Z",
  ...input,
});

describe("confirm cards on the client", () => {
  it("say who asked, from the structured requester", () => {
    const lines = (requester: FwaiConfirmCard["requester"]) =>
      fwaiConfirmCardLines(card({ requester, permissions: [], lasting: false }))[0];
    expect(lines({ kind: "user", bot: "Helper", person: "@alice", group: "Team" })).toBe(
      '@alice in "Team" asked Helper',
    );
    expect(
      lines({ kind: "schedule", bot: "Helper", person: "@alice", scheduleName: "Daily" }),
    ).toBe('The scheduled task "Daily", made by @alice, asked Helper');
    expect(lines({ kind: "agent", bot: "Helper", person: "@bob", agentName: "Reviewer" })).toBe(
      "Reviewer (another AI), for @bob, asked Helper",
    );
    expect(lines({ kind: "generic" })).toBe("A group chat request asked your AI");
    // What they asked for, in their own words, follows who asked.
    expect(
      lines({
        kind: "user",
        bot: "Helper",
        person: "@alice",
        group: "Team",
        request: "@Helper post the staging numbers",
      }),
    ).toBe('@alice in "Team" asked Helper: @Helper post the staging numbers');
  });

  it("say what approving it needs, in plain words", () => {
    const needs = (input: Partial<FwaiConfirmCard>) =>
      fwaiConfirmCardNeedText(card({ permissions: [], ...input }));
    expect(needs({ tool: "secret_list", need: { kind: "vault-list" } })).toBe(
      "See the names of the entries in your vault (not their values)",
    );
    expect(needs({ need: { kind: "vault-use", name: "GITHUB_TOKEN" } })).toBe(
      'Use "GITHUB_TOKEN" from your vault',
    );
    expect(needs({ need: { kind: "elsewhere", target: "thread" } })).toBe(
      "Reach a thread other than this one",
    );
    expect(needs({ tool: "fwai_code_device_open" })).toBe("Use the tool device open");
    expect(needs({ permissions: ["fwai.settings.scripts"] })).not.toBe("");
    expect(fwaiConfirmCardLines(card({ permissions: [] }))).toContain(
      "Needs: Use the tool mcp server update",
    );
  });

  it("title a group request's card apart from a tool request's, and never by its kind", () => {
    expect(fwaiConfirmCardTitle(card({ deliveryId: "d1" }))).toBe(
      "Group chat request needs your approval",
    );
    expect(fwaiConfirmCardTitle(card())).toBe("Tool request");
    expect(fwaiApprovalHeading({ requestKind: "mcp-elicitation" })).toBe("Tool request");
    expect(fwaiApprovalHeading({ requestKind: "mcp-elicitation", appName: "Linear" })).toBe(
      "Linear",
    );
  });

  it("offer allow for this run on a group request's card only", () => {
    const decisions = (input: Partial<FwaiConfirmCard>) =>
      fwaiConfirmCardPendingApproval(card(input)).options?.map((option) => option.decision);
    expect(decisions({ deliveryId: "d1" })).toEqual(["decline", "acceptForSession", "accept"]);
    expect(decisions({})).toEqual(["decline", "accept"]);
    expect(fwaiConfirmCardDecisionOf("acceptForSession")).toBe("approve_for_run");
    expect(fwaiConfirmCardDecisionOf("accept")).toBe("approve");
    expect(fwaiConfirmCardDecisionOf("decline")).toBe("deny");
    expect(
      fwaiGroupApprovalCards([card(), card({ deliveryId: "d1" })]).map((entry) => entry.deliveryId),
    ).toEqual(["d1"]);
  });

  it("read as an approval whose text holds the card and whose reason is the AI's note", () => {
    const approval = fwaiConfirmCardPendingApproval(
      card({
        question: "Run this repository's pre-push hook?",
        note: "Because\nit is needed",
        truncated: [{ field: "content", omitted: 1200 }],
      }),
    );
    expect(fwaiConfirmCardIdOf(approval.requestId)).toBe("card-1");
    expect(approval.detail).toContain("The agent wants to use mcp server update.");
    expect(approval.detail).toContain("Run this repository's pre-push hook?");
    expect(approval.detail).toContain("keeps working");
    expect(approval.detail).toContain('"name": "github"');
    expect(approval.detail).toContain("content (1200 characters left out)");
    // One line, apart, marked as the AI's.
    expect(approval.reason).toBe(
      "AI's note (written by the AI, not checked): Because it is needed",
    );
  });

  it("leave a push hooks card's question to the push hooks view", () => {
    const pushHooks = card({
      question: "English hooks question",
      pushHooks: { repository: "/repo", hooks: [] } as never,
    });
    expect(fwaiConfirmCardLines(pushHooks).join("\n")).not.toContain("English hooks question");
    expect(fwaiConfirmCardPendingApproval(pushHooks).pushHooks).toBeDefined();
  });

  it("pick a thread's, a delivery's and a parent's children's cards", () => {
    const cards = [
      card(),
      card({ cardId: FwaiConfirmCardId.make("card-2"), threadId: ThreadId.make("child-1") }),
      card({ cardId: FwaiConfirmCardId.make("card-3"), deliveryId: "d1" }),
    ];
    expect(fwaiConfirmCardsOfThread(cards, ThreadId.make("thread-1"))).toHaveLength(2);
    expect(fwaiConfirmCardsOfDelivery(cards, "d1").map((entry) => entry.cardId)).toEqual([
      "card-3",
    ]);
  });

  it("find a descendant's cards by lineage, though the child has no pending request", () => {
    const shell = (
      id: string,
      parentThreadId: string | null,
      lineage: { relationshipToParent?: "subagent"; sideChat?: true } = {},
    ) => ({
      id: ThreadId.make(id),
      title: `Title ${id}`,
      pendingRuntimeRequest: null,
      lineage: {
        parentThreadId: parentThreadId === null ? null : ThreadId.make(parentThreadId),
        relationshipToParent: lineage.relationshipToParent ?? null,
        ...(lineage.sideChat ? { sideChat: true } : {}),
      },
    });
    const threads = [
      shell("parent", null),
      shell("child", "parent", { relationshipToParent: "subagent" }),
      shell("grandchild", "child", { sideChat: true }),
      shell("forked", "parent"),
      shell("other", null),
    ];
    const cards = ["child", "grandchild", "forked", "other", "parent", "missing"].map((id) =>
      card({ cardId: FwaiConfirmCardId.make(`card-${id}`), threadId: ThreadId.make(id) }),
    );
    expect(
      fwaiConfirmCardsOfDescendants(cards, threads, ThreadId.make("parent")).map(
        ({ card: entry, title }) => [entry.cardId, title],
      ),
    ).toEqual([
      ["card-child", "Title child"],
      ["card-grandchild", "Title grandchild"],
    ]);
    expect(fwaiConfirmCardsOfDescendants([], threads, ThreadId.make("parent"))).toEqual([]);
  });

  it("let only the owner answer, never in a shared environment", () => {
    expect(
      fwaiConfirmCardAccess({ canOperate: true, canAnswer: true, sharedEnvironment: false }),
    ).toEqual({ canRespond: true, waitingForOwner: false });
    for (const denied of [
      { canOperate: true, canAnswer: true, sharedEnvironment: true },
      { canOperate: true, canAnswer: false, sharedEnvironment: false },
      { canOperate: false, canAnswer: true, sharedEnvironment: false },
    ]) {
      expect(fwaiConfirmCardAccess(denied)).toEqual({ canRespond: false, waitingForOwner: true });
    }
  });

  it("say why an answer did not arrive", () => {
    const failed = (error: unknown) => AsyncResult.failure(Cause.fail(error));
    expect(fwaiConfirmCardAnswerFailure(AsyncResult.success(undefined))).toBeNull();
    expect(fwaiConfirmCardAnswerFailure(AsyncResult.failure(Cause.interrupt()))).toBeNull();
    expect(
      fwaiConfirmCardAnswerFailure(
        failed(new FwaiConfirmCardError({ reason: "not_found", message: "gone" })),
      ),
    ).toBe("This card was already answered, withdrawn or expired.");
    expect(
      fwaiConfirmCardAnswerFailure(
        failed(new FwaiConfirmCardError({ reason: "not_owner", message: "no" })),
      ),
    ).toBe("Only the environment's owner can answer this card.");
    expect(fwaiConfirmCardAnswerFailure(failed(new Error("socket closed")))).toBe(
      "Your answer was not sent. Check the connection and try again.",
    );
  });
});
