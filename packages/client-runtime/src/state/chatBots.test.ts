import type { ChatBot, ChatBotDeliverySummary, ChatMessage } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  chatBotBoundThreadIds,
  chatBotThreadBindings,
  chatBotThreadDetail,
  chatBotThreadStatus,
  chatBotThreadLabel,
  chatBotCandidateThreads,
  chatBotDeliveryThreadOf,
  chatCanOpenReplySideChat,
  chatBotFailureNoteText,
  chatBotFailureNotices,
  chatBotMentionNoticeText,
  chatBotOfflineNoteText,
  chatBotOfflineNotices,
  chatBotOpenChainOf,
  chatBotReplyDurationMs,
  chatBotReplyRunView,
  chatBotRunView,
  chatBotWorkDeliveries,
  chatCanCancelDelivery,
  chatCanConfirmSchedule,
  chatCanManageSchedule,
  chatCanRemoveBot,
  chatCanReviewApproval,
  chatCanStopChain,
  chatBotPausable,
  chatBotTakesRequests,
  chatExternalCount,
  chatFormatDuration,
} from "./chatBots.ts";

const at = (second: number) =>
  `2026-12-05T10:${String(Math.floor(second / 60)).padStart(2, "0")}:${String(second % 60).padStart(2, "0")}.000Z`;

function bot(id: string, ownerUserId: string, name: string): ChatBot {
  return {
    id,
    conversationId: "g1",
    name,
    ownerUserId,
    ownerUsername: ownerUserId.replace("usr_", ""),
    environmentId: "env" as ChatBot["environmentId"],
    threadId: `t-${id}` as ChatBot["threadId"],
    status: "active",
    pausedReason: null,
    policy: {
      mentionPolicy: "all_members",
      selectedUserIds: [],
      runtimeModeCeiling: null,
      allowSchedules: true,
    },
    createdSeq: 1,
    lastReplySeq: null,
    createdAt: at(0),
  };
}

function message(
  seq: number,
  authorKind: ChatMessage["authorKind"],
  authorId: string,
  replyToSeq: number | null,
  second: number,
  extra: Partial<ChatMessage> = {},
): ChatMessage {
  return {
    conversationId: "g1",
    seq,
    authorKind,
    authorId,
    authorUsername: authorKind === "user" ? authorId.replace("usr_", "") : null,
    clientMessageId: null,
    body: "",
    mentions: [],
    replyToSeq,
    createdAt: at(second),
    ...extra,
  };
}

function delivery(extra: Partial<ChatBotDeliverySummary>): ChatBotDeliverySummary {
  return {
    id: "d1",
    botId: "b2",
    chainId: "c1",
    hop: 2,
    triggerSeq: 2,
    rootUserId: "usr_bob",
    state: "running",
    createdAt: at(0),
    updatedAt: at(0),
    ...extra,
  };
}

const bots = [bot("b1", "usr_lin", "Reviewer"), bot("b2", "usr_lin", "Builder")];

