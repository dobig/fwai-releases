import {
  type AgentFigureMood,
  agentFigureMood,
  createAgentWorkingAtom,
} from "@t3tools/client-runtime/fwai/agent-figure";
import { createAgentUnreadAtoms } from "@t3tools/client-runtime/fwai/agent-unread";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import {
  type EnvironmentThreadShell,
  presentThreadShell,
} from "@t3tools/client-runtime/state/models";
import { createThreadVisitTracker } from "@t3tools/client-runtime/state/thread-visits";
import {
  EnvironmentId,
  type OrchestrationV2ThreadShell,
  ProjectId,
  ProviderInstanceId,
  RunId,
  type ScopedThreadRef,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import { Atom, AtomRegistry } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

import { AT_WINDOW_MS, whileAttended } from "./agentWindowAttendance";

const environmentId = EnvironmentId.make("laptop");
const BOT: ScopedThreadRef = {
  environmentId,
  threadId: ThreadId.make("personal-agent-00000001-0000-4000-8000-000000000000"),
};
const TASKS = ["task-a", "task-b", "task-c"];
const instanceId = ProviderInstanceId.make("codex");
const START = Date.UTC(2026, 11, 28, 10);
const at = (minute: number) => DateTime.makeUnsafe(START + minute * 60_000);

/** A thread as the server lists it: its run ended at minute `ended`, or still runs. */
function serverShell(
  id: string,
  ordinal: number,
  ended: number | null,
  over: Partial<OrchestrationV2ThreadShell>,
): EnvironmentThreadShell {
  const threadId = ThreadId.make(id);
  const runId = RunId.make(`run:${id}:${ordinal}`);
  const endedAt = ended === null ? null : at(ended);
  return presentThreadShell(environmentId, {
    id: threadId,
    projectId: ProjectId.make("project"),
    title: id,
    providerInstanceId: instanceId,
    modelSelection: { instanceId, model: "test-model" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    pullRequests: [],
    worktreePath: null,
    linkedPullRequest: null,
    branchPullRequest: null,
    lineage: { rootThreadId: BOT.threadId, parentThreadId: null, relationshipToParent: null },
    forkedFrom: null,
    createdBy: "user",
    creationSource: "web",
    activeProviderThreadId: null,
    latestRunId: runId,
    latestRunCompletedAt: endedAt,
    activeRunId: ended === null ? runId : null,
    status: ended === null ? "running" : "completed",
    pendingRuntimeRequest: null,
    latestVisibleMessage: null,
    latestUserMessageAt: at(0),
    hasActionableProposedPlan: false,
    itemCount: 0,
    visibleItemCount: 0,
    createdAt: at(0),
    updatedAt: endedAt ?? at(0),
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    unsettledAt: null,
    snoozedUntil: null,
    snoozedAt: null,
    pinnedAt: null,
    pinOrderKey: null,
    activeOrderKey: null,
    deletedAt: null,
    ...over,
  });
}

/** The server with three tasks out, a window on the conversation, and the figure anywhere. */
function start(openedByUser: boolean, tab: DocumentVisibilityState = "visible") {
  vi.useFakeTimers({ now: START + 60_000 });
  const registry = AtomRegistry.make();
  const running = new Set(TASKS);
  let bot: { readonly ordinal: number; readonly ended: number | null; readonly updated: number } = {
    ordinal: 1,
    ended: 1,
    updated: 1,
  };
  let replied = 1;
  let seen = START + 60_000;
  const shells = () => [
    serverShell(BOT.threadId, bot.ordinal, bot.ended, {
      lastVisitedAt: DateTime.makeUnsafe(seen),
      fwaiAgentReplyAt: at(replied),
      updatedAt: at(bot.updated),
    }),
    ...TASKS.map((id) =>
      serverShell(id, 1, running.has(id) ? null : replied, {
        lineage: {
          rootThreadId: BOT.threadId,
          parentThreadId: BOT.threadId,
          relationshipToParent: "subagent",
        },
      }),
    ),
  ];
  const shellsAtom = Atom.make<ReadonlyArray<EnvironmentThreadShell>>(shells()).pipe(
    Atom.keepAlive,
  );
  const send = () => registry.set(shellsAtom, shells());
  const botShellAtom = Atom.make((get) => get(shellsAtom)[0] ?? null);

  const document = Object.assign(new EventTarget(), { visibilityState: tab });
  const view = Object.assign(new EventTarget(), {
    navigator: { userActivation: { isActive: openedByUser } },
    document,
  });
  const visitShell = whileAttended(view as unknown as Window, () => botShellAtom);
  const tracker = createThreadVisitTracker({
    threadShellAtom: () => visitShell(threadKey(BOT)),
    sessionGenerationAtom: () => Atom.make(1),
    visit: {
      label: "visit",
      run: (_registry, { input }) =>
        Effect.sync(() => {
          seen = Math.max(seen, Date.parse(input.visitedAt));
          send();
        }),
    },
  });
  const agentAtom = Atom.make(BOT);
  const workingAtom = createAgentWorkingAtom({ agentAtom, threadShellsAtom: shellsAtom });
  const { unreadAtom, arrivingAtom } = createAgentUnreadAtoms({
    agentStateAtom: Atom.make({ agent: BOT, inbox: [], loaded: true }),
    threadShellAtom: () => botShellAtom,
    shellStatusAtom: () => Atom.make("live" as const),
  });
  registry.mount(unreadAtom);
  registry.mount(tracker(BOT));
  const pointer = (screenX: number) =>
    view.dispatchEvent(Object.assign(new Event("pointermove"), { screenX, screenY: 0 }));
  return {
    figure: (): { mood: AgentFigureMood; lit: boolean } => ({
      mood: agentFigureMood({ working: registry.get(workingAtom), rested: false }),
      lit: registry.get(unreadAtom).unread,
    }),
    arriving: () => registry.get(arrivingAtom),
    /** The task ends, which wakes the Bot, whose reply ends at `minute`. */
    taskReturns: (id: string, minute: number) => {
      vi.setSystemTime(START + minute * 60_000);
      running.delete(id);
      bot = { ordinal: bot.ordinal + 1, ended: null, updated: bot.updated };
      send();
      replied = minute;
      bot = { ...bot, ended: minute, updated: minute };
      send();
    },
    /** The same, but the reply woke the Bot again before the shell went out. */
    taskReturnsBusy: (id: string, minute: number) => {
      vi.setSystemTime(START + minute * 60_000);
      running.delete(id);
      replied = minute;
      bot = { ordinal: bot.ordinal + 2, ended: null, updated: minute };
      send();
    },
    tab: (state: DocumentVisibilityState) => {
      document.visibilityState = state;
      document.dispatchEvent(new Event("visibilitychange"));
    },
    pointer,
    window: (event: "blur" | "focus") => view.dispatchEvent(new Event(event)),
    [Symbol.dispose]: () => {
      registry.dispose();
      vi.useRealTimers();
    },
  };
}

it("sits and lights for each task that returns to a conversation nobody is at", () => {
  using app = start(false);
  expect(app.figure()).toEqual({ mood: "working", lit: false });
  app.taskReturns("task-a", 5);
  expect(app.figure()).toEqual({ mood: "working", lit: true });
  const first = app.arriving();
  expect(first).toBeGreaterThan(0);

  // The page moving under a pointer at rest is nobody; the user moving it is.
  app.pointer(10);
  app.pointer(10);
  expect(app.figure().lit).toBe(true);
  app.pointer(20);
  expect(app.figure()).toEqual({ mood: "working", lit: false });

  vi.advanceTimersByTime(AT_WINDOW_MS);
  app.taskReturns("task-b", 9);
  expect(app.figure()).toEqual({ mood: "working", lit: true });
  expect(app.arriving()).toBeGreaterThan(first);
});

it("stays dark while the user is at the conversation, and once they come back to it", () => {
  using app = start(true);
  app.taskReturns("task-a", 1.5);
  expect(app.figure()).toEqual({ mood: "working", lit: false });

  vi.advanceTimersByTime(AT_WINDOW_MS);
  app.window("focus");
  app.taskReturns("task-b", 9);
  expect(app.figure().lit).toBe(true);
  app.window("blur");
  app.window("focus");
  expect(app.figure()).toEqual({ mood: "working", lit: false });
});

it("clears a reply the next run already hides as soon as the user is there, like any other", () => {
  using app = start(true);
  app.taskReturnsBusy("task-a", 1.25);
  expect(app.figure()).toEqual({ mood: "working", lit: false });
});

it("counts switching to a tab that opened in the background as coming back to it", () => {
  using app = start(false, "hidden");
  app.taskReturns("task-a", 5);
  expect(app.figure().lit).toBe(true);
  app.tab("visible");
  app.window("focus");
  expect(app.figure()).toEqual({ mood: "working", lit: false });

  // A window uncovered, or a display waking, is nobody coming back.
  vi.advanceTimersByTime(AT_WINDOW_MS);
  app.taskReturns("task-b", 9);
  app.tab("hidden");
  app.tab("visible");
  expect(app.figure().lit).toBe(true);
  app.window("focus");
  expect(app.figure().lit).toBe(false);
});
