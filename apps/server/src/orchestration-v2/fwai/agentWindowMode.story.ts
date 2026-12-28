// fwai: only the agent's service sets the mode of the personal agent's window, and a client that
// still sends the mode it remembers neither changes it nor ends the running turn.
import { assert, describe, it } from "@effect/vitest";
import { type RuntimeMode, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import { Provider, Story, Thread } from "../../../testkit/story/Story.ts";
import type { CommandBuilder } from "../../../testkit/story/ThreadCommands.ts";
import { asOwnWindowModeCommand } from "../../personalAgent/windowMode.ts";

const WINDOW = ThreadId.make("personal-agent-00000000-0000-4000-8000-000000000860");
const ORDINARY = Thread.ref("ordinary-mode");

const setMode = (threadId: ThreadId, runtimeMode: RuntimeMode, own = false): CommandBuilder => ({
  _tag: "CommandBuilder",
  label: `${own ? "the service" : "a client"} sets ${runtimeMode}`,
  threadId,
  build: (ctx, id) =>
    Effect.sync(() => {
      const command = {
        type: "thread.runtime-mode.set" as const,
        commandId: ctx.nextCommandId("mode"),
        threadId: id,
        runtimeMode,
      };
      return own ? asOwnWindowModeCommand(command) : command;
    }),
});

const modeIs = (threadId: ThreadId, mode: RuntimeMode) =>
  Story.projection(threadId, (p) => {
    assert.equal(p.thread.runtimeMode, mode);
    assert.isTrue(p.providerSessions.every((session) => session.status !== "stopped"));
  });

describe("fwai: the agent window's mode", () => {
  // Claude ends its session to change modes.
  const story = Story.make({
    name: "fwai-agent-window-mode",
    providers: { claudeAgent: { driver: "claudeAgent" } },
  });

  it.effect("is the service's alone, and a stale mode ends no turn", () =>
    story(
      Story.when(Thread.create(WINDOW, { runtimeMode: "approval-required" })),
      Story.when(setMode(WINDOW, "full-access")),
      modeIs(WINDOW, "approval-required"),
      Story.when(setMode(WINDOW, "approval-required", true)),
      modeIs(WINDOW, "full-access"),

      Story.when(Thread.send(WINDOW, "look into the build")),
      Story.turnStarts(WINDOW, /look into the build/),
      Story.when(setMode(WINDOW, "approval-required")),
      modeIs(WINDOW, "full-access"),
      Story.runs(WINDOW, ["running"]),
      Story.emit(Provider.turnCompleted(WINDOW)),
      Story.runs(WINDOW, ["completed"]),
    ),
  );

  it.effect("leaves every other thread's to its owner", () =>
    story(
      Story.when(Thread.create(ORDINARY, { runtimeMode: "approval-required" })),
      Story.when(setMode(ORDINARY, "full-access")),
      modeIs(ORDINARY, "full-access"),
    ),
  );
});