describe("chatBotRunView", () => {
  // bob mentions Reviewer, whose reply wakes Builder, whose reply wakes Reviewer again.
  const messages = new Map(
    [
      message(1, "user", "usr_bob", null, 0),
      message(2, "bot", "b1", 1, 38),
      message(3, "bot", "b2", 2, 160),
      message(4, "bot", "b1", 3, 200),
    ].map((it) => [it.seq, it]),
  );

  it("names the person who mentioned it, at hop 1", () => {
    expect(chatBotRunView(1, messages, bots)).toEqual({
      trigger: { kind: "user", userId: "usr_bob", username: "bob" },
      hop: 1,
    });
  });

  it("names the AI that woke it and the person who started the chain", () => {
    expect(chatBotRunView(3, messages, bots)).toEqual({
      trigger: {
        kind: "agent",
        botId: "b2",
        botName: "Builder",
        root: { userId: "usr_bob", username: "bob" },
      },
      hop: 3,
    });
  });

  it("says nothing it cannot see: a trigger or chain start outside the loaded page", () => {
    expect(chatBotRunView(9, messages, bots)).toEqual({ trigger: null, hop: null });
    const partial = new Map([[3, messages.get(3)!]]);
    expect(chatBotRunView(3, partial, bots)).toEqual({
      trigger: { kind: "agent", botId: "b2", botName: "Builder", root: null },
      hop: null,
    });
  });

  it("names a scheduled task and its creator", () => {
    const fired = message(5, "system", "system", null, 0, {
      system: {
        type: "schedule_fired",
        actor: { userId: "usr_alice", username: "alice" },
        scheduleName: "Daily PR sweep",
      },
    });
    expect(chatBotRunView(5, new Map([[5, fired]]), bots)).toEqual({
      trigger: {
        kind: "schedule",
        scheduleName: "Daily PR sweep",
        creator: { userId: "usr_alice", username: "alice" },
      },
      hop: 1,
    });
  });

  it("times a reply from its trigger", () => {
    expect(chatBotReplyDurationMs(messages.get(2)!, messages)).toBe(38_000);
    expect(chatBotReplyDurationMs(messages.get(3)!, messages)).toBe(122_000);
  });
});

describe("chatBotReplyRunView", () => {
  const messages = new Map(
    [message(1, "user", "usr_bob", null, 0), message(2, "bot", "b1", 1, 38)].map((it) => [
      it.seq,
      it,
    ]),
  );
  const recorded = (botRun: NonNullable<ChatMessage["botRun"]>) =>
    message(9, "bot", "b2", 2, 600, { botRun });

  it("takes hop and trigger from the relay's record over the timeline", () => {
    const reply = recorded({
      deliveryId: "d9",
      hop: 4,
      trigger: {
        kind: "agent",
        botId: "b1",
        botName: "Old name",
        ownerUserId: "usr_lin",
        ownerUsername: "lin",
      },
      rootUserId: "usr_amy",
      rootUsername: "amy",
      finishedAt: at(600),
    });
    expect(chatBotReplyRunView(reply, messages, bots)).toEqual({
      trigger: {
        kind: "agent",
        botId: "b1",
        botName: "Reviewer",
        root: { userId: "usr_amy", username: "amy" },
      },
      hop: 4,
    });
  });

  it("shows the hop alone when the relay keeps who started it from this reader", () => {
    const reply = recorded({ deliveryId: "d9", hop: 3, finishedAt: at(600) });
    expect(chatBotReplyRunView(reply, messages, bots)).toEqual({ trigger: null, hop: 3 });
  });

  it("names a scheduled task's creator from the chain's start", () => {
    const reply = recorded({
      deliveryId: "d9",
      hop: 1,
      trigger: { kind: "schedule", scheduleId: "t1", scheduleName: "Standup" },
      rootUserId: "usr_alice",
      rootUsername: "alice",
      finishedAt: at(600),
    });
    expect(chatBotReplyRunView(reply, messages, bots).trigger).toEqual({
      kind: "schedule",
      scheduleName: "Standup",
      creator: { userId: "usr_alice", username: "alice" },
    });
  });

  it("reads older replies from the timeline", () => {
    expect(chatBotReplyRunView(messages.get(2)!, messages, bots)).toEqual(
      chatBotRunView(1, messages, bots),
    );
  });

  it("times a recorded run from its start, approval waits left out, not from its trigger", () => {
    const reply = recorded({
      deliveryId: "d9",
      hop: 2,
      startedAt: at(300),
      finishedAt: at(500),
      waitedMs: 50_000,
    });
    expect(chatBotReplyDurationMs(reply, messages)).toBe(150_000);
    // No reported start: no time rather than one with the queue in it.
    expect(
      chatBotReplyDurationMs(recorded({ deliveryId: "d9", hop: 2, finishedAt: at(500) }), messages),
    ).toBeNull();
    expect(chatBotReplyDurationMs(messages.get(2)!, messages)).toBe(38_000);
  });
});

