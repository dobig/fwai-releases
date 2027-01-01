// fwai: a schedule's turn in fwai Bot's window with nothing to tell, over the real orchestrator.
import { assert, describe, it } from "@effect/vitest";
import { ScheduledTaskId, ThreadId } from "@t3tools/contracts";
import { QUIET_REPLY } from "@t3tools/shared/fwaiQuietReply";

import { Provider, Story, Thread } from "../../../testkit/story/Story.ts";
import { jobsGoLive } from "./jobsLive.ts";

const WINDOW = ThreadId.make("personal-agent-00000000-0000-4000-8000-000000001095");
const LOOK = { scheduledTaskId: ScheduledTaskId.make("task:inbox") };

describe("fwai: a schedule that found nothing", () => {
  const story = Story.make({ name: "fwai-quiet-schedule" });
  // Nothing in these stories starts the jobs themselves.
  jobsGoLive();

  const saying = (thread: ThreadId, reply: string, more: object = LOOK) =>
    [
      Story.when(Thread.send(thread, "look at the inbox", more)),
      Story.turnStarts(thread, /look at the inbox/),
      Story.emit(Provider.assistantMessage(thread, reply)),
      Story.emit(Provider.turnCompleted(thread)),
    ] as const;

  it.effect("leaves no word behind, and counts as a turn that said nothing", () =>
    story(
      Story.runningTurn(WINDOW, "watch my inbox"),
      Story.emit(Provider.turnCompleted(WINDOW)),
      ...saying(WINDOW, "The first look: two new files."),
      Story.projection(WINDOW, (p) => {
        assert.include(p.messages.at(-1)?.text, "two new files");
      }),
      Story.shell(WINDOW, (shell) => assert.isNotTrue(shell.latestRunQuiet)),
      ...saying(WINDOW, `\n${QUIET_REPLY}\n`),
      // What notifications, badges and pushes to a phone go by.
      Story.shell(WINDOW, (shell) => assert.isTrue(shell.latestRunQuiet)),
      Story.projection(WINDOW, (p) => {
        assert.notInclude(JSON.stringify(p), "nothing-to-say");
        const run = p.runs.at(-1)!;
        assert.equal(run.status, "completed");
        assert.isEmpty(
          p.messages.filter(
            (message) =>
              message.runId === run.id && message.role === "assistant" && message.text !== "",
          ),
        );
      }),
    ),
  );

  it.effect("is left alone in any other thread", () => {
    const other = Thread.ref("ordinary");
    return story(
      Story.runningTurn(other, "watch my inbox"),
      Story.emit(Provider.turnCompleted(other)),
      ...saying(other, QUIET_REPLY),
      Story.projection(other, (p) => {
        assert.equal(p.messages.at(-1)?.text, QUIET_REPLY);
      }),
    );
  });
});
