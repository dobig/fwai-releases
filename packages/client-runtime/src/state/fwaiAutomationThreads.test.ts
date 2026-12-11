import { EnvironmentId, ProviderInstanceId, RunId, ScheduledTaskId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import { scopeThreadRef, scopedThreadKey } from "../environment/scoped.ts";
import { previewThreads } from "../threadRowPreviewThreads.ts";
import {
  automationsReadable,
  nextAutomationPages,
  unloadedAutomationCount,
  automationThreadNeedsUser,
  automationThreadOverride,
  buildAutomationFolder,
  isAutomationThread,
} from "./fwaiAutomationThreads.ts";
import { groupBotThreadKeys, groupBotThreadOverride } from "./fwaiGroupBotThreads.ts";
import type { EnvironmentThreadShell } from "./models.ts";
import { partitionThreadList } from "./threadList.ts";

const NOW = "2026-06-02T00:00:00.000Z";
const env = EnvironmentId.make("environment-1");
const providerInstanceId = ProviderInstanceId.make("codex");
const task = ScheduledTaskId.make("task:nightly");
const [base] = previewThreads({
  environmentId: env,
  providerInstanceId,
  now: Date.parse(NOW),
  random: null,
});

const idle = (
  id: string,
  at: string,
  overrides: Partial<EnvironmentThreadShell> = {},
): EnvironmentThreadShell => ({
  ...base!.thread,
  id: id as EnvironmentThreadShell["id"],
  fwaiScheduledTaskId: task,
  createdAt: at,
  updatedAt: at,
  latestUserMessageAt: at,
  runtime: null,
  latestRun: {
    runId: RunId.make(`run-${id}`),
    status: "completed",
    requestedAt: at,
    startedAt: at,
    completedAt: at,
    assistantMessageId: null,
  },
  hasPendingApprovals: false,
  hasPendingUserInput: false,
  pendingSubagentRequest: null,
  pendingGuestMessageCount: 0,
  proposedShareCount: 0,
  pinnedAt: null,
  snoozedAt: null,
  snoozedUntil: null,
  settledOverride: null,
  group: null,
  lineage: { ...base!.thread.lineage, parentThreadId: null },
  ...overrides,
});

const running = (id: string, at: string, overrides: Partial<EnvironmentThreadShell> = {}) =>
  idle(id, at, {
    runtime: {
      status: "running",
      activeRunId: RunId.make(`run-${id}`),
      providerInstanceId,
      providerName: null,
      lastError: null,
      updatedAt: at,
    },
    latestRun: {
      runId: RunId.make(`run-${id}`),
      status: "running",
      requestedAt: at,
      startedAt: at,
      completedAt: null,
      assistantMessageId: null,
    },
    ...overrides,
  });

const key = (thread: Pick<EnvironmentThreadShell, "environmentId" | "id">) =>
  scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));

const ids = (threads: ReadonlyArray<{ readonly id: string }>) => threads.map((thread) => thread.id);

const partition = (threads: ReadonlyArray<EnvironmentThreadShell>, workingShelfEnabled = true) =>
  partitionThreadList({
    threads,
    now: NOW,
    workingShelfEnabled,
    fwaiOverrideThread: automationThreadOverride<EnvironmentThreadShell>({ now: () => NOW }),
  });

describe("isAutomationThread", () => {
  it("is a thread a task's run opened, and not one a bound task posts into", () => {
    expect(isAutomationThread(idle("opened", NOW))).toBe(true);
    expect(isAutomationThread(idle("bound", NOW, { fwaiScheduledTaskId: undefined }))).toBe(false);
  });
});

describe("automationThreadNeedsUser", () => {
  it("is any request that waits on the user", () => {
    expect(automationThreadNeedsUser(idle("a", NOW))).toBe(false);
    expect(automationThreadNeedsUser(idle("a", NOW, { hasPendingApprovals: true }))).toBe(true);
    expect(automationThreadNeedsUser(idle("a", NOW, { hasPendingUserInput: true }))).toBe(true);
    expect(automationThreadNeedsUser(idle("a", NOW, { pendingSubagentRequest: "approval" }))).toBe(
      true,
    );
    expect(automationThreadNeedsUser(idle("a", NOW, { pendingGuestMessageCount: 1 }))).toBe(true);
    expect(automationThreadNeedsUser(idle("a", NOW, { proposedShareCount: 1 }))).toBe(true);
  });
});

