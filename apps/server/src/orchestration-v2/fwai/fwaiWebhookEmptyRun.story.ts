// fwai: the note and failure a webhook run that did nothing gets.
import { assert, describe, it } from "@effect/vitest";
import {
  EnvironmentId,
  type OrchestrationV2Command,
  type OrchestrationV2TurnItem,
  ThreadId,
} from "@t3tools/contracts";
import { projectThreadAwarenessV2 } from "@t3tools/shared/agentAwareness";
import * as Effect from "effect/Effect";

import { Provider, Story, Thread } from "../../../testkit/story/Story.ts";
import { projectionOf, type CommandBuilder } from "../../../testkit/story/ThreadCommands.ts";

const emptyRun = (
  threadId: ThreadId,
  outcome: "retrying" | "failed",
  message: string,
  commandKey: string = outcome,
): CommandBuilder => ({
  _tag: "CommandBuilder",
  label: `scheduled_task.empty-run ${outcome}`,
  threadId,
  build: (ctx, tid) =>
    projectionOf(ctx.orchestrator, tid).pipe(
      Effect.map(
        (projection) =>
          ({
            type: "scheduled_task.empty-run",
            commandId: ctx.nextCommandId(`empty-run-${commandKey}`),
            threadId: tid,
            runId: projection.runs.at(-1)!.id,
            outcome,
            message,
          }) as unknown as OrchestrationV2Command,
      ),
    ),
});

const notes = (items: ReadonlyArray<OrchestrationV2TurnItem>) =>
  items.flatMap((item) =>
    item.type === "system_notice"
      ? [`notice:${item.level}:${item.message}`]
      : item.type === "error"
        ? [`error:${item.status}:${item.failure.message}`]
        : [],
  );

describe("fwai: a webhook run that did nothing", () => {
  const story = Story.make({ name: "fwai-webhook-empty-run" });

  it.effect("notes the retry on the completed run and leaves it completed", () => {
    const thread = Thread.ref("empty-retrying");
    return story(
      Story.runningTurn(thread, "review the PR"),
      Story.emit(Provider.assistantMessage(thread, "已退款。")),
      Story.emit(Provider.turnCompleted(thread)),
      Story.when(emptyRun(thread, "retrying", "Sent once more.")),
      Story.when(emptyRun(thread, "retrying", "Sent once more.", "retrying-again")),
      Story.rejected("OrchestratorDispatchError", /already noted/),
      Story.projection(thread, (projection) => {
        assert.equal(projection.runs.at(-1)?.status, "completed");
        assert.deepEqual(notes(projection.turnItems), ["notice:info:Sent once more."]);
      }),
    );
  });

  it.effect("fails the run with the reason, so the thread reads as failed", () => {
    const thread = Thread.ref("empty-failed");
    return story(
      Story.runningTurn(thread, "review the PR"),
      Story.emit(Provider.assistantMessage(thread, "有用信息。")),
      Story.emit(Provider.turnCompleted(thread)),
      Story.when(emptyRun(thread, "failed", "Both attempts ended without doing anything.")),
      Story.projection(thread, (projection) => {
        assert.equal(projection.runs.at(-1)?.status, "failed");
        assert.deepEqual(notes(projection.turnItems), [
          "error:failed:Both attempts ended without doing anything.",
        ]);
      }),
      Story.shell(thread, (shell) => {
        assert.equal(shell.status, "failed");
        // The thread's failure push comes from this state.
        const awareness = projectThreadAwarenessV2({
          environmentId: EnvironmentId.make("environment-local"),
          project: { title: "Project" },
          thread: shell,
        });
        assert.equal(awareness?.phase, "failed");
      }),
    );
  });

  it.effect("refuses a run that has not completed", () => {
    const thread = Thread.ref("empty-running");
    return story(
      Story.runningTurn(thread, "review the PR"),
      Story.when(emptyRun(thread, "failed", "Both attempts ended without doing anything.")),
      Story.rejected("OrchestratorDispatchError", /has not completed/),
      Story.projection(thread, (projection) => {
        assert.equal(projection.runs.at(-1)?.status, "running");
        assert.deepEqual(notes(projection.turnItems), []);
      }),
    );
  });
});
