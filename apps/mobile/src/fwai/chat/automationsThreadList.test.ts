import {
  groupBotThreadOverride,
  type GroupBotThreadKeys,
} from "@t3tools/client-runtime/state/chat";
import { automationThreadOverride } from "@t3tools/client-runtime/state/fwai-automation-threads";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { EnvironmentId, ProjectId, RunId, ScheduledTaskId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  buildThreadListItems,
  buildThreadListRowItems,
  getThreadListOrderedSection,
  threadListRowsAreEqual,
  type ThreadListRowItem,
} from "../../features/threads/threadList";
import { makeThreadShellFixture } from "../../test-fixtures";
import { relativeTime } from "../../lib/time";
import {
  type AutomationsPaging,
  arrangeParked,
  automationsShownByMore,
  buildFwaiGroupBotItems,
  hasFolder,
} from "./groupBotItems";

// The "Automations" folder on the phone list and the iPad sidebar, after the group bot
// folder: which threads list there, its header and its rows.

const environmentId = EnvironmentId.make("environment-1");
const NOW = "2026-06-02T00:00:00.000Z";
const projectId = ProjectId.make("project-1");
const task = ScheduledTaskId.make("task:nightly");

const thread = (
  id: string,
  extra: Partial<EnvironmentThreadShell> = {},
): EnvironmentThreadShell => ({
  ...makeThreadShellFixture({ environmentId, id: ThreadId.make(id), title: id, projectId }),
  fwaiScheduledTaskId: task,
  latestUserMessageAt: NOW,
  ...extra,
});

const runningThread = (id: string, at: string) =>
  thread(id, {
    latestUserMessageAt: at,
    runtime: {
      status: "running",
      activeRunId: RunId.make(`run-${id}`),
      providerInstanceId: makeThreadShellFixture().providerInstanceId,
      providerName: null,
      lastError: null,
      updatedAt: at,
    },
  });

const automation = thread("automation", { latestUserMessageAt: "2026-06-01T10:00:00.000Z" });
const settledAutomation = thread("settled-automation", {
  settledOverride: "settled",
  settledAt: NOW,
  latestUserMessageAt: "2026-06-01T09:00:00.000Z",
});
const busy = runningThread("busy", "2026-06-01T11:00:00.000Z");
const asking = thread("asking", { hasPendingApprovals: true });
const pinned = thread("pinned", { pinnedAt: "2026-06-01T00:00:00.000Z", pinOrderKey: "a0" });
const bound = thread("bound", { fwaiScheduledTaskId: undefined });
const botAutomation = thread("bot-automation");
const threads = [automation, settledAutomation, busy, asking, pinned, bound, botAutomation];

const groupBotKeys: GroupBotThreadKeys = {
  live: new Set([`${environmentId}:${botAutomation.id}`]),
  retired: new Set(),
  signature: "bot-automation|",
};
const isWorking = (candidate: EnvironmentThreadShell) => candidate.id === busy.id;
const override = groupBotThreadOverride(
  groupBotKeys,
  { workingShelfEnabled: true, isWorking },
  automationThreadOverride({ now: () => NOW }),
);

const layout = () =>
  buildThreadListItems({
    threads,
    environmentId: null,
    searchQuery: "",
    now: NOW,
    workingShelfEnabled: true,
    workingShelfExpanded: true,
    settledShelfExpanded: true,
    isWorking,
    fwaiOverrideThread: override,
  });

const ids = (items: ReadonlyArray<{ readonly thread: EnvironmentThreadShell }>) =>
  items.map((item) => item.thread.id);
const listIds = (items: ReadonlyArray<{ readonly type: string; readonly key?: string }>) =>
  items.map((item) =>
    item.type === "list-thread"
      ? (item as Extract<ThreadListRowItem, { type: "list-thread" }>).item.thread.id
      : (item.key ?? item.type),
  );