describe("partitionThreadList with the automation override", () => {
  it("lists opened threads only in the folder, settled or not; a bound target stays put", () => {
    const result = partition([
      idle("fresh", NOW),
      idle("settled", NOW, { settledOverride: "settled", settledAt: NOW }),
      idle("bound", NOW, { fwaiScheduledTaskId: undefined }),
      idle("bound-settled", NOW, {
        fwaiScheduledTaskId: undefined,
        settledOverride: "settled",
        settledAt: NOW,
      }),
    ]);
    expect(ids(result.omittedThreads).toSorted()).toEqual(["fresh", "settled"]);
    expect(ids(result.activeThreads)).toEqual(["bound"]);
    expect(ids(result.settledThreads)).toEqual(["bound-settled"]);
    expect(ids(result.searchableThreads)).toContain("fresh");
    // Display only: the thread keeps its own settle state.
    expect(result.omittedThreads.find((thread) => thread.id === "settled")?.settledOverride).toBe(
      "settled",
    );
  });

  it("keeps a running thread in the folder, never in Working", () => {
    for (const workingShelfEnabled of [true, false]) {
      const result = partition([running("busy", NOW)], workingShelfEnabled);
      expect(ids(result.omittedThreads)).toEqual(["busy"]);
      expect(result.workingThreads).toEqual([]);
      expect(result.activeThreads).toEqual([]);
    }
  });

  it("moves a thread that waits on an approval or a question above, and back once answered", () => {
    const waiting = partition([
      running("approval", NOW, { hasPendingApprovals: true }),
      running("question", NOW, { hasPendingUserInput: true }),
    ]);
    expect(ids(waiting.activeThreads).toSorted()).toEqual(["approval", "question"]);
    expect(waiting.omittedThreads).toEqual([]);

    const answered = partition([running("approval", NOW), idle("question", NOW)]);
    expect(answered.activeThreads).toEqual([]);
    expect(ids(answered.omittedThreads).toSorted()).toEqual(["approval", "question"]);
  });

  it("lists a pinned thread in Pinned, and back in the folder once unpinned", () => {
    const pinned = partition([idle("pinned", NOW, { pinnedAt: NOW, pinOrderKey: "a0" })]);
    expect(ids(pinned.pinnedThreads)).toEqual(["pinned"]);
    expect(pinned.omittedThreads).toEqual([]);

    const unpinned = partition([idle("pinned", NOW)]);
    expect(unpinned.pinnedThreads).toEqual([]);
    expect(ids(unpinned.omittedThreads)).toEqual(["pinned"]);
  });

  it("lists a snoozed thread in Snoozed until it wakes", () => {
    const snoozed = partition([
      idle("snoozed", NOW, { snoozedAt: NOW, snoozedUntil: "2099-01-01T00:00:00.000Z" }),
    ]);
    expect(ids(snoozed.snoozedThreads)).toEqual(["snoozed"]);
    const woke = partition([
      idle("snoozed", NOW, { snoozedAt: NOW, snoozedUntil: "2026-06-01T00:00:00.000Z" }),
    ]);
    expect(ids(woke.omittedThreads)).toEqual(["snoozed"]);
  });

  it("leaves a group AI's thread to the group bot folder", () => {
    const bot = idle("bot", NOW);
    const keys = groupBotThreadKeys([
      [
        env,
        {
          relayLinked: true,
          tunnel: true,
          bots: [
            {
              id: "bot-1",
              conversationId: "group-1",
              name: "Helper",
              ownerUserId: "owner",
              ownerUsername: "owner",
              environmentId: env,
              threadId: bot.id,
              status: "active",
              pausedReason: null,
              policy: {
                mentionPolicy: "all_members",
                selectedUserIds: [],
                runtimeModeCeiling: null,
                allowSchedules: true,
              },
              createdSeq: 1,
              lastReplySeq: null,
              createdAt: NOW,
            },
          ],
        },
      ],
    ]);
    const threads = [bot, idle("automation", NOW)];
    const result = partitionThreadList({
      threads,
      now: NOW,
      workingShelfEnabled: true,
      fwaiOverrideThread: groupBotThreadOverride(
        keys,
        { workingShelfEnabled: true, isWorking: () => false },
        automationThreadOverride<EnvironmentThreadShell>({ now: () => NOW }),
      ),
    });
    const folder = buildAutomationFolder({
      omitted: result.omittedThreads,
      expanded: true,
      keyOf: key,
      isGroupBot: (threadKey) => keys.live.has(threadKey),
      selectedThreadKey: null,
    });
    expect(ids(result.omittedThreads).toSorted()).toEqual(["automation", "bot"]);
    expect(ids(folder.all)).toEqual(["automation"]);
  });
});

