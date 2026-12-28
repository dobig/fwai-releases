import type { ToolCallVisibility } from "@t3tools/contracts";
import {
  PLAIN_THREAD_ID,
  SHORT_CI_RESULT,
  SHORT_REVIEW_RESULT,
  botTaskScenarioBuilder,
  resultThenToolsThenSignOff,
  secondTaskJoinsFirstWake,
  secondWakeQueuedEarly,
  steerBeforeNextNotice,
  taskRowAfterResult,
  twoMessagesTwoWakes,
  twoTasksOneMessage,
} from "@t3tools/client-runtime/fwai/bot-task-results-scenarios";
import { describe, expect, it } from "vite-plus/test";

import { deriveMessagesTimelineRows } from "../components/chat/MessagesTimeline.logic";
import { deriveTimelineEntriesFromVisibleTurnItems } from "../session-logic";

type Scenario = ReturnType<typeof botTaskScenarioBuilder>;

function shown(scenario: Scenario, toolCallVisibility: ToolCallVisibility = "showAll") {
  const rows = deriveMessagesTimelineRows({
    timelineEntries: deriveTimelineEntriesFromVisibleTurnItems({
      visibleTurnItems: scenario.projected(),
      optimisticMessages: [],
    }),
    latestRun: scenario.latestRun(),
    isWorking: false,
    activeTurnStartedAt: null,
    turnDiffSummaries: [],
    supportsConversationRollback: false,
    toolCallVisibility,
  });
  return {
    replies: rows.flatMap((row) =>
      row.kind === "message" && row.message.role === "assistant" ? [String(row.message.id)] : [],
    ),
    ids: rows.map((row) => row.id),
  };
}

describe("fwai Bot window task results (web timeline)", () => {
  it.each([
    ["long", undefined],
    ["short", SHORT_CI_RESULT],
  ])("keeps a %s first result when one message's tasks finish one by one", (_, firstResult) => {
    for (const visibility of ["showAll", "zen"] as const) {
      const { replies } = shown(twoTasksOneMessage({ firstResult }), visibility);
      expect(replies).toEqual(["started", "ci-result", "review-result"]);
    }
  });

  it("keeps a short result when the next task finished during it and joined the same turn", () => {
    for (const visibility of ["showAll", "zen"] as const) {
      const { replies } = shown(
        secondTaskJoinsFirstWake({ firstResult: SHORT_CI_RESULT }),
        visibility,
      );
      expect(replies).toEqual(["started-ci", "started-review", "ci-result", "review-result"]);
    }
  });

  it("keeps a result the wake followed with more tools, and still folds narration and tools", () => {
    const { replies, ids } = shown(resultThenToolsThenSignOff());
    expect(replies).toEqual(["started", "ci-result", "sign-off"]);
    expect(ids.some((id) => id.includes("read-log") || id.includes("open-pr"))).toBe(false);
    expect(shown(resultThenToolsThenSignOff(), "zen").replies).toEqual([
      "started",
      "ci-result",
      "sign-off",
    ]);
  });

  it("gives each task's wake its own turn in the Bot window only", () => {
    const notices = (ids: ReadonlyArray<string>) =>
      ids.filter((id) => id.endsWith("ci-done") || id.endsWith("review-done")).length;
    expect(notices(shown(twoTasksOneMessage()).ids)).toBe(2);
    expect(notices(shown(twoTasksOneMessage({ threadId: PLAIN_THREAD_ID })).ids)).toBe(0);
  });

  it("keeps the first result when the next wake was queued and its notice landed first", () => {
    expect(shown(secondWakeQueuedEarly({ firstResult: SHORT_CI_RESULT })).replies).toEqual([
      "started",
      "ci-result",
      "review-result",
    ]);
  });

  it("looks past a task's own row that lands between the result and the next notice", () => {
    expect(shown(taskRowAfterResult({ firstResult: SHORT_CI_RESULT })).replies).toEqual([
      "started-ci",
      "started-review",
      "ci-result",
      "review-result",
    ]);
  });

  it("stops at a steer between the result and the next notice", () => {
    expect(shown(steerBeforeNextNotice({ firstResult: SHORT_CI_RESULT })).replies).toEqual([
      "started",
      "review-result",
    ]);
  });

  it("leaves other threads to upstream's rules", () => {
    const plain = { threadId: PLAIN_THREAD_ID };
    expect(shown(twoTasksOneMessage({ ...plain, firstResult: SHORT_CI_RESULT })).replies).toEqual([
      "review-result",
    ]);
    expect(
      shown(secondTaskJoinsFirstWake({ ...plain, firstResult: SHORT_CI_RESULT })).replies,
    ).toEqual(["started-ci", "started-review", "review-result"]);
    expect(shown(resultThenToolsThenSignOff(plain)).replies).toEqual(["sign-off"]);
    // Upstream keeps a long answer a later wake followed.
    expect(shown(twoTasksOneMessage(plain)).replies).toEqual(["ci-result", "review-result"]);
  });

  it("changes nothing when each message's task reports in its own wake", () => {
    for (const threadId of [undefined, PLAIN_THREAD_ID]) {
      expect(
        shown(twoMessagesTwoWakes({ threadId, firstResult: SHORT_CI_RESULT })).replies,
      ).toEqual(["started-ci", "started-review", "ci-result", "review-result"]);
    }
  });

  it("keeps one reply for a wake that reports several tasks", () => {
    const scenario = botTaskScenarioBuilder()
      .prompt("ask", { runId: "launch", second: 0 }, "Check CI and review PR #12.")
      .task("ci", { runId: "launch", second: 2 })
      .task("review", { runId: "launch", second: 3 })
      .reply("started", { runId: "launch", second: 4 }, "I started two tasks.")
      .taskDone("both-done", ["ci", "review"], { runId: "wake", second: 60 })
      .reply("narration", { runId: "wake", second: 61 }, "Both finished; reading the logs.")
      .command("read-log", { runId: "wake", second: 62 })
      .reply("both-results", { runId: "wake", second: 64 }, SHORT_REVIEW_RESULT);
    expect(shown(scenario).replies).toEqual(["started", "both-results"]);
  });

  it("keeps final answers either way", () => {
    for (const threadId of [undefined, PLAIN_THREAD_ID]) {
      const scenario = botTaskScenarioBuilder(threadId)
        .prompt("ask", { runId: "launch", second: 0 }, "Check CI and review PR #12.")
        .task("ci", { runId: "launch", second: 2 })
        .task("review", { runId: "launch", second: 3 })
        .reply("started", { runId: "launch", second: 4 }, "Started.", "final_answer")
        .taskDone("ci-done", ["ci"], { runId: "wake-ci", second: 60 })
        .reply("ci-result", { runId: "wake-ci", second: 62 }, SHORT_CI_RESULT, "final_answer")
        .taskDone("review-done", ["review"], { runId: "wake-review", second: 120 })
        .reply(
          "review-result",
          { runId: "wake-review", second: 122 },
          SHORT_REVIEW_RESULT,
          "final_answer",
        );
      expect(shown(scenario).replies).toEqual(["started", "ci-result", "review-result"]);
    }
  });
});
