// fwai: a task's permission request reaches the personal agent's window as a turn of its own.
import { assert, describe, it } from "@effect/vitest";
import { RuntimeRequestId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import { StepFailed } from "../../../testkit/story/Report.ts";
import { Provider, Story, Thread } from "../../../testkit/story/Story.ts";
import { type CommandBuilder, projectionOf } from "../../../testkit/story/ThreadCommands.ts";
import { taskApprovalWake } from "./taskApprovalWake.ts";

const WINDOW = ThreadId.make("personal-agent-00000000-0000-4000-8000-000000000144");
const TASK = Thread.ref("window-task");

/** What the watcher sends for a request of the task. */
const wake = (request: string, kind: "decide" | "tell" = "decide"): CommandBuilder => ({
  _tag: "CommandBuilder",
  label: "task approval wake",
  threadId: WINDOW,
  build: (ctx, id) =>
    projectionOf(ctx.orchestrator, id).pipe(
      Effect.flatMap((projection) => {
        const task = projection.subagents[0];
        return task === undefined || task.childThreadId === null
          ? Effect.fail(new StepFailed({ message: `${id} has no task` }))
          : Effect.succeed(
              taskApprovalWake({
                windowId: id,
                task,
                threadId: task.childThreadId,
                request: { id: RuntimeRequestId.make(request) },
                kind,
                supervised: kind === "tell",
                link: "<link>",
              }),
            );
      }),
    ),
});

describe("fwai: a task's permission request", () => {
  const story = Story.make({ name: "fwai-task-approval-wake" });

  it.effect("joins the window's reply, and starts one when the window is idle", () =>
    story(
      Story.runningTurn(WINDOW, "fix the build"),
      Story.when(Thread.delegate(WINDOW, "fix the build in a", { as: TASK })),
      Story.turnStarts(TASK, /fix the build in a/),
      Story.emit(Provider.approvalRequest(TASK, { id: "first" })),
      Story.when(wake("first")),
      Story.call(Provider.steerTurn, { threadId: WINDOW, text: /waits for permission/ }),
      Story.succeed(Provider.steerTurn),
      Story.emit(Provider.turnCompleted(WINDOW)),
      Story.runs(WINDOW, ["completed"]),
      Story.when(wake("second")),
      Story.turnStarts(WINDOW, /waits for permission/),
      Story.projection(WINDOW, (p) => {
        const notices = p.turnItems.filter(
          (item) => item.type === "notification" && /asks for permission/.test(item.summary),
        );
        assert.lengthOf(notices, 2);
      }),
    ),
  );

  it.effect("one only the user answers never joins a reply to something else they said", () =>
    story(
      Story.runningTurn(WINDOW, "fix the build"),
      Story.when(Thread.delegate(WINDOW, "fix the build in a", { as: TASK })),
      Story.turnStarts(TASK, /fix the build in a/),
      Story.emit(Provider.approvalRequest(TASK, { id: "first" })),
      Story.when(wake("first", "tell")),
      Story.runs(WINDOW, ["running", "queued"]),
      Story.emit(Provider.turnCompleted(WINDOW)),
      Story.turnStarts(WINDOW, /waits for your user/),
    ),
  );
});