const items = (input: { automationsExpanded: boolean; selectedThreadKey?: string | null }) => {
  const result = layout();
  return buildFwaiGroupBotItems({
    base: buildThreadListRowItems({
      ...result,
      pendingTasks: [],
      workingShelfExpanded: true,
      settledShelfExpanded: true,
      includeSharedThreads: true,
    }),
    omitted: result.fwaiOmittedThreads,
    expanded: false,
    automationsExpanded: input.automationsExpanded,
    isGroupBot: (threadKey) => groupBotKeys.live.has(threadKey),
    disabled: false,
    selectedThreadKey: input.selectedThreadKey ?? null,
    showMore: null,
  });
};

describe("the thread list with automation threads", () => {
  it("lists them only in the folder, running or settled; pinned, asking and bound ones stay put", () => {
    const result = layout();
    expect(ids(result.items).toSorted()).toEqual([asking.id, bound.id, pinned.id].toSorted());
    expect(result.workingCount).toBe(0);
    expect(result.fwaiOmittedThreads?.map((item) => item.id).toSorted()).toEqual(
      [automation.id, settledAutomation.id, busy.id, botAutomation.id].toSorted(),
    );
  });

  it("never orders a thread in the folder, and orders one waiting on the user as before", () => {
    const active = getThreadListOrderedSection({
      threads,
      section: "active",
      now: NOW,
      fwaiOverrideThread: override,
    });
    expect(active.map((item) => item.id).toSorted()).toEqual([asking.id, bound.id].toSorted());
    const pinnedSection = getThreadListOrderedSection({
      threads,
      section: "pinned",
      now: NOW,
      fwaiOverrideThread: override,
    });
    expect(pinnedSection.map((item) => item.id)).toEqual([pinned.id]);
  });

  it("leaves the folder's threads out of the arrangement sheet", () => {
    const parked = arrangeParked(
      [automation, settledAutomation],
      groupBotThreadOverride(
        groupBotKeys,
        { workingShelfEnabled: false, isWorking: () => false },
        automationThreadOverride({ now: () => NOW }),
      ),
      () => false,
      NOW,
    );
    expect(parked).toEqual({ snoozed: [], settled: [] });
  });
});