describe("chatFormatDuration", () => {
  it("reads like a stopwatch", () => {
    expect(chatFormatDuration(38_000)).toBe("38s");
    expect(chatFormatDuration(124_000)).toBe("2m 04s");
    expect(chatFormatDuration(3_900_000)).toBe("1h 05m");
  });
});

describe("who may act on group AIs", () => {
  it("lets the bot's owner, the chain's starter and group managers cancel a delivery", () => {
    const owned = bots[1];
    expect(chatCanCancelDelivery(delivery({}), owned, "usr_lin", { role: "member" })).toBe(true);
    expect(chatCanCancelDelivery(delivery({}), owned, "usr_bob", { role: "member" })).toBe(true);
    expect(chatCanCancelDelivery(delivery({}), owned, "usr_carol", { role: "admin" })).toBe(true);
    expect(chatCanCancelDelivery(delivery({}), owned, "usr_carol", { role: "member" })).toBe(false);
  });

  it("lets anyone whose AI is on the chain stop it", () => {
    const deliveries = [delivery({})];
    expect(chatCanStopChain("c1", deliveries, bots, "usr_lin", { role: "member" })).toBe(true);
    expect(chatCanStopChain("c1", deliveries, bots, "usr_carol", { role: "member" })).toBe(false);
    expect(chatCanStopChain("c1", deliveries, bots, "usr_carol", { role: "owner" })).toBe(true);
  });

  it("lets the owner or managers remove, and creators manage their schedules", () => {
    expect(chatCanRemoveBot(bots[0]!, "usr_lin", { role: "member" })).toBe(true);
    expect(chatCanRemoveBot(bots[0]!, "usr_bob", { role: "admin" })).toBe(true);
    expect(chatCanRemoveBot(bots[0]!, "usr_bob", { role: "member" })).toBe(false);
    const schedule = { creatorUserId: "usr_alice" };
    expect(chatCanManageSchedule(schedule, bots[0], "usr_alice", { role: "member" })).toBe(true);
    expect(chatCanManageSchedule(schedule, bots[0], "usr_bob", { role: "member" })).toBe(false);
  });

  it("follows the relay's permissions over the role, keeping relation rights", () => {
    const none = { role: "admin" as const, permissions: [] };
    const schedule = { creatorUserId: "usr_alice" };
    const waiting = { confirmedAt: null, prompt: "Post it.", enabled: true, nextAt: at(60) };
    expect(chatCanCancelDelivery(delivery({}), bots[1], "usr_carol", none)).toBe(false);
    expect(chatCanStopChain("c1", [delivery({})], bots, "usr_carol", none)).toBe(false);
    expect(chatCanRemoveBot(bots[0]!, "usr_carol", none)).toBe(false);
    expect(chatCanManageSchedule(schedule, bots[0], "usr_carol", none)).toBe(false);
    expect(chatCanConfirmSchedule(waiting, none)).toBe(false);
    // The bot's owner and the chain's starter keep theirs whatever the list says.
    expect(chatCanRemoveBot(bots[0]!, "usr_lin", { role: "member", permissions: [] })).toBe(true);
    expect(
      chatCanCancelDelivery(delivery({}), bots[1], "usr_bob", { role: "member", permissions: [] }),
    ).toBe(true);

    const removeOnly = { role: "member" as const, permissions: ["chat.bots.remove" as const] };
    expect(chatCanRemoveBot(bots[0]!, "usr_carol", removeOnly)).toBe(true);
    expect(chatCanCancelDelivery(delivery({}), bots[1], "usr_carol", removeOnly)).toBe(false);
    expect(chatCanStopChain("c1", [delivery({})], bots, "usr_carol", removeOnly)).toBe(false);
    expect(chatCanManageSchedule(schedule, bots[0], "usr_carol", removeOnly)).toBe(false);
    expect(chatCanConfirmSchedule(waiting, removeOnly)).toBe(false);

    const confirmOnly = {
      role: "member" as const,
      permissions: ["chat.schedules.confirm" as const],
    };
    expect(chatCanConfirmSchedule(waiting, confirmOnly)).toBe(true);
    expect(chatCanManageSchedule(schedule, bots[0], "usr_carol", confirmOnly)).toBe(false);
  });

  it("still mentions, pauses and retries an AI that reads offline", () => {
    expect(chatBotTakesRequests("active")).toBe(true);
    expect(chatBotTakesRequests("offline")).toBe(true);
    for (const status of ["paused", "invalid", "suspended", "removed"] as const) {
      expect(chatBotTakesRequests(status)).toBe(false);
    }
    expect(chatBotPausable("offline")).toBe(true);
    expect(chatBotPausable("paused")).toBe(true);
    for (const status of ["invalid", "suspended", "removed"] as const) {
      expect(chatBotPausable(status)).toBe(false);
    }
    const offline = bots.map((item) => ({ ...item, status: "offline" as const }));
    const failed = delivery({ state: "failed", hop: 1 });
    const notes = chatBotFailureNotices(
      { bots: offline, deliveries: [], failedDeliveries: [failed], schedules: [] },
      "usr_bob",
      true,
    );
    expect(notes.get(2)![0]!.canRetry).toBe(true);
  });

  it("lets only the group's owner and admins confirm a waiting task that can run", () => {
    const waiting = {
      confirmedAt: null,
      prompt: "Post the summary.",
      enabled: true,
      nextAt: at(60),
    };
    expect(chatCanConfirmSchedule(waiting, { role: "admin" })).toBe(true);
    expect(chatCanConfirmSchedule(waiting, { role: "owner" })).toBe(true);
    expect(chatCanConfirmSchedule(waiting, { role: "member" })).toBe(false);
    // Confirmed already, or from an older relay that does not say.
    expect(chatCanConfirmSchedule({ ...waiting, confirmedAt: at(1) }, { role: "admin" })).toBe(
      false,
    );
    expect(
      chatCanConfirmSchedule({ prompt: "x", enabled: true, nextAt: at(60) }, { role: "admin" }),
    ).toBe(false);
    // Nothing to show yet, or a one-time task whose time passed; a paused one may be confirmed.
    expect(chatCanConfirmSchedule({ ...waiting, prompt: null }, { role: "admin" })).toBe(false);
    expect(chatCanConfirmSchedule({ ...waiting, prompt: " \n" }, { role: "admin" })).toBe(false);
    expect(chatCanConfirmSchedule({ ...waiting, nextAt: null }, { role: "admin" })).toBe(false);
    // A webhook task never has a next time.
    expect(
      chatCanConfirmSchedule({ ...waiting, nextAt: null, schedule: "webhook" }, { role: "admin" }),
    ).toBe(true);
    expect(
      chatCanConfirmSchedule({ ...waiting, enabled: false, nextAt: null }, { role: "admin" }),
    ).toBe(true);
  });

  it("finds the open chain a reply started", () => {
    expect(chatBotOpenChainOf({ seq: 2 }, [delivery({})])).toBe("c1");
    expect(chatBotOpenChainOf({ seq: 3 }, [delivery({})])).toBeNull();
  });
});

