import {
  EnvironmentId,
  ProjectId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import { threadKey } from "../../state/entities.ts";
import {
  presentThreadShell,
  type EnvironmentThreadShell,
  type PendingSubagentRequest,
} from "../../state/models.ts";
import { v2ThreadShell } from "../../state/orchestrationV2TestFixtures.ts";
import {
  agentBadgeCount,
  agentConfirmCardWaits,
  agentDirectTasks,
  agentHomeDecision,
  agentTabThreadKeys,
  agentTabToggleSides,
  createAgentHomeLaunch,
  groupAgentTasks,
} from "./agentTab.ts";

const NOW = Date.parse("2026-12-23T12:00:00.000Z");
const ago = (minutes: number) => DateTime.makeUnsafe(NOW - minutes * 60_000);
const studio = EnvironmentId.make("studio");
const laptop = EnvironmentId.make("laptop");
const AGENT = { environmentId: studio, threadId: ThreadId.make("personal-agent-main") };

function shell(
  id: string,
  patch: Partial<OrchestrationV2ThreadShell> = {},
  options: {
    readonly environmentId?: EnvironmentId;
    readonly subagentRequest?: PendingSubagentRequest;
  } = {},
): EnvironmentThreadShell {
  const threadId = ThreadId.make(id);
  return presentThreadShell(
    options.environmentId ?? studio,
    {
      ...v2ThreadShell,
      id: threadId,
      title: id,
      projectId: ProjectId.make("project-a"),
      lineage: { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
      latestRunId: RunId.make(`run-${id}`),
      activeRunId: null,
      status: "completed",
      latestRunCompletedAt: ago(10),
      updatedAt: ago(10),
      ...patch,
    },
    options.subagentRequest ?? null,
  );
}

const taskOf = (parent: string): Partial<OrchestrationV2ThreadShell> => ({
  lineage: {
    rootThreadId: ThreadId.make(parent),
    parentThreadId: ThreadId.make(parent),
    relationshipToParent: "subagent",
  },
});

const running = (minutesAgo: number): Partial<OrchestrationV2ThreadShell> => ({
  status: "running",
  activeRunId: RunId.make(`active-${minutesAgo}`),
  latestRunStartedAt: ago(minutesAgo),
  latestRunCompletedAt: null,
  updatedAt: ago(minutesAgo),
});

const asking = (kind: "command" | "user_input"): Partial<OrchestrationV2ThreadShell> => ({
  status: "waiting",
  activeRunId: RunId.make("asking"),
  pendingRuntimeRequest: {
    id: RuntimeRequestId.make(`request-${kind}`),
    kind,
    createdAt: ago(2),
  },
});

const keyOf = (environmentId: EnvironmentId, id: string) =>
  threadKey({ environmentId, threadId: ThreadId.make(id) });

describe("Agent tab membership", () => {
  const shells = [
    shell("personal-agent-main"),
    shell("task", taskOf("personal-agent-main")),
    shell("subtask", taskOf("task")),
    shell("sub-subtask", taskOf("subtask")),
    // A task the agent delegated to another computer, and what that task delegated on.
    shell(
      "remote-task",
      { delegatedFrom: { environmentId: studio, threadId: AGENT.threadId, title: "agent" } },
      { environmentId: laptop },
    ),
    shell("remote-subtask", taskOf("remote-task"), { environmentId: laptop }),
    shell("ordinary"),
    shell("ordinary-subagent", taskOf("ordinary")),
    shell("fork", {
      lineage: {
        rootThreadId: AGENT.threadId,
        parentThreadId: AGENT.threadId,
        relationshipToParent: "fork",
      },
    }),
  ];

  it("holds the agent's window and its tasks at any depth, on any computer", () => {
    const keys = agentTabThreadKeys(AGENT, shells);
    for (const [environmentId, id] of [
      [studio, "personal-agent-main"],
      [studio, "task"],
      [studio, "subtask"],
      [studio, "sub-subtask"],
      [laptop, "remote-task"],
      [laptop, "remote-subtask"],
    ] as const) {
      expect(keys.has(keyOf(environmentId, id)), id).toBe(true);
    }
  });

  it("leaves ordinary threads, their subagents and forks of the agent on Threads", () => {
    const keys = agentTabThreadKeys(AGENT, shells);
    for (const id of ["ordinary", "ordinary-subagent", "fork"]) {
      expect(keys.has(keyOf(studio, id)), id).toBe(false);
    }
    expect(agentTabThreadKeys(null, shells).size).toBe(0);
  });

  it("lists only the window's own tasks, without side chats, provider subagents or archived ones", () => {
    const tasks = agentDirectTasks(AGENT, [
      ...shells,
      shell("side chat", {
        ...taskOf("personal-agent-main"),
        lineage: {
          ...taskOf("personal-agent-main").lineage!,
          relationshipToParent: null,
          sideChat: true,
        },
      }),
      shell("native", { ...taskOf("personal-agent-main"), creationSource: "provider" }),
      shell("archived", { ...taskOf("personal-agent-main"), archivedAt: ago(1) }),
      // A task may run in another project; it is still the agent's.
      shell("other project", { ...taskOf("personal-agent-main"), projectId: ProjectId.make("p2") }),
    ]);
    expect(tasks.map((task) => task.title).sort()).toEqual(
      ["other project", "remote-task", "task"].sort(),
    );
  });
});

describe("Agent task groups", () => {
  it("puts requests first, then sorts tasks into waiting, running and recently done", () => {
    const groups = groupAgentTasks({
      tasks: [
        shell("approval", { ...taskOf("personal-agent-main"), ...asking("command") }),
        shell("question", { ...taskOf("personal-agent-main"), ...asking("user_input") }),
        // Its own subtask asks: the task waits on the user too.
        shell(
          "rolled up",
          { ...taskOf("personal-agent-main"), ...running(3) },
          {
            subagentRequest: "approval",
          },
        ),
        shell("older run", { ...taskOf("personal-agent-main"), ...running(20) }),
        shell("newer run", { ...taskOf("personal-agent-main"), ...running(5) }),
        shell(
          "offline run",
          { ...taskOf("personal-agent-main"), ...running(4) },
          {
            environmentId: laptop,
          },
        ),
        shell("failed", { ...taskOf("personal-agent-main"), status: "failed" }),
        ...Array.from({ length: 12 }, (_, index) =>
          shell(`done ${index}`, {
            ...taskOf("personal-agent-main"),
            latestRunCompletedAt: ago(30 + index),
          }),
        ),
      ],
      requests: [
        { id: "older", createdAt: "2026-12-23T10:00:00.000Z" },
        { id: "newer", createdAt: "2026-12-23T11:00:00.000Z" },
      ],
      connected: new Set([studio]),
    });
    expect(
      groups.waiting.map((item) => (item.kind === "request" ? item.request.id : item.title)),
    ).toEqual(["newer", "older", "rolled up", "approval", "question"]);
    expect(groups.running.map((item) => item.title)).toEqual([
      "offline run",
      "newer run",
      "older run",
    ]);
    expect(groups.running.find((item) => item.title === "offline run")?.offline).toBe(true);
    expect(groups.running.find((item) => item.title === "newer run")?.offline).toBe(false);
    expect(groups.done).toHaveLength(10);
    expect(groups.done[0]?.title).toBe("failed");
    expect(groups.done.map((item) => item.title)).not.toContain("done 11");
  });

  it("keeps a running task's row while it streams", () => {
    const task = shell("streaming", { ...taskOf("personal-agent-main"), ...running(5) });
    const group = (tasks: ReadonlyArray<EnvironmentThreadShell>) =>
      groupAgentTasks({ tasks, requests: [], connected: new Set([studio]) }).running;
    expect(group([{ ...task, updatedAt: DateTime.formatIso(ago(0)) }])).toEqual(group([task]));
  });
});

describe("Agent badge", () => {
  it("counts each request and each asking task once, at any depth", () => {
    const subtask = shell("subtask", { ...taskOf("task"), ...asking("command") });
    expect(
      agentBadgeCount({
        requests: [{ id: "r1" }, { id: "r1" }, { id: "r2" }],
        // The same asker named twice (it rolls up through its parent) is one item.
        askingThreads: [
          subtask,
          subtask,
          shell("task", { ...taskOf("personal-agent-main"), ...asking("user_input") }),
        ],
      }),
    ).toBe(4);
    expect(agentBadgeCount({ requests: [], askingThreads: [] })).toBe(0);
  });
});

describe("Agent confirm cards", () => {
  // A task that waits only on a confirm card has no pending request: its shell reads as done.
  const shells = [
    shell("personal-agent-main"),
    shell("direct card", taskOf("personal-agent-main")),
    shell("parent", taskOf("personal-agent-main")),
    shell("nested card", taskOf("parent")),
    shell(
      "remote task",
      { delegatedFrom: { environmentId: studio, threadId: AGENT.threadId, title: "agent" } },
      { environmentId: laptop },
    ),
    shell("remote card", taskOf("remote task"), { environmentId: laptop }),
    shell("asking and card", { ...taskOf("personal-agent-main"), ...asking("command") }),
    shell("archived card", { ...taskOf("personal-agent-main"), archivedAt: ago(1) }),
    shell("ordinary card"),
    shell("idle", taskOf("personal-agent-main")),
  ];
  const card = (id: string, environmentId = studio, deliveryId?: string) => ({
    environmentId,
    threadId: ThreadId.make(id),
    deliveryId,
  });
  const cards = [
    card("direct card"),
    card("nested card"),
    card("nested card"),
    card("remote card", laptop),
    card("asking and card"),
    card("asking and card"),
    card("archived card"),
    card("ordinary card"),
    card("personal-agent-main"),
    // A group bot's card waits in the group, not on the agent.
    card("idle", studio, "delivery-1"),
  ];
  const waits = agentConfirmCardWaits(AGENT, shells, cards);

  it("puts a direct or nested task waiting only on a card under waiting, as an approval", () => {
    const groups = groupAgentTasks({
      tasks: agentDirectTasks(AGENT, shells),
      requests: [],
      connected: new Set([studio, laptop]),
      cardTasks: waits.tasks,
    });
    expect(
      groups.waiting.flatMap((item) => (item.kind === "task" ? [[item.title, item.status]] : [])),
    ).toEqual(
      expect.arrayContaining([
        ["direct card", "approval"],
        ["parent", "approval"],
        ["remote task", "approval"],
        ["asking and card", "approval"],
      ]),
    );
    expect(groups.waiting).toHaveLength(4);
    expect(groups.done.map((item) => item.title)).toEqual(["idle"]);
  });

  it("counts a task waiting only on a card once, and once with a request and cards", () => {
    expect(waits.holders).toEqual(
      new Set([
        keyOf(studio, "direct card"),
        keyOf(studio, "nested card"),
        keyOf(laptop, "remote card"),
        keyOf(studio, "asking and card"),
      ]),
    );
    const askingThreads = shells.filter((thread) => thread.title === "asking and card");
    expect(agentBadgeCount({ requests: [], askingThreads })).toBe(1);
    expect(agentBadgeCount({ requests: [], askingThreads, cardHolders: waits.holders })).toBe(4);
  });
});

describe("Agent toggle", () => {
  it.each([
    { signedIn: true, messagesEnabled: true, sides: ["agent", "threads", "messages"] },
    // Messages off: Agent and Threads.
    { signedIn: true, messagesEnabled: false, sides: ["agent", "threads"] },
    // Signed out: no Agent; Threads alone is no toggle.
    { signedIn: false, messagesEnabled: true, sides: ["threads", "messages"] },
    { signedIn: false, messagesEnabled: false, sides: [] },
  ])("signed in $signedIn, messages $messagesEnabled", ({ signedIn, messagesEnabled, sides }) => {
    expect(agentTabToggleSides({ signedIn, messagesEnabled })).toEqual(sides);
  });
});

describe("Agent as home page", () => {
  const base = {
    enabled: true,
    indexLaunch: true,
    account: "signedIn" as const,
    agentState: { agent: AGENT, loaded: true, failed: false },
    timedOut: false,
  };

  it("is off by default and leaves the launch as it was", () => {
    expect(agentHomeDecision({ ...base, enabled: false })).toBe("threads");
  });

  it("opens the agent from a launch at / once it is known to be on", () => {
    expect(agentHomeDecision(base)).toBe("agent");
    expect(agentHomeDecision({ ...base, indexLaunch: false })).toBe("threads");
  });

  it("falls back to Threads when the agent is off, the read failed, signed out or overdue", () => {
    expect(
      agentHomeDecision({ ...base, agentState: { agent: null, loaded: true, failed: false } }),
    ).toBe("threads");
    expect(
      agentHomeDecision({ ...base, agentState: { agent: null, loaded: false, failed: true } }),
    ).toBe("threads");
    expect(agentHomeDecision({ ...base, account: "signedOut" })).toBe("threads");
    const reading = { ...base, agentState: { agent: null, loaded: false, failed: false } };
    expect(agentHomeDecision(reading)).toBe("wait");
    expect(agentHomeDecision({ ...reading, account: "loading" })).toBe("wait");
    expect(agentHomeDecision({ ...reading, timedOut: true })).toBe("threads");
  });

  it("holds the launch on its way to the agent, until the app leaves /", () => {
    const launch = createAgentHomeLaunch("/");
    expect(launch.held()).toBe(true);
    launch.settle("agent");
    // Another startup navigation from / (the CLI's bootstrap thread) must wait.
    expect(launch.held()).toBe(true);
    launch.visited("/studio/personal-agent-main");
    expect(launch.held()).toBe(false);
  });

  it("only replaces the launch's own /: picking Threads later stays on Threads", () => {
    const launch = createAgentHomeLaunch("/");
    expect(launch.pending()).toBe(true);
    launch.visited("/");
    expect(launch.pending()).toBe(true);
    launch.visited("/studio/personal-agent-main");
    expect(launch.pending()).toBe(false);
    launch.visited("/");
    expect(launch.pending()).toBe(false);

    const decided = createAgentHomeLaunch("/");
    decided.settle("threads");
    expect(decided.pending()).toBe(false);
    expect(decided.held()).toBe(false);
    // A link, a notification or a reload of another page is never the home page.
    expect(createAgentHomeLaunch("/studio/thread-1").pending()).toBe(false);
  });
});
