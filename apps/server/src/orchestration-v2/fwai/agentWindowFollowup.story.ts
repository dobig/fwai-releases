// fwai: a follow-up from the personal agent's window belongs to the user's work, not to a check-in.
import { assert, describe, it } from "@effect/vitest";
import { ScheduledTaskId, ThreadId } from "@t3tools/contracts";

import { Provider, Story, Thread } from "../../../testkit/story/Story.ts";

const WINDOW = ThreadId.make("personal-agent-00000000-0000-4000-8000-000000000850");
const CHECK_IN = { scheduledTaskId: ScheduledTaskId.make("task:check-in") };

describe("fwai: a follow-up after the agent window's check-in", () => {
  const story = Story.make({ name: "fwai-agent-window-followup" });

  for (const [parent, owner] of [
    [WINDOW, 0],
    [Thread.ref("ordinary"), -1],
  ] as const) {
    it.effect(`binds to the ${owner === 0 ? "user's own" : "latest"} run in ${parent}`, () => {
      const child = Thread.ref(`followed-${owner}`);
      return story(
        Story.runningTurn(parent, "fix the build"),
        Story.when(Thread.delegate(parent, "fix it", { as: child, completionWake: "always" })),
        Story.turnStarts(child, /fix it/),
        Story.emit(Provider.assistantMessage(child, "FIXED")),
        Story.emit(Provider.turnCompleted(child)),
        Story.call(Provider.steerTurn, { threadId: parent, text: /FIXED/ }),
        Story.succeed(Provider.steerTurn),
        Story.emit(Provider.turnCompleted(parent)),
        Story.when(Thread.send(parent, "check in", CHECK_IN)),
        Story.turnStarts(parent, /check in/),
        Story.emit(Provider.turnCompleted(parent)),

        Story.when(Thread.send(child, "also run the tests")),
        Story.turnStarts(child, /also run the tests/),
        Story.projection(parent, (p) => {
          assert.equal(p.subagents.length, 2);
          assert.equal(p.subagents.at(-1)?.runId, p.runs.at(owner)?.id);
          assert.equal(p.runs.at(-1)?.unattended, true);
        }),
      );
    });
  }
});
