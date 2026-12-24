// fwai: Stop in the personal agent's window ends the reply and leaves its delegated tasks running.
import { assert, describe, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";

import type { ProviderEventBuilder } from "../../../testkit/story/ProviderEvents.ts";
import { StepFailed } from "../../../testkit/story/Report.ts";
import { Provider, Story, Thread } from "../../../testkit/story/Story.ts";
import { projectionOf } from "../../../testkit/story/ThreadCommands.ts";
import {
  isAgentWindowThreadId,
  requestThreadId,
  workThreadId,
} from "../../personalAgent/personalAgentPolicy.ts";

const agentWindow = (name: string) =>
  ThreadId.make(`personal-agent-00000000-0000-4000-8000-${name.padStart(12, "0")}`);

/** The provider queued the task report steered into the reply (`steer.updated` pending), unread. */
const steeredReportQueued = (threadId: ThreadId): ProviderEventBuilder => ({
  _tag: "ProviderEventBuilder",
  label: "steered report pending",
  threadId,
  build: Effect.fn("fwai.Story.steeredReportQueued")(function* (turn, ctx) {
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
          status: "pending" as const,
        },
      ],
    };
  }),
});

describe("fwai: Stop in the personal agent's window", () => {
  const story = Story.make({ name: "fwai-personal-agent-stop" });

  it("applies to the window (`personal-agent-<uuid>`) only, not to its other threads", () => {
    assert.isTrue(isAgentWindowThreadId(agentWindow("1")));
    assert.isFalse(isAgentWindowThreadId(requestThreadId("request-1")));
    assert.isFalse(isAgentWindowThreadId(workThreadId("request-1")));
    assert.isFalse(isAgentWindowThreadId(requestThreadId("00000000-0000-4000-8000-000000000001")));
    assert.isFalse(isAgentWindowThreadId("personal-agent-helper-1"));
    assert.isFalse(isAgentWindowThreadId("thread:plain"));
  });

  // Mobile's composer Stop names the run (`run.interrupt`); web's stops the thread (`thread.stop`).
  for (const [client, stop] of [
    ["run.interrupt", (thread: ThreadId) => Thread.interrupt(thread, { holdQueue: true })],
    ["thread.stop", (thread: ThreadId) => Thread.stop(thread)],
  ] as const) {
    it.effect(`${client} ends the reply, keeps the task running and reports its result`, () => {
      const parent = agentWindow(client === "run.interrupt" ? "1" : "5");
      const child = Thread.ref(`agent-task-${client}`);
      return story(
        Story.runningTurn(parent, "look into the build"),
        Story.when(
          Thread.delegate(parent, "fix the build", { as: child, completionWake: "always" }),
        ),
        Story.turnStarts(child, /fix the build/),

        Story.when(stop(parent)),
        Story.turnInterrupts(parent),
        Story.runs(parent, ["interrupted"]),
        Story.runs(child, ["running"]),
        Story.projection(parent, (p) => {
          assert.equal(p.subagents[0]?.status, "running");
          assert.notEqual(p.subagents[0]?.completionDelivery?.state, "disposed");
        }),

        Story.emit(Provider.assistantMessage(child, "BUILD_FIXED")),
        Story.emit(Provider.turnCompleted(child)),
        Story.turnStarts(parent, /BUILD_FIXED/),
        Story.emit(Provider.turnCompleted(parent)),
        Story.runs(parent, ["interrupted", "completed"]),
        Story.projection(parent, (p) => {
          assert.equal(p.subagents[0]?.status, "completed");
          assert.equal(p.subagents[0]?.completionDelivery?.state, "delivered");
        }),
      );
    });
  }

  it.effect("with no reply running, Stop on the waiting tasks still stops them", () => {
    const parent = agentWindow("6");
    const child = Thread.ref("agent-waited-task");
    return story(
      Story.runningTurn(parent, "look into the build"),
      Story.when(Thread.delegate(parent, "fix the build", { as: child, completionWake: "always" })),
      Story.turnStarts(child, /fix the build/),
      Story.emit(Provider.turnCompleted(parent)),

      Story.when(Thread.stop(parent)),
      Story.call(Provider.interruptTurn, { threadId: parent }),
      Story.succeed(Provider.interruptTurn),
      Story.turnInterrupts(child),
      Story.runs(child, ["interrupted"]),
      Story.projection(parent, (p) => {
        assert.notEqual(p.subagents[0]?.status, "running");
      }),
    );
  });

  it.effect("a report queued behind the stopped reply still starts", () => {
    const parent = agentWindow("4");
    const child = Thread.ref("agent-queued-report");
    return story(
      Story.runningTurn(parent, "look into the build"),
      Story.when(Thread.delegate(parent, "fix the build", { as: child, completionWake: "always" })),
      Story.turnStarts(child, /fix the build/),
      Story.emit(Provider.assistantMessage(child, "BUILD_FIXED")),
      Story.emit(Provider.turnCompleted(child)),
      Story.call(Provider.steerTurn, { threadId: parent }),
      Story.fail(Provider.steerTurn, Provider.steerDeclined()),
      Story.runs(parent, ["running", "queued"]),

      Story.when(Thread.interrupt(parent, { holdQueue: true })),
      Story.turnInterrupts(parent),
      Story.turnStarts(parent, /BUILD_FIXED/),
      Story.emit(Provider.turnCompleted(parent)),
      Story.runs(parent, ["interrupted", "completed"]),
      Story.projection(parent, (p) => {
        assert.equal(p.subagents[0]?.completionDelivery?.state, "delivered");
      }),
    );
  });

  it.effect("stopping a report drops only what it carried; the other task still reports", () => {
    const parent = agentWindow("3");
    const first = Thread.ref("agent-report-first");
    const second = Thread.ref("agent-report-second");
    return story(
      Story.runningTurn(parent, "two jobs"),
      Story.when(Thread.delegate(parent, "job one", { as: first, completionWake: "always" })),
      Story.turnStarts(first, /job one/),
      Story.when(Thread.delegate(parent, "job two", { as: second, completionWake: "always" })),
      Story.turnStarts(second, /job two/),
      Story.emit(Provider.turnCompleted(parent)),
      Story.emit(Provider.assistantMessage(first, "JOB_ONE_DONE")),
      Story.emit(Provider.turnCompleted(first)),
      Story.turnStarts(parent, /JOB_ONE_DONE/),

      Story.when(Thread.interrupt(parent, { holdQueue: true })),
      Story.turnInterrupts(parent),
      Story.runs(parent, ["completed", "interrupted"]),
      Story.runs(second, ["running"]),

      Story.emit(Provider.assistantMessage(second, "JOB_TWO_DONE")),
      Story.emit(Provider.turnCompleted(second)),
      Story.turnStarts(parent, /JOB_TWO_DONE/),
      Story.emit(Provider.turnCompleted(parent)),
      Story.runs(parent, ["completed", "interrupted", "completed"]),
      Story.projection(parent, (p) => {
        assert.equal(p.subagents[0]?.completionDelivery?.state, "disposed");
        assert.equal(p.subagents[1]?.completionDelivery?.state, "delivered");
      }),
    );
  });

  // A task that finishes during the reply is steered into it; Stop must not lose that report, and
  // must deliver it once even when the interrupt overtakes the steer and the turn ends first.
  for (const [order, name, stopLands] of [
    [
      "declined before the turn ends",
      "7",
      (parent: ThreadId) => [
        Story.fail(Provider.steerTurn, Provider.steerDeclined()),
        ...Story.turnInterrupts(parent),
      ],
    ],
    [
      "declined after the turn ends",
      "10",
      (parent: ThreadId) => [
        Story.call(Provider.interruptTurn, { threadId: parent }),
        Story.emit(Provider.turnInterrupted(parent)),
        Story.succeed(Provider.interruptTurn),
        Story.fail(Provider.steerTurn, Provider.steerDeclined()),
      ],
    ],
  ] as const) {
    it.effect(
      `a report steered into the reply when Stop lands still wakes the window (${order})`,
      () => {
        const parent = agentWindow(name);
        const first = Thread.ref(`agent-steer-first-${name}`);
        const second = Thread.ref(`agent-steer-second-${name}`);
        return story(
          Story.runningTurn(parent, "two jobs"),
          Story.when(Thread.delegate(parent, "job one", { as: first, completionWake: "always" })),
          Story.turnStarts(first, /job one/),
          Story.when(Thread.delegate(parent, "job two", { as: second, completionWake: "always" })),
          Story.turnStarts(second, /job two/),
          Story.emit(Provider.assistantMessage(first, "JOB_ONE_DONE")),
          Story.emit(Provider.turnCompleted(first)),
          Story.call(Provider.steerTurn, { threadId: parent }),

          Story.when(Thread.interrupt(parent, { holdQueue: true })),
          stopLands(parent),
          Story.turnStarts(parent, /JOB_ONE_DONE/),
          Story.emit(Provider.turnCompleted(parent)),

          Story.emit(Provider.assistantMessage(second, "JOB_TWO_DONE")),
          Story.emit(Provider.turnCompleted(second)),
          Story.turnStarts(parent, /JOB_TWO_DONE/),
          Story.emit(Provider.turnCompleted(parent)),
          Story.runs(parent, ["interrupted", "completed", "completed"]),
          Story.projection(parent, (p) => {
            assert.equal(p.subagents[0]?.completionDelivery?.state, "delivered");
            assert.equal(p.subagents[1]?.completionDelivery?.state, "delivered");
          }),
        );
      },
    );
  }

  it.effect("a report whose steer Stop retired unanswered still wakes the window", () => {
    const parent = agentWindow("9");
    const child = Thread.ref("agent-retired-steer");
    return story(
      Story.runningTurn(parent, "look into the build"),
      Story.when(Thread.delegate(parent, "fix the build", { as: child, completionWake: "always" })),
      Story.turnStarts(child, /fix the build/),
      Story.emit(Provider.assistantMessage(child, "BUILD_FIXED")),
      Story.emit(Provider.turnCompleted(child)),
      Story.call(Provider.steerTurn, { threadId: parent }),

      Story.when(Thread.interrupt(parent, { holdQueue: true })),
      Story.call(Provider.interruptTurn, { threadId: parent }),
      Story.fail(
        Provider.interruptTurn,
        (call) =>
          new ProviderAdapter.ProviderAdapterInterruptError({
            driver: call.driver,
            providerThreadId: call.providerThreadId,
            providerTurnId: call.providerTurnId,
            cause: "Provider turn is not active.",
          }),
      ),
      Story.turnStarts(parent, /BUILD_FIXED/),
      Story.emit(Provider.turnCompleted(parent)),
      Story.runs(parent, ["interrupted", "completed"]),
      Story.projection(parent, (p) => {
        assert.equal(p.subagents[0]?.completionDelivery?.state, "delivered");
      }),
    );
  });

  it.effect("a steered report the reply had not read when stopped still wakes the window", () => {
    const parent = agentWindow("8");
    const child = Thread.ref("agent-unread-steer");
    return story(
      Story.runningTurn(parent, "look into the build"),
      Story.when(Thread.delegate(parent, "fix the build", { as: child, completionWake: "always" })),
      Story.turnStarts(child, /fix the build/),
      Story.emit(Provider.assistantMessage(child, "BUILD_FIXED")),
      Story.emit(Provider.turnCompleted(child)),
      Story.call(Provider.steerTurn, { threadId: parent }),
      Story.succeed(Provider.steerTurn),
      Story.emit(steeredReportQueued(parent)),

      Story.when(Thread.interrupt(parent, { holdQueue: true })),
      Story.turnInterrupts(parent),
      Story.turnStarts(parent, /BUILD_FIXED/),
      Story.emit(Provider.turnCompleted(parent)),
      Story.projection(parent, (p) => {
        assert.equal(p.subagents[0]?.completionDelivery?.state, "delivered");
      }),
    );
  });

  it.effect("stopping one task leaves the others running", () => {
    const parent = agentWindow("2");
    const first = Thread.ref("agent-task-first");
    const second = Thread.ref("agent-task-second");
    return story(
      Story.runningTurn(parent, "two jobs"),
      Story.when(Thread.delegate(parent, "job one", { as: first, completionWake: "always" })),
      Story.turnStarts(first, /job one/),
      Story.when(Thread.delegate(parent, "job two", { as: second, completionWake: "always" })),
      Story.turnStarts(second, /job two/),
      Story.emit(Provider.turnCompleted(parent)),

      // The client's single-task Stop: the parent ends the task, then the child thread stops.
      Story.when(Thread.stopSubagent(parent, first), Thread.stop(first)),
      Story.turnInterrupts(first),
      Story.runs(first, ["interrupted"]),
      Story.runs(second, ["running"]),
      Story.projection(parent, (p) => {
        assert.notEqual(p.subagents[0]?.status, "running");
        assert.equal(p.subagents[1]?.status, "running");
      }),
      // The stopped task reports its end, and the other one keeps going.
      Story.turnStarts(parent, /node:delegated-task/),
      Story.emit(Provider.turnCompleted(parent)),
      Story.runs(second, ["running"]),

      Story.emit(Provider.assistantMessage(second, "JOB_TWO_DONE")),
      Story.emit(Provider.turnCompleted(second)),
      Story.turnStarts(parent, /JOB_TWO_DONE/),
      Story.emit(Provider.turnCompleted(parent)),
    );
  });

  it.effect("in any other thread, Stop still stops the delegated tasks", () => {
    const parent = Thread.ref("plain-parent");
    const child = Thread.ref("plain-task");
    return story(
      Story.runningTurn(parent, "look into the build"),
      Story.when(Thread.delegate(parent, "fix the build", { as: child, completionWake: "always" })),
      Story.turnStarts(child, /fix the build/),

      Story.when(Thread.interrupt(parent, { holdQueue: true })),
      Story.turnInterrupts(parent),
      Story.turnInterrupts(child),
      Story.projection(parent, (p) => {
        assert.equal(p.subagents[0]?.completionDelivery?.state, "disposed");
      }),
    );
  });
});
