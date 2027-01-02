// fwai: a task result the parent's provider had not read when the server restarted is sent again.
import { assert, describe, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import type { ProviderEventBuilder } from "../../../testkit/story/ProviderEvents.ts";
import { StepFailed } from "../../../testkit/story/Report.ts";
import { Provider, Story, Thread } from "../../../testkit/story/Story.ts";
import { projectionOf } from "../../../testkit/story/ThreadCommands.ts";

const agentWindow = (name: string) =>
  ThreadId.make(`personal-agent-00000000-0000-4000-8000-${name.padStart(12, "0")}`);

/** The parent's provider reports the task result steered into its turn as queued, dropped or read. */
const steeredReport = (
  threadId: ThreadId,
  status: "pending" | "cancelled" | "completed",
): ProviderEventBuilder => ({
  _tag: "ProviderEventBuilder",
  label: `steered report ${status}`,
  threadId,
  build: Effect.fn("fwai.Story.steeredReport")(function* (turn, ctx) {
    const { messages } = yield* projectionOf(ctx.orchestrator, turn.threadId);
    const report = messages.findLast(
      (message) => message.delegatedCompletion !== undefined && message.runId === turn.runId,
    );
    if (report === undefined) {
      return yield* new StepFailed({ message: `${threadId} has no steered report` });
    }
    return {
      events: [
        {
          type: "steer.updated" as const,
          driver: turn.driver,
          threadId: turn.threadId,
          runId: turn.runId,
          messageId: report.id,
          status,
        },
      ],
    };
  }),
});

describe("fwai: delegated results across a restart", () => {
  const story = Story.make({
    name: "fwai-delegated-result-restart",
    continueThreadsAfterServerUpdate: false,
  });

  it.effect.each([
    { before: "queued unread", report: "pending", resent: true },
    { before: "dropped unread", report: "cancelled", resent: true },
    { before: "read", report: "completed", resent: false },
    { before: "queued unread, then Stop", report: "pending", resent: false },
  ] as const)(
    "a result the parent's provider $before at a restart is sent again once: $resent",
    ({ before, report, resent }) => {
      const parent = Thread.ref("result-parent");
      const child = Thread.ref("result-child");
      const stopped = before.endsWith("Stop");
      return story(
        Story.runningTurn(parent, "delegate a review"),
        Story.when(Thread.delegate(parent, "review", { as: child, completionWake: "always" })),
        Story.turnStarts(child),
        Story.emit(Provider.assistantMessage(child, "REVIEW_RESULT")),
        Story.emit(Provider.turnCompleted(child)),
        Story.call(Provider.steerTurn, { threadId: parent, text: /REVIEW_RESULT/ }),
        Story.succeed(Provider.steerTurn),
        Story.emit(Provider.noWait(steeredReport(parent, report))),
        Story.projection(parent, (p) => {
          assert.equal(p.subagents[0]?.completionDelivery?.state, "delivered");
        }),
        ...(stopped
          ? [
              Story.when(Thread.stop(parent)),
              Story.call(Provider.interruptTurn, { threadId: parent }),
            ]
          : []),
        Story.reconcile("startup", { abortInFlightCalls: true }),
        ...(resent
          ? [Story.turnStarts(parent, /REVIEW_RESULT/), Story.emit(Provider.turnCompleted(parent))]
          : []),
        Story.reconcile("startup"),
        Story.projection(parent, (p) => {
          assert.lengthOf(p.runs, resent ? 2 : 1);
          // Nothing stays pending for a later restart to find.
          assert.notInclude(
            p.turnItems.flatMap((item) => (item.type === "notification" ? [item.status] : [])),
            "pending",
          );
        }),
      );
    },
  );

  // The result lands in a later run than the one that delegated, so Stop leaves its cohort open.
  for (const window of [false, true]) {
    it.effect(
      `a result queued unread in a run Stop ended is ${window ? "still" : "not"} sent after a restart${window ? " in the agent's window" : ""}`,
      () => {
        const parent = window ? agentWindow("1244") : Thread.ref("stopped-later-parent");
        const child = Thread.ref(`stopped-later-child-${window}`);
        return story(
          Story.runningTurn(parent, "delegate a review"),
          Story.when(Thread.delegate(parent, "review", { as: child, completionWake: "always" })),
          Story.turnStarts(child),
          Story.emit(Provider.turnCompleted(parent)),
          Story.when(Thread.send(parent, "something else")),
          ...Story.turnStarts(parent, /something else/),
          Story.emit(Provider.assistantMessage(child, "REVIEW_RESULT")),
          Story.emit(Provider.turnCompleted(child)),
          Story.call(Provider.steerTurn, { threadId: parent, text: /REVIEW_RESULT/ }),
          Story.succeed(Provider.steerTurn),
          Story.emit(Provider.noWait(steeredReport(parent, "pending"))),
          Story.when(Thread.interrupt(parent, { holdQueue: true })),
          Story.call(Provider.interruptTurn, { threadId: parent }),
          Story.reconcile("startup", { abortInFlightCalls: true }),
          ...(window
            ? [
                Story.turnStarts(parent, /REVIEW_RESULT/),
                Story.emit(Provider.turnCompleted(parent)),
              ]
            : []),
          Story.reconcile("startup"),
          Story.projection(parent, (p) => {
            assert.lengthOf(p.runs, window ? 3 : 2);
            assert.notInclude(
              p.turnItems.flatMap((item) => (item.type === "notification" ? [item.status] : [])),
              "pending",
            );
          }),
        );
      },
    );
  }
});