describe("settings and notices", () => {
  it("says nothing for a queued AI and never why one was refused", () => {
    expect(chatBotMentionNoticeText("queued", "Reviewer")).toBeNull();
    expect(chatBotMentionNoticeText("paused", "Reviewer")).toBe(
      "Reviewer is paused and did not get this message.",
    );
    expect(chatBotMentionNoticeText("unavailable", "Reviewer")).toBe(
      "Reviewer is not available to you right now.",
    );
  });
});

describe("chatExternalCount", () => {
  it("counts other active members from outside, never the reader", () => {
    const members = [
      { userId: "usr_me", state: "active" },
      { userId: "usr_carol", state: "active" },
      { userId: "usr_dan", state: "left" },
    ];
    expect(chatExternalCount(members, "usr_me", () => true)).toBe(1);
  });
});

describe("chatBotBoundThreadIds", () => {
  it("leaves out only the threads already an AI in this group", () => {
    const bots = [
      { conversationId: "one", threadId: "in-one", status: "active" },
      { conversationId: "two", threadId: "in-two", status: "active" },
      { conversationId: "one", threadId: "removed-from-one", status: "removed" },
      { conversationId: "one", threadId: "in-both", status: "paused" },
      { conversationId: "two", threadId: "in-both", status: "active" },
    ];
    expect([...chatBotBoundThreadIds(bots, "one")].toSorted()).toEqual(["in-both", "in-one"]);
    expect([...chatBotBoundThreadIds(bots, "three")]).toEqual([]);
  });
});

