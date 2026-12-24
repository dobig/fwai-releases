import {
  EnvironmentId,
  MessageId,
  ProjectId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  type OrchestrationV2ThreadShell,
  type ScopedThreadRef,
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
import type { PendingThreadRequests, ThreadPendingApproval } from "../../state/threadRequests.ts";
import type { FocusThreadAccess } from "./focusApprovals.ts";
import {
  classifyFocus,
  FOCUS_STUCK_AFTER_MS,
  focusLastSentence,
  type FocusClassifyInput,
  type FocusEnvironment,
} from "./focusClassify.ts";
import {
  buildFocusDecisions,
  focusBadgeCount,
  selectFocusDetailThreads,
} from "./focusDecisions.ts";

const NOW = Date.parse("2026-12-22T12:00:00.000Z");
const MINUTE = 60_000;
const ago = (minutes: number) => DateTime.makeUnsafe(NOW - minutes * MINUTE);
const studio = EnvironmentId.make("studio");
const laptop = EnvironmentId.make("laptop");
const OWNER: FocusThreadAccess = {
  canOperate: true,
  capabilities: null,
  canDecideLocal: true,
  sharedEnvironment: false,
};

function shell(
  id: string,
  patch: Partial<OrchestrationV2ThreadShell> = {},
  options: {
    readonly environmentId?: EnvironmentId;
    readonly subagentRequest?: PendingSubagentRequest;
  } = {},
): EnvironmentThreadShell {
  const threadId = ThreadId.make(id);
  const runId = RunId.make(`run-${id}`);
  return presentThreadShell(
    options.environmentId ?? studio,
    {
      ...v2ThreadShell,
      id: threadId,
      title: id,
      projectId: ProjectId.make("project-a"),
      lineage: { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
      latestRunId: runId,
      latestRunRequestedAt: ago(30),
      activeRunId: runId,
      status: "running",
      updatedAt: ago(1),
      lastVisitedAt: ago(60),
      ...patch,
    },
    options.subagentRequest ?? null,
  );
}

const asking = (
  kind: "command" | "permission" | "user_input" | "auth_refresh" | "dynamic_tool_call",
  minutesAgo: number,
  extra: Partial<NonNullable<OrchestrationV2ThreadShell["pendingRuntimeRequest"]>> = {},
): Partial<OrchestrationV2ThreadShell> => ({
  status: "waiting",
  pendingRuntimeRequest: {
    id: RuntimeRequestId.make(`request-${minutesAgo}`),
    kind,
    createdAt: ago(minutesAgo),
    ...extra,
  },
});

const finished = (minutesAgo: number): Partial<OrchestrationV2ThreadShell> => ({
  status: "completed",
  activeRunId: null,
  latestRunCompletedAt: ago(minutesAgo),
});

const connected = (environmentId: EnvironmentId, name: string): FocusEnvironment => ({
  environmentId,
  name,
  connected: true,
});

function classify(
  shells: ReadonlyArray<EnvironmentThreadShell>,
  overrides: Partial<FocusClassifyInput> = {},
) {
  return classifyFocus({
    shells,
    projects: [],
    environments: [connected(studio, "Mac Studio"), connected(laptop, "MacBook Pro")],
    childInputs: () => [],
    access: () => OWNER,
    nowMs: NOW,
    ...overrides,
  });
}

const reasons = (result: ReturnType<typeof classify>) =>
  result.attention.map((item) => [item.task.title, item.reason, item.counted]);

describe("Focus classification", () => {
  it("sorts tasks into what needs the user, what finished unseen and what runs", () => {
    const result = classify([
      shell("approval", asking("command", 50)),
      shell("question", asking("user_input", 40)),
      shell("async question", asking("user_input", 35, { blocking: false })),
      shell("secret", asking("user_input", 33, { userOnly: true })),
      shell("sign in", asking("auth_refresh", 30)),
      shell("plan", { ...finished(25), interactionMode: "plan", hasActionableProposedPlan: true }),
      shell("failed", { ...finished(20), status: "failed", lastError: "exit 1" }),
      shell("limited", {
        ...finished(15),
        status: "failed",
        lastError: "Usage limit",
        lastErrorClass: "usage_limit",
      }),
      shell("done", {
        ...finished(10),
        latestVisibleMessage: {
          id: MessageId.make("message"),
          role: "assistant",
          text: "Merged.",
          updatedAt: ago(10),
        },
      }),
      shell("done, seen", { ...finished(200), lastVisitedAt: ago(100) }),
      shell("running a"),
      shell("running b"),
      shell("running elsewhere", { projectId: ProjectId.make("project-b") }),
      shell("archived", { archivedAt: ago(5) }),
      shell("settled", { ...asking("command", 5), settledOverride: "settled", settledAt: ago(5) }),
      shell("snoozed", {
        snoozedAt: ago(5),
        snoozedUntil: DateTime.makeUnsafe(NOW + 60 * MINUTE),
      }),
      shell("group ai", { ...asking("command", 5), fwaiGroupBot: "live" }),
      shell("personal-agent-req-1", asking("command", 5)),
    ]);
    expect(reasons(result)).toEqual([
      ["approval", "approval", true],
      ["question", "question", true],
      ["async question", "asyncQuestion", false],
      ["secret", "userOnlyInput", true],
      ["sign in", "signIn", true],
      ["plan", "plan", true],
      ["failed", "failed", true],
      ["limited", "rateLimited", false],
    ]);
    expect(result.completed.map((entry) => [entry.task.title, entry.summary])).toEqual([
      ["done", "Merged."],
    ]);
    expect(result.running.map((entry) => [entry.projectId, entry.count])).toEqual([
      ["project-a", 2],
      ["project-b", 1],
    ]);
    expect(result.nextDueAt).toBe(NOW - MINUTE + FOCUS_STUCK_AFTER_MS);
  });

  it("files a subagent's request under its task and answers it on the subagent", () => {
    const parent = shell("Move relay to Node", {}, { subagentRequest: "approval" });
    const child = shell("Update migrations", {
      ...asking("command", 12),
      lineage: {
        rootThreadId: ThreadId.make("Move relay to Node"),
        parentThreadId: ThreadId.make("Move relay to Node"),
        relationshipToParent: "subagent",
      },
    });
    const childRef: ScopedThreadRef = { environmentId: studio, threadId: child.id };
    const result = classify([parent, child], {
      childInputs: (ref) => (ref.threadId === parent.id ? [child] : []),
    });
    expect(result.attention).toHaveLength(1);
    expect(result.attention[0]).toMatchObject({
      task: { ref: { environmentId: studio, threadId: parent.id } },
      asker: childRef,
      titlePath: ["Move relay to Node", "Update migrations"],
      reason: "approval",
    });
    expect(result.tasks.map((task) => task.title)).toEqual(["Move relay to Node"]);
  });

  it("counts a disconnected computer's tasks as unknown instead of running or waiting", () => {
    const offline = EnvironmentId.make("build-box");
    const result = classify(
      [
        shell("overnight build", {}, { environmentId: offline }),
        shell("overnight approval", asking("command", 5), { environmentId: offline }),
        shell(
          "old and seen",
          { ...finished(300), lastVisitedAt: ago(200) },
          { environmentId: offline },
        ),
        shell("unlisted computer", {}, { environmentId: EnvironmentId.make("unlisted") }),
        shell("running here"),
      ],
      {
        environments: [
          connected(studio, "Mac Studio"),
          { environmentId: offline, name: "Build box", connected: false },
        ],
      },
    );
    expect(result.offline).toEqual([
      { environmentId: offline, name: "Build box", taskCount: 2 },
      { environmentId: "unlisted", name: "unlisted", taskCount: 1 },
    ]);
    expect(result.attention).toEqual([]);
    expect(result.running.map((entry) => entry.count)).toEqual([1]);
  });

  it("flags a running task whose shell has not moved for 20 minutes, and says when the next one would be", () => {
    const result = classify([
      shell("stuck", { updatedAt: ago(25) }),
      shell("quiet", { updatedAt: ago(10) }),
      shell("waits on subagent", { updatedAt: ago(40), runningSubagentCount: 1 }),
      shell("waits on thread", { updatedAt: ago(40), blockedOnThreadWait: true }),
      shell("waits on background", {
        updatedAt: ago(40),
        pendingBackgroundTasks: [{ taskId: "build", kind: "command" }],
      }),
    ]);
    expect(reasons(result)).toEqual([["stuck", "stuck", true]]);
    expect(result.nextDueAt).toBe(NOW - 10 * MINUTE + FOCUS_STUCK_AFTER_MS);
    const tracked = classify([shell("stuck", { updatedAt: ago(25) })], {
      progressSince: () => NOW - 5 * MINUTE,
    });
    expect(tracked.attention).toEqual([]);
    const snoozed = classify([
      shell("snoozed", {
        ...finished(5),
        snoozedAt: ago(5),
        snoozedUntil: DateTime.makeUnsafe(NOW + 7 * MINUTE),
      }),
    ]);
    expect(snoozed.nextDueAt).toBe(NOW + 7 * MINUTE);
  });
});

describe("Focus decisions", () => {
  // The request `asking(kind, minutesAgo)` puts on the shell.
  const approval = (
    detail: string,
    minutesAgo: number,
    extra: Partial<ThreadPendingApproval> = {},
  ) => ({
    requestId: RuntimeRequestId.make(`request-${minutesAgo}`),
    requestKind: "command" as const,
    createdAt: DateTime.formatIso(ago(minutesAgo)),
    detail,
    responseCapability: "live" as const,
    ...extra,
  });

  it("counts an approval group as one and every other card as one", () => {
    const shells = [
      shell("a", asking("command", 50)),
      shell("b", asking("command", 49)),
      shell("c", asking("command", 48)),
      shell("warned", asking("command", 47)),
      shell("collaborator", asking("command", 46)),
      shell("question", asking("user_input", 45)),
      shell("async", asking("user_input", 44, { blocking: false })),
      shell("failed", { ...finished(20), status: "failed", lastError: "exit 1" }),
    ];
    const requests: Record<string, PendingThreadRequests> = {
      a: { approvals: [approval("vp test run a.ts", 50)], userInputs: [] },
      b: { approvals: [approval("vp test run b.ts", 49)], userInputs: [] },
      c: { approvals: [approval("vp test run c.ts", 48)], userInputs: [] },
      warned: {
        approvals: [
          approval("vp test run d.ts", 47, {
            options: [{ decision: "accept", label: "Once", warning: "Careful." }],
          }),
        ],
        userInputs: [],
      },
      collaborator: {
        approvals: [approval("vp test run e.ts", 46)],
        userInputs: [],
      },
      question: {
        approvals: [],
        userInputs: [
          {
            requestId: RuntimeRequestId.make("request-45"),
            createdAt: DateTime.formatIso(ago(45)),
            questions: [],
            responseCapability: "live",
            dismissible: false,
          },
        ],
      },
    };
    const access = (ref: ScopedThreadRef): FocusThreadAccess =>
      ref.threadId === "collaborator"
        ? {
            ...OWNER,
            capabilities: { sendMessages: true, answerApprovals: false, answerQuestions: true },
          }
        : OWNER;
    const { attention } = classify(shells, { access });
    const decisions = buildFocusDecisions({
      attention,
      details: (asker) => requests[asker.threadId],
      access,
    });
    expect(decisions.map((decision) => [decision.kind, decision.counted])).toEqual([
      ["approvalGroup", true],
      ["approval", true],
      ["approval", false],
      ["question", true],
      ["summary", false],
      ["task", true],
    ]);
    expect(focusBadgeCount(decisions)).toBe(4);
  });

  it("leaves cards clients cannot show to the thread, and never drops a request", () => {
    const shells = [
      // A collaborator's vault request reaches the owner as a user-only permission.
      shell("vault", asking("permission", 50, { userOnly: true, requestedByAccountId: "m1" })),
      shell("tool", asking("dynamic_tool_call", 49)),
      shell("stale", asking("command", 48)),
      shell("both", asking("command", 47)),
    ];
    const { attention } = classify(shells);
    expect(attention.map((item) => [item.task.title, item.reason, item.counted])).toEqual([
      ["vault", "userOnlyInput", true],
      ["tool", "openThread", true],
      ["stale", "approval", true],
      ["both", "approval", true],
    ]);
    expect(selectFocusDetailThreads(attention).expanded.map((ref) => ref.threadId)).toEqual([
      "stale",
      "both",
    ]);
    const requests: Record<string, PendingThreadRequests> = {
      // Its details no longer hold the request the shell names.
      stale: { approvals: [], userInputs: [] },
      // A question waits beside the approval the shell names.
      both: {
        approvals: [approval("vp test run a.ts", 47)],
        userInputs: [
          {
            requestId: RuntimeRequestId.make("question-both"),
            createdAt: DateTime.formatIso(ago(46)),
            questions: [],
            responseCapability: "live",
            dismissible: false,
          },
        ],
      },
    };
    const decisions = buildFocusDecisions({
      attention,
      details: (asker) => requests[asker.threadId],
      access: () => OWNER,
    });
    expect(
      decisions.map((decision) => [
        decision.kind,
        "attention" in decision ? decision.attention.task.title : null,
      ]),
    ).toEqual([
      ["task", "vault"],
      ["task", "tool"],
      ["task", "stale"],
      ["approvalGroup", null],
      ["question", "both"],
    ]);
    expect(focusBadgeCount(decisions)).toBe(5);
  });

  it("expands the 12 longest-waiting askers and leaves the rest as summaries", () => {
    const shells = Array.from({ length: 14 }, (_, index) =>
      shell(`t${index}`, asking("command", 100 - index)),
    );
    const { attention } = classify(shells);
    const selection = selectFocusDetailThreads(attention);
    expect(selection.expanded.map((ref) => ref.threadId)).toEqual(
      Array.from({ length: 12 }, (_, index) => `t${index}`),
    );
    expect(selection.collapsedCount).toBe(2);
    const expanded = new Set(selection.expanded.map(threadKey));
    const decisions = buildFocusDecisions({
      attention,
      details: (asker) =>
        expanded.has(threadKey(asker))
          ? {
              approvals: [
                approval(`vp test run ${asker.threadId}.ts`, 100 - Number(asker.threadId.slice(1))),
              ],
              userInputs: [],
            }
          : undefined,
      access: () => OWNER,
    });
    expect(decisions.map((decision) => decision.kind)).toEqual([
      "approvalGroup",
      "summary",
      "summary",
    ]);
    expect(focusBadgeCount(decisions)).toBe(3);
  });
});

describe("focusLastSentence", () => {
  it("keeps a finished report's conclusion, not its first line", () => {
    expect(
      focusLastSentence(
        "## Findings\n\n- The test raced the timer\n\nAll 46 tests pass. The branch is pushed.",
      ),
    ).toBe("The branch is pushed.");
    expect(focusLastSentence("已修复。测试全部通过！")).toBe("测试全部通过！");
    expect(focusLastSentence("Cold start is 1.9 s. Lazy loading saves about 0.2 s.")).toBe(
      "Lazy loading saves about 0.2 s.",
    );
    expect(focusLastSentence("Removed 14 worktrees")).toBe("Removed 14 worktrees");
    expect(focusLastSentence("\n> \n")).toBeNull();
    expect(focusLastSentence(null)).toBeNull();
  });
});