describe("buildAutomationFolder", () => {
  const threads = [
    idle("older", "2026-06-01T00:00:00.000Z", { settledOverride: "settled" }),
    running("busy", "2026-06-01T12:00:00.000Z"),
    idle("newest", "2026-06-01T18:00:00.000Z"),
    running("also-busy", "2026-05-30T00:00:00.000Z"),
    idle("not-automation", NOW, { fwaiScheduledTaskId: undefined }),
  ];
  const folder = (expanded: boolean, selectedThreadKey: string | null = null) =>
    buildAutomationFolder({
      omitted: threads,
      expanded,
      keyOf: key,
      isGroupBot: () => false,
      selectedThreadKey,
    });

  it("sorts by latest activity and counts the running threads", () => {
    const open = folder(true);
    expect(ids(open.all)).toEqual(["newest", "busy", "older", "also-busy"]);
    expect(ids(open.visible)).toEqual(ids(open.all));
    expect(open.running).toBe(2);
  });

  it("shows only the open thread's row while collapsed, and still counts the running ones", () => {
    const closed = folder(false, key(threads[0]!));
    expect(ids(closed.visible)).toEqual(["older"]);
    expect(closed.all).toHaveLength(4);
    expect(closed.running).toBe(2);
    expect(folder(false).visible).toEqual([]);
  });
});

describe("the folder's cap and the lane's pages", () => {
  const many = Array.from({ length: 30 }, (_, index) =>
    idle(
      `row-${String(index).padStart(2, "0")}`,
      `2026-05-${String(30 - index).padStart(2, "0")}T00:00:00.000Z`,
    ),
  );

  it("lists the first rows and the open thread, and counts the rest as hidden", () => {
    const folder = buildAutomationFolder({
      omitted: many,
      expanded: true,
      keyOf: key,
      isGroupBot: () => false,
      selectedThreadKey: key(many[29]!),
      limit: 25,
    });
    expect(folder.visible).toHaveLength(26);
    expect(folder.visible.at(-1)?.id).toBe("row-29");
    expect(folder.hidden).toBe(5);
  });

  const laneRow = (id: string, projectId: string, settledAt: string | null, automation = true) => ({
    environmentId: env,
    source: {
      projectId: projectId as EnvironmentThreadShell["projectId"],
      lineage: { ...base!.thread.lineage, parentThreadId: null, relationshipToParent: null },
      settledOverride: settledAt === null ? null : ("settled" as const),
      settledAt: settledAt === null ? null : DateTime.makeUnsafe(settledAt),
      ...(automation ? { fwaiScheduledTaskId: task } : {}),
    },
  });

  it("counts the scope's older automation threads the client does not hold", () => {
    const p1 = "project-1" as EnvironmentThreadShell["projectId"];
    const p2 = "project-2" as EnvironmentThreadShell["projectId"];
    const before = "2026-03-01T00:00:00.000Z";
    const lane = {
      before,
      beforeMs: Date.parse(before),
      counts: new Map([
        [p1, 4],
        [p2, 30],
      ]),
    };
    const pages = (read: number, frontier: { settledAt: string } | null) =>
      new Map([[env, { lane, pages: read, reads: [], frontier, status: "ready" as const }]]);
    const threads = [
      laneRow("older", p1, "2026-02-01T00:00:00.000Z"),
      laneRow("newer", p1, "2026-04-01T00:00:00.000Z"),
      laneRow("user", p1, "2026-02-01T00:00:00.000Z", false),
      laneRow("other project", p2, "2026-02-01T00:00:00.000Z"),
    ];
    const count = (
      projectIds: ReadonlyArray<typeof p1> | null,
      shelf = pages(0, { settledAt: before }),
    ) => unloadedAutomationCount({ scopes: [{ environmentId: env, projectIds }], shelf, threads });
    expect(count([p1])).toBe(3);
    expect(count([p2])).toBe(29);
    expect(count(null)).toBe(32);
    expect(count([p1], pages(2, null)), "every page is read").toBe(0);
  });

  it("offers older pages only while some are left to load", () => {
    const cursor = { settledAt: "2026-01-01T00:00:00.000Z" };
    const lane = (pages: number) =>
      new Map([
        [env, { lane: null, pages, reads: [], frontier: cursor, status: "ready" as const }],
      ]);
    // Before the first page, the counts may name only rows the snapshot already holds.
    expect(automationsReadable(lane(0), 0)).toBe(false);
    expect(automationsReadable(lane(0), 3)).toBe(true);
    expect(automationsReadable(lane(1), 0)).toBe(true);
  });

  it("asks one more page only of environments that have more to read", () => {
    const more = EnvironmentId.make("environment-more");
    const done = EnvironmentId.make("environment-done");
    const loading = EnvironmentId.make("environment-loading");
    const cursor = { settledAt: "2026-01-01T00:00:00.000Z" };
    const NO_LANE = { lane: null, pages: 0, reads: [], status: "ready" as const };
    const next = nextAutomationPages(
      new Map([[more, 1]]),
      new Map([
        [more, { ...NO_LANE, frontier: cursor }],
        [done, { ...NO_LANE, frontier: null }],
        [loading, { ...NO_LANE, frontier: cursor, status: "pending" as const }],
      ]),
    );
    expect([...next]).toEqual([[more, 2]]);
  });
});