describe("a thread bound in several groups", () => {
  it("keeps one live binding per group and names them all only in the detail", () => {
    const bots = [
      { conversationId: "one", threadId: "t", status: "active" },
      { conversationId: "two", threadId: "t", status: "paused" },
      { conversationId: "three", threadId: "t", status: "removed" },
      { conversationId: "four", threadId: "t", status: "invalid" },
      { conversationId: "one", threadId: "other", status: "active" },
    ];
    expect(chatBotThreadBindings(bots, "t").map((bot) => bot.conversationId)).toEqual([
      "one",
      "two",
    ]);
    expect(chatBotThreadLabel(["Launch"])).toBe("AI in Launch");
    expect(chatBotThreadDetail(["Launch"])).toBe("AI in Launch");
    expect(chatBotThreadLabel(["Launch", "Ops"])).toBe("AI in 2 groups");
    expect(chatBotThreadDetail(["Launch", "Ops"])).toBe("AI in 2 groups: Launch, Ops");
    expect(chatBotThreadStatus([{ status: "paused" }])).toBe("paused");
    expect(chatBotThreadStatus([{ status: "paused" }, { status: "paused" }])).toBe("paused");
    expect(chatBotThreadStatus([{ status: "paused" }, { status: "active" }])).toBeNull();
    expect(chatBotThreadStatus([{ status: "active" }, { status: "active" }])).toBeNull();
  });
});

describe("chatBotCandidateThreads", () => {
  it("leaves out shared, subagent, side chat, workflow step, delegated, personal agent (work too), archived and bound threads", () => {
    const plain = { lineage: { relationshipToParent: null } } as const;
    const threads = [
      { ...plain, id: "ok" },
      { ...plain, id: "fork", lineage: { relationshipToParent: "fork" as const } },
      { ...plain, id: "shared", shareCount: 1 },
      { ...plain, id: "subagent", lineage: { relationshipToParent: "subagent" as const } },
      { ...plain, id: "delegated", delegatedFrom: { environmentId: "e" } },
      { ...plain, id: "personal-agent-1" },
      { ...plain, id: "personal-agent-work-1" },
      { ...plain, id: "archived", archivedAt: "2026-12-05T10:00:00.000Z" },
      { ...plain, id: "bound" },
      // Side chats (a group request's above all) and workflow steps live inside other threads.
      { ...plain, id: "side", lineage: { relationshipToParent: "fork" as const, sideChat: true } },
      {
        ...plain,
        id: "chat-bot-delivery-d1",
        lineage: { relationshipToParent: "fork" as const, sideChat: true },
      },
      { ...plain, id: "chat-bot-delivery-bare" },
      // A topic's side chat, known by its id alone too.
      { ...plain, id: "chat-bot-topic-bare" },
      { ...plain, id: "step", lineage: { relationshipToParent: null, workflowStep: true } },
    ];
    // Work threads a colleague's request started report back to that colleague: left out too.
    expect(chatBotCandidateThreads(threads, new Set(["bound"])).map((it) => it.id)).toEqual([
      "ok",
      "fork",
    ]);
  });
});

