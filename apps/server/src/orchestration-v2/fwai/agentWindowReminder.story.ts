// fwai: the personal agent window's reminder joins only the reply it was sent for.
import { assert, describe, it } from "@effect/vitest";
import { type OrchestrationV2ThreadProjection, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import type { ProviderEventBuilder } from "../../../testkit/story/ProviderEvents.ts";
import { StepFailed } from "../../../testkit/story/Report.ts";
import { Provider, Story } from "../../../testkit/story/Story.ts";
import { type CommandBuilder, projectionOf } from "../../../testkit/story/ThreadCommands.ts";
import {
  AGENT_WINDOW_REMINDER_SUMMARY,
  reminderCommand,
  reminderMessageId,
} from "../../personalAgent/agentWindowReminderCommand.ts";

const WINDOW = ThreadId.make("personal-agent-00000000-0000-4000-8000-000000000741");

/** What the watcher sends 30 seconds into the window's first reply. */
const reminder = (threadId: ThreadId): CommandBuilder => ({
  _tag: "CommandBuilder",
  label: "agent window reminder",
  threadId,
  build: (ctx, id) =>
    projectionOf(ctx.orchestrator, id).pipe(
      Effect.flatMap((projection) => {
        const run = projection.runs[0];
        return run === undefined
          ? Effect.fail(new StepFailed({ message: `${id} has no run` }))
          : Effect.succeed(reminderCommand(id, run.id));
      }),
    ),
});

/** The provider took the reminder (`steer.updated` pending) and has not read it yet. */
const reminderUnread = (threadId: ThreadId): ProviderEventBuilder => ({
  _tag: "ProviderEventBuilder",
  label: "reminder pending",
  threadId,
  build: (turn) =>
    Effect.succeed({
      events: [
        {
          type: "steer.updated" as const,
          driver: turn.driver,
          threadId: turn.threadId,
          runId: turn.runId,
          messageId: reminderMessageId(turn.runId),
          status: "pending" as const,
        },
      ],
    }),
});

/** A tool call the reply is running, which is what the reminder may join. */
const toolRunning = (threadId: ThreadId, status: "running" | "completed" = "running") =>
  Provider.commandItem(threadId, { id: "tool-build", command: "vp run build", status });

const reminderItem = (projection: OrchestrationV2ThreadProjection) =>
  projection.turnItems.find(
    (item) => item.type === "notification" && item.summary === AGENT_WINDOW_REMINDER_SUMMARY,
  );

for (const driver of ["claudeAgent", "codex"] as const) {
  describe(`fwai: the agent window reminder on ${driver}`, () => {
    const story = Story.make({
      name: `fwai-agent-window-reminder-${driver}`,
      providers: { [driver]: { driver } },
    });

    it.effect("is steered into the running reply and shown as a system notice", () =>
      story(
        Story.runningTurn(WINDOW, "refactor the build"),
        Story.emit(toolRunning(WINDOW)),
        Story.when(reminder(WINDOW)),
        Story.call(Provider.steerTurn, { threadId: WINDOW, text: /background task/ }),
        Story.succeed(Provider.steerTurn),
        Story.projection(WINDOW, (p) => {
          const item = reminderItem(p);
          assert.equal(item?.type, "notification");
          assert.equal(
            item?.type === "notification" ? item.summary : undefined,
            AGENT_WINDOW_REMINDER_SUMMARY,
          );
          assert.isFalse(
            p.turnItems.some(
              (other) => other.type === "user_message" && other.text.includes("background task"),
            ),
          );
        }),
        Story.emit(Provider.turnCompleted(WINDOW)),
        Story.runs(WINDOW, ["completed"]),
      ),
    );

    it.effect("left unread when the reply ends is dropped, not run as a new turn", () =>
      story(
        Story.runningTurn(WINDOW, "refactor the build"),
        Story.emit(toolRunning(WINDOW)),
        Story.when(reminder(WINDOW)),
        Story.call(Provider.steerTurn, { threadId: WINDOW }),
        Story.succeed(Provider.steerTurn),
        Story.emit(reminderUnread(WINDOW)),
        Story.projection(WINDOW, (p) => {
          assert.equal(reminderItem(p)?.status, "pending");
        }),
        Story.emit(Provider.turnCompleted(WINDOW)),
        Story.runs(WINDOW, ["completed"]),
        Story.projection(WINDOW, (p) => {
          assert.equal(reminderItem(p)?.status, "cancelled");
        }),
      ),
    );

    it.effect("declined by the reply is dropped, not run as a new turn", () =>
      story(
        Story.runningTurn(WINDOW, "refactor the build"),
        Story.emit(toolRunning(WINDOW)),
        Story.when(reminder(WINDOW)),
        Story.call(Provider.steerTurn, { threadId: WINDOW }),
        Story.fail(Provider.steerTurn, Provider.steerDeclined()),
        Story.runs(WINDOW, ["running"]),
        Story.emit(Provider.turnCompleted(WINDOW)),
        Story.runs(WINDOW, ["completed"]),
        Story.projection(WINDOW, (p) => {
          assert.equal(reminderItem(p)?.status, "cancelled");
        }),
      ),
    );

    it.effect("sent after its tool call ended is dropped, and starts no turn", () =>
      story(
        Story.runningTurn(WINDOW, "refactor the build"),
        Story.emit(toolRunning(WINDOW)),
        Story.emit(toolRunning(WINDOW, "completed")),
        Story.when(reminder(WINDOW)),
        Story.runs(WINDOW, ["running"]),
        Story.projection(WINDOW, (p) => {
          assert.isUndefined(reminderItem(p));
        }),
        Story.emit(Provider.turnCompleted(WINDOW)),
        Story.runs(WINDOW, ["completed"]),
        Story.projection(WINDOW, (p) => {
          assert.isUndefined(reminderItem(p));
        }),
      ),
    );

    it.effect("sent after the reply ended is dropped", () =>
      story(
        Story.runningTurn(WINDOW, "refactor the build"),
        Story.emit(Provider.turnCompleted(WINDOW)),
        Story.runs(WINDOW, ["completed"]),
        Story.when(reminder(WINDOW)),
        Story.runs(WINDOW, ["completed"]),
        Story.projection(WINDOW, (p) => {
          assert.isUndefined(reminderItem(p));
        }),
      ),
    );
  });
}
