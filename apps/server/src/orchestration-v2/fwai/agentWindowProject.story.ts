// fwai: the personal agent's window delegates into another local project; no other thread can.
import { assert, describe, it } from "@effect/vitest";
import { type AuthAccountPrincipal, ProjectId, ThreadId, ThreadShareId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import { Provider, Story, Thread } from "../../../testkit/story/Story.ts";
import type { CommandBuilder } from "../../../testkit/story/ThreadCommands.ts";
import { requestThreadId, workThreadId } from "../../personalAgent/personalAgentPolicy.ts";
import { threadAccessFor } from "../../threadShare/ThreadAccessPolicy.ts";

const agentWindow = (name: string) =>
  ThreadId.make(`personal-agent-00000000-0000-4000-8000-${name.padStart(12, "0")}`);
const projectB = ProjectId.make("project:b");
const goneProject = ProjectId.make("project:gone");
/** A colleague in the owner's organization, with access to its projects and to some thread. */
const collaborator: AuthAccountPrincipal = {
  accountId: "user-bob",
  organization: { id: "org-1", role: "member", projectIds: ["prj-a"] },
  shareIds: [ThreadShareId.make("share:other")],
};

/** `delegated_task.request` sent straight to the orchestrator, naming the child's project. */
const delegateInto = (
  parent: ThreadId,
  task: string,
  targetProjectId: ProjectId,
  as?: ThreadId,
): CommandBuilder => {
  const builder = Thread.delegate(parent, task, as === undefined ? {} : { as });
  return {
    _tag: "CommandBuilder",
    label: `${builder.label} into ${targetProjectId}`,
    threadId: builder.threadId,
    ...(builder.bindAlias === undefined ? {} : { bindAlias: builder.bindAlias }),
    build: (ctx, tid) =>
      (builder.peerId === undefined
        ? builder.build(ctx, tid)
        : builder.build(ctx, tid, builder.peerId)
      ).pipe(Effect.map((command) => ({ ...command, targetProjectId }))),
  };
};

describe("fwai: the agent window delegates into another project", () => {
  const story = Story.make({
    name: "fwai-agent-window-project",
    fwaiProjects: [
      { projectId: projectB, workspaceRoot: "/work/b" },
      { projectId: goneProject, workspaceRoot: "/work/gone", deleted: true },
    ],
  });

  it.effect("runs the child in that project, under the window, and wakes the window", () => {
    const window = agentWindow("1");
    const child = Thread.ref("window-task-in-b");
    return story(
      Story.runningTurn(window, "change project b"),
      Story.when(delegateInto(window, "fix the build in b", projectB, child)),
      Story.turnStarts(child, /fix the build in b/),
      Story.projection(child, (p) => {
        assert.equal(p.thread.projectId, projectB);
        assert.isNull(p.thread.worktreePath);
        assert.isNull(p.thread.branch);
        assert.equal(p.thread.lineage.parentThreadId, window);
        assert.equal(p.thread.lineage.relationshipToParent, "subagent");
        // Seen by whom the window is: the project gives no one access to it.
        assert.deepEqual(p.thread.shares ?? [], []);
        assert.isNull(threadAccessFor(collaborator, p.thread));
      }),
      Story.projection(window, (p) => {
        assert.equal(p.thread.projectId, "project:fwai-agent-window-project");
        assert.lengthOf(p.subagents, 1);
      }),
      Story.emit(Provider.turnCompleted(window)),
      Story.emit(Provider.assistantMessage(child, "B_FIXED")),
      Story.emit(Provider.turnCompleted(child)),
      Story.turnStarts(window, /B_FIXED/),
      Story.emit(Provider.turnCompleted(window)),
      Story.projection(window, (p) => {
        assert.equal(p.subagents[0]?.status, "completed");
        assert.equal(p.subagents[0]?.completionDelivery?.state, "delivered");
      }),
    );
  });

  it.effect("deleting the window deletes its task in the other project too", () => {
    const window = agentWindow("4");
    const child = Thread.ref("window-task-deleted");
    return story(
      Story.runningTurn(window, "change project b"),
      Story.when(delegateInto(window, "work in b", projectB, child)),
      Story.turnStarts(child, /work in b/),
      Story.emit(Provider.turnCompleted(window)),
      Story.emit(Provider.turnCompleted(child)),
      Story.turnStarts(window, /./),
      Story.emit(Provider.turnCompleted(window)),
      Story.when(Thread.delete(window)),
      Story.call(Provider.unloadThread, { threadId: window }),
      Story.call(Provider.unloadThread, { threadId: child }),
      Story.succeed(Provider.unloadThread),
      Story.succeed(Provider.unloadThread),
      Story.projection(window, (p) => assert.isNotNull(p.thread.deletedAt)),
      Story.projection(child, (p) => assert.isNotNull(p.thread.deletedAt)),
      Story.call(Provider.unloadThread, { threadId: child }),
      Story.succeed(Provider.unloadThread),
    );
  });

  for (const [name, parent] of [
    ["an ordinary thread", ThreadId.make("thread:ordinary")],
    ["a colleague's request thread", requestThreadId("00000000-0000-4000-8000-000000000002")],
    ["a request's work thread", workThreadId("00000000-0000-4000-8000-000000000003")],
  ] as const) {
    it.effect(`refuses ${name} sent straight to the orchestrator`, () =>
      story(
        Story.runningTurn(parent, "delegate elsewhere"),
        Story.when(delegateInto(parent, "work in b", projectB)),
        Story.rejected("OrchestratorDispatchError", /runs in its parent thread's project/),
        Story.projection(parent, (p) => assert.lengthOf(p.subagents, 0)),
      ),
    );
  }

  it.effect("refuses the window's own task delegating on into another project", () => {
    const window = agentWindow("2");
    const child = Thread.ref("window-task-own");
    return story(
      Story.runningTurn(window, "look into it"),
      Story.when(Thread.delegate(window, "look into the build", { as: child })),
      Story.turnStarts(child, /look into the build/),
      Story.when(delegateInto(child, "now work in b", projectB)),
      Story.rejected("OrchestratorDispatchError", /runs in its parent thread's project/),
    );
  });

  it.effect("refuses a project that does not exist or was deleted", () => {
    const window = agentWindow("3");
    return story(
      Story.runningTurn(window, "change a project"),
      Story.when(delegateInto(window, "work there", ProjectId.make("project:missing"))),
      Story.rejected("OrchestratorDispatchError", /Project project:missing was not found/),
      Story.when(delegateInto(window, "work there", goneProject)),
      Story.rejected("OrchestratorDispatchError", /Project project:gone was not found/),
      Story.projection(window, (p) => assert.lengthOf(p.subagents, 0)),
    );
  });

  it.effect("without another project, the child keeps the parent's project and folder", () => {
    const parent = ThreadId.make("thread:same-project");
    const child = Thread.ref("same-project-task");
    return story(
      Story.runningTurn(parent, "delegate here"),
      Story.when(
        delegateInto(
          parent,
          "work here",
          ProjectId.make("project:fwai-agent-window-project"),
          child,
        ),
      ),
      Story.turnStarts(child, /work here/),
      Story.projection(child, (p) =>
        assert.equal(p.thread.projectId, "project:fwai-agent-window-project"),
      ),
    );
  });
});