describe("chatCanStopChain along the chain", () => {
  it("counts the owners of AIs earlier in the chain, read back from the loaded replies", () => {
    // bob woke lin's Reviewer, whose reply woke carol's Builder, now working.
    const chainBots = [bot("b1", "usr_lin", "Reviewer"), bot("b2", "usr_carol", "Builder")];
    const messages = new Map(
      [message(1, "user", "usr_bob", null, 0), message(2, "bot", "b1", 1, 30)].map((it) => [
        it.seq,
        it,
      ]),
    );
    const open = [delivery({ botId: "b2", triggerSeq: 2, rootUserId: "usr_bob" })];
    expect(chatCanStopChain("c1", open, chainBots, "usr_lin", { role: "member" })).toBe(false);
    expect(chatCanStopChain("c1", open, chainBots, "usr_lin", { role: "member" }, messages)).toBe(
      true,
    );
    expect(chatCanStopChain("c1", open, chainBots, "usr_dan", { role: "member" }, messages)).toBe(
      false,
    );
  });
});

describe("failed AI requests", () => {
  const failed = delivery({
    state: "failed",
    hop: 1,
    failure: { reason: "model_error", detail: "unknown provider for model gpt-6-astra" },
  });
  const group = (extra: Partial<Parameters<typeof chatBotFailureNotices>[0]> = {}) => ({
    bots,
    deliveries: [],
    failedDeliveries: [failed],
    schedules: [{ id: "s1", botId: "b2" }],
    ...extra,
  });

  it("shows the reason, retry and open only to whoever may have them", () => {
    const [ownerNote] = chatBotFailureNotices(group(), "usr_lin", true).get(2)!;
    expect(ownerNote).toMatchObject({
      phase: "failed",
      botName: "Builder",
      failure: failed.failure,
      canRetry: true,
      canOpen: true,
    });
    const [starterNote] = chatBotFailureNotices(group(), "usr_bob", true).get(2)!;
    expect(starterNote).toMatchObject({ canRetry: true, canOpen: false });
    expect(starterNote!.failure?.reason).toBe("model_error");
    const [otherNote] = chatBotFailureNotices(group(), "usr_carol", true).get(2)!;
    expect(otherNote).toMatchObject({ phase: "failed", canRetry: false, canOpen: false });
    expect(otherNote!.failure).toBeUndefined();
    // Someone who left the group, or a dissolved one, retries nothing.
    expect(chatBotFailureNotices(group(), "usr_bob", false).get(2)![0]!.canRetry).toBe(false);
  });

  it("hides retry once the AI is paused or removed, and for a scheduled task's starter", () => {
    const paused = bots.map((item) => ({ ...item, status: "paused" as const }));
    expect(
      chatBotFailureNotices(group({ bots: paused }), "usr_lin", true).get(2)![0]!.canRetry,
    ).toBe(false);
    const removed = bots.map((item) => ({ ...item, status: "removed" as const }));
    const note = chatBotFailureNotices(group({ bots: removed }), "usr_lin", true).get(2)![0]!;
    expect(note).toMatchObject({ canRetry: false, canOpen: false });
    const scheduled = group({ failedDeliveries: [{ ...failed, scheduleId: "s1" }] });
    expect(chatBotFailureNotices(scheduled, "usr_bob", true).get(2)![0]).toMatchObject({
      canRetry: false,
      failure: undefined,
    });
    expect(chatBotFailureNotices(scheduled, "usr_lin", true).get(2)![0]!.canRetry).toBe(true);
    // A spent one-time task is gone, or its run found it gone: nothing to run again.
    const spent = group({ ...scheduled, schedules: [] });
    expect(chatBotFailureNotices(spent, "usr_lin", true).get(2)![0]!.canRetry).toBe(false);
    const gone = group({
      failedDeliveries: [{ ...failed, failure: { reason: "task_gone" } }],
    });
    expect(chatBotFailureNotices(gone, "usr_lin", true).get(2)![0]!.canRetry).toBe(false);
  });

  it("turns into a retrying note while the retry runs, and goes when it is done", () => {
    const retry = delivery({ id: "d2", hop: 1, state: "running", retryOf: "d1", createdAt: at(5) });
    // The failure's own push may still be held when the retry's arrives: the retry wins.
    const running = chatBotFailureNotices(group({ deliveries: [retry] }), "usr_bob", true).get(2)!;
    expect(running).toHaveLength(1);
    expect(running[0]).toMatchObject({ phase: "retrying", canRetry: false });
    expect(chatBotFailureNotices(group({ failedDeliveries: [] }), "usr_bob", true).size).toBe(0);
  });

  it("keeps a retry's work row unless its trigger is shown and not taken back", () => {
    const retry = delivery({ id: "d2", triggerSeq: 2, retryOf: "d1" });
    const plain = delivery({ id: "d3", triggerSeq: 3 });
    const shown = new Map([[2, {}]]);
    expect(chatBotWorkDeliveries([retry, plain], shown).map((item) => item.id)).toEqual(["d3"]);
    // Its trigger outside the loaded page, or recalled: its note is not drawn, so the row stays.
    expect(chatBotWorkDeliveries([retry], new Map()).map((item) => item.id)).toEqual(["d2"]);
    const recalled = new Map([
      [2, { recalled: { userId: "usr_bob", username: "bob", at: at(9) } }],
    ]);
    expect(chatBotWorkDeliveries([retry], recalled).map((item) => item.id)).toEqual(["d2"]);
  });

  it("says whose approval a waiting retry needs, as the work row does", () => {
    const owned = bots[1]!;
    const note = (state: ChatBotDeliverySummary["state"]) => ({
      phase: "retrying" as const,
      botName: "Builder",
      delivery: delivery({ state, retryOf: "d0" }),
    });
    expect(chatBotFailureNoteText(note("running"), owned, "usr_lin")).toEqual({
      text: "Builder is trying again",
      waiting: false,
    });
    expect(chatBotFailureNoteText(note("waiting_for_owner"), owned, "usr_lin")).toEqual({
      text: "Builder · Waiting for your approval",
      waiting: true,
    });
    expect(chatBotFailureNoteText(note("waiting_for_owner"), owned, "usr_bob").text).toBe(
      "Builder · Waiting for lin to approve",
    );
  });

  it("opens the side chat a request ran in, else the AI's thread", () => {
    expect(chatBotDeliveryThreadOf(bots[1]!, "d1", () => true).threadId).toBe(
      "chat-bot-delivery-d1",
    );
    expect(chatBotDeliveryThreadOf(bots[1]!, "d1", () => false).threadId).toBe("t-b2");
  });

  it("lets only the AI's owner open what its request waits on", () => {
    const owned = bots[1]!;
    const waiting = delivery({ state: "waiting_for_owner" });
    expect(chatCanReviewApproval(waiting, owned, "usr_lin")).toBe(true);
    // Whoever asked, and everyone else in the group, sees the status but cannot approve.
    expect(chatCanReviewApproval(waiting, owned, "usr_bob")).toBe(false);
    expect(chatCanReviewApproval(waiting, owned, null)).toBe(false);
    expect(chatCanReviewApproval(delivery({ state: "running" }), owned, "usr_lin")).toBe(false);
    expect(chatCanReviewApproval(waiting, { ...owned, status: "removed" }, "usr_lin")).toBe(false);
  });
});