describe("buildFwaiGroupBotItems with the Automations folder", () => {
  it("follows the group bot folder, sorted by latest activity; only settled rows are slim", () => {
    const list = items({ automationsExpanded: true });
    expect(listIds(list).slice(-5)).toEqual([
      "v2-fwai-group-bot",
      "v2-fwai-automations",
      busy.id,
      automation.id,
      settledAutomation.id,
    ]);
    const header = list.find((item) => "key" in item && item.key === "v2-fwai-automations");
    expect(header).toMatchObject({ folder: "automations", count: 3, running: 1, expanded: true });
    const rows = list.slice(-3) as Array<Extract<ThreadListRowItem, { type: "list-thread" }>>;
    // Unsettled rows keep their status and offer Settle; the settled one offers Unsettle.
    expect(rows.map((row) => row.item.variant)).toEqual(["folder", "folder", "slim"]);
    expect(rows[0]!.timeLabel).toBe("");
    // Timed by activity, like the folder's order, not by its settle.
    expect(rows[2]!.timeLabel).toBe(relativeTime(settledAutomation.latestUserMessageAt!));
    expect(rows[2]!.reorderSupported).toBe(false);
  });

  it("lists a page of rows, then Show more for the rest or for older pages", () => {
    const many = Array.from({ length: 30 }, (_, index) =>
      thread(`many-${index}`, {
        latestUserMessageAt: `2026-05-${String(30 - index).padStart(2, "0")}T00:00:00.000Z`,
      }),
    );
    const paging = (extra: Partial<AutomationsPaging> = {}): AutomationsPaging => ({
      limit: 25,
      scopeKey: "scope",
      requested: [[{ environmentId, projectIds: null }, 0]],
      unloaded: 0,
      readable: false,
      loading: false,
      failed: false,
      ...extra,
    });
    const build = (automations: AutomationsPaging, omitted = many) =>
      buildFwaiGroupBotItems({
        base: [] as ThreadListRowItem[],
        omitted,
        expanded: false,
        automationsExpanded: true,
        automations,
        isGroupBot: () => false,
        disabled: false,
        selectedThreadKey: null,
        showMore: null,
      });
    const capped = build(paging());
    expect(capped.filter((item) => item.type === "list-thread")).toHaveLength(25);
    expect(capped.at(-1)).toMatchObject({
      type: "v2-fwai-automations-more",
      more: { hidden: 5, requested: [[{ environmentId, projectIds: null }, 0]] },
    });
    const header = (list: ReturnType<typeof build>) =>
      list.find((item) => "key" in item && item.key === "v2-fwai-automations");
    expect(header(build(paging({ unloaded: 40 })))).toMatchObject({ count: 70 });
    // Every row of this scope is older than the snapshot's cut: the folder still shows to page them.
    expect(
      build(paging({ unloaded: 40, readable: true }), [])
        .map((item) => item.type)
        .slice(-2),
    ).toEqual(["v2-fwai-group-bot", "v2-fwai-automations-more"]);
    const all = build(paging({ limit: 50 }));
    expect(all.at(-1)?.type).toBe("list-thread");
    expect(build(paging({ limit: 50, readable: true })).at(-1)).toMatchObject({
      more: { hidden: 0 },
    });
    expect(build(paging({ limit: 50, loading: true })).at(-1)).toMatchObject({
      more: { state: "loading" },
    });
  });

  it("adds no folder to search results, and moves Settled's Show more only before a folder", () => {
    const automations: AutomationsPaging = {
      limit: 25,
      scopeKey: "scope",
      requested: [[{ environmentId, projectIds: null }, 0]],
      unloaded: 40,
      readable: true,
      loading: false,
      failed: false,
    };
    const build = (omitted: ReadonlyArray<EnvironmentThreadShell> | undefined) =>
      buildFwaiGroupBotItems({
        base: [] as ThreadListRowItem[],
        omitted,
        expanded: false,
        automationsExpanded: true,
        automations,
        isGroupBot: () => false,
        disabled: false,
        selectedThreadKey: null,
        showMore: null,
      });
    // A search lists no omitted threads: its empty state ("No results") stays.
    expect(build(undefined)).toEqual([]);
    expect(hasFolder({ fwaiOmittedThreads: undefined }, { automations })).toBe(false);
    // Only unloaded rows: the folder shows, so Settled's Show more is a row, not the footer too.
    expect(build([]).length).toBeGreaterThan(0);
    expect(hasFolder({ fwaiOmittedThreads: [] }, { automations })).toBe(true);
    expect(hasFolder({ fwaiOmittedThreads: [] }, { automations: { unloaded: 0 } })).toBe(false);
  });

  it("labels Show more with the rows its tap lists, older unloaded ones included", () => {
    expect(automationsShownByMore({ hidden: 0, unloaded: 6 })).toBe(6);
    expect(automationsShownByMore({ hidden: 7, unloaded: 12 })).toBe(19);
    expect(automationsShownByMore({ hidden: 30, unloaded: 12 })).toBe(25);
    expect(automationsShownByMore({ hidden: 0, unloaded: 0 })).toBe(25);
  });

  it("keeps only the open thread's row while collapsed, and still counts the running ones", () => {
    expect(listIds(items({ automationsExpanded: false })).slice(-1)).toEqual([
      "v2-fwai-automations",
    ]);
    const open = items({
      automationsExpanded: false,
      selectedThreadKey: `${environmentId}:${automation.id}`,
    });
    expect(listIds(open).slice(-2)).toEqual(["v2-fwai-automations", automation.id]);
    expect(open.find((item) => "key" in item && item.key === "v2-fwai-automations")).toMatchObject({
      running: 1,
      expanded: false,
    });
  });

  it("rebuilds its header equal, and not equal once a thread starts running", () => {
    const header = (list: ReturnType<typeof items>) =>
      list.find((item) => "key" in item && item.key === "v2-fwai-automations") as ThreadListRowItem;
    const first = header(items({ automationsExpanded: false }));
    expect(threadListRowsAreEqual(first, header(items({ automationsExpanded: false })))).toBe(true);
    expect(threadListRowsAreEqual(first, { ...first, running: 2 } as ThreadListRowItem)).toBe(
      false,
    );
  });
});
