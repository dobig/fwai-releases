// fwai: the note a finished delegated task gets when its worktree is kept.
import { assert, describe, it } from "@effect/vitest";
import { type OrchestrationV2Command, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import { Provider, Story, Thread } from "../../../testkit/story/Story.ts";
import { projectionOf, type CommandBuilder } from "../../../testkit/story/ThreadCommands.ts";

const worktreeKept = (parent: ThreadId, reason: string): CommandBuilder => ({
  _tag: "CommandBuilder",
  label: `delegated_task.worktree-kept ${JSON.stringify(reason)}`,
  threadId: parent,
  build: (ctx, tid) =>
    projectionOf(ctx.orchestrator, tid).pipe(
      Effect.map(
        (projection) =>
          ({
            type: "delegated_task.worktree-kept",
            commandId: ctx.nextCommandId("worktree-kept"),
            threadId: tid,
            taskId: projection.subagents[0]!.id,
            reason,
          }) as unknown as OrchestrationV2Command,
      ),
    ),
});

describe("fwai: a kept delegated worktree", () => {
  const story = Story.make({ name: "fwai-delegated-worktree" });

  it.effect("adds the reason to the finished task's result once", () => {
    const parent = Thread.ref("kept-parent");
    const child = Thread.ref("kept-child");
    return story(
      Story.runningTurn(parent, "delegate the fix"),
      Story.when(Thread.delegate(parent, "fix it", { as: child, completionWake: "always" })),
      Story.turnStarts(child, /fix it/),
      Story.emit(Provider.turnCompleted(parent)),
      Story.emit(Provider.assistantMessage(child, "FIXED")),
      Story.emit(Provider.turnCompleted(child)),
      Story.turnStarts(parent, /FIXED/),
      Story.emit(Provider.turnCompleted(parent)),
      Story.when(worktreeKept(parent, "2 commits not pushed")),
      Story.when(worktreeKept(parent, "2 commits not pushed")),
      Story.rejected("OrchestratorDispatchError", /already notes its kept worktree/),
      Story.projection(parent, (p) => {
        const task = p.subagents[0];
        assert.equal(task?.status, "completed");
        assert.equal(task?.completionDelivery?.state, "delivered");
        assert.equal(task?.result, "FIXED\n\nWorktree kept: 2 commits not pushed");
      }),
    );
  });
});