describe("AIs whose environment is offline", () => {
  // bob asked lin's Builder; carol only reads.
  const offline = { ...bot("b2", "usr_lin", "Builder"), status: "offline" as const };
  const asked = delivery({ id: "d1", triggerSeq: 5, rootUserId: "usr_bob", state: "queued" });
  const notesFor = (
    selfId: string | null,
    deliveries: ReadonlyArray<ChatBotDeliverySummary> = [asked],
    builder: ChatBot = offline,
  ) => chatBotOfflineNotices({ bots: [bots[0]!, builder], deliveries }, selfId);

  it("tells whoever asked, and the owner how to bring it back, while the request waits", () => {
    const starter = notesFor("usr_bob").get(5)!;
    expect(starter.map((note) => note.kind)).toEqual(["starter"]);
    expect(chatBotOfflineNoteText(starter[0]!, null)).toBe(
      "Builder's environment is offline. It will reply once it's back.",
    );
    const owner = notesFor("usr_lin").get(5)!;
    expect(owner.map((note) => note.kind)).toEqual(["owner"]);
    expect(chatBotOfflineNoteText(owner[0]!, "studio")).toBe(
      "Your fwai (studio) is offline. Open fwai or run fwai up and it will reply.",
    );
    expect(chatBotOfflineNoteText(owner[0]!, null)).toBe(
      "Your fwai is offline. Open fwai or run fwai up and it will reply.",
    );
  });

  it("gives nobody else a note, and the owner never the starter's", () => {
    expect(notesFor("usr_carol").size).toBe(0);
    expect(notesFor(null).size).toBe(0);
    const ownAsk = delivery({ id: "d2", triggerSeq: 6, rootUserId: "usr_lin", state: "queued" });
    expect(
      notesFor("usr_lin", [ownAsk])
        .get(6)!
        .map((note) => note.kind),
    ).toEqual(["owner"]);
    // A scheduled task's run has no starter to tell.
    const scheduled = { ...asked, scheduleId: "s1" };
    expect(notesFor("usr_bob", [scheduled]).size).toBe(0);
    expect(notesFor("usr_lin", [scheduled]).size).toBe(1);
  });

  it("goes once the request moves on or the AI is back", () => {
    for (const state of [
      "delivered",
      "running",
      "waiting_for_owner",
      "done",
      "cancelled",
      "expired",
      "failed",
    ] as const) {
      expect(notesFor("usr_bob", [{ ...asked, state }]).size).toBe(0);
      expect(notesFor("usr_lin", [{ ...asked, state }]).size).toBe(0);
    }
    for (const status of ["active", "paused", "suspended", "invalid"] as const) {
      expect(notesFor("usr_bob", [asked], { ...offline, status }).size).toBe(0);
      expect(notesFor("usr_lin", [asked], { ...offline, status }).size).toBe(0);
    }
  });

  it("shows one note per AI under a message, whatever waits for it", () => {
    const again = { ...asked, id: "d3" };
    expect(notesFor("usr_bob", [asked, again]).get(5)).toHaveLength(1);
  });
});

describe("chatCanOpenReplySideChat", () => {
  it("offers the side chat of an AI reply to the AI's owner alone", () => {
    const reply = { botRun: { deliveryId: "d1", hop: 1, finishedAt: "2026-12-18T10:00:00.000Z" } };
    const owner = { ownerUserId: "usr_owner" };
    expect(chatCanOpenReplySideChat(reply, owner, "usr_owner")).toBe(true);
    expect(chatCanOpenReplySideChat(reply, owner, "usr_member")).toBe(false);
    expect(chatCanOpenReplySideChat(reply, owner, null)).toBe(false);
    expect(chatCanOpenReplySideChat(reply, undefined, "usr_owner")).toBe(false);
    // An older relay's reply carries no run; a recalled one carries nothing to open.
    expect(chatCanOpenReplySideChat({}, owner, "usr_owner")).toBe(false);
    expect(
      chatCanOpenReplySideChat(
        {
          ...reply,
          recalled: { userId: "usr_owner", username: null, at: "2026-12-18T10:01:00.000Z" },
        },
        owner,
        "usr_owner",
      ),
    ).toBe(false);
  });
});
