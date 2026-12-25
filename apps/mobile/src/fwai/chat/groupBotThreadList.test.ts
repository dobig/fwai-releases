import {
  type GroupBotThreadKeys,
  groupBotThreadOverride,
} from "@t3tools/client-runtime/state/chat";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  buildThreadListItems,
  buildThreadListRowItems,
  getThreadListOrderedSection,
  threadListRowsAreEqual,
  type ThreadListRowItem,
} from "../../features/threads/threadList";
import { makeThreadShellFixture } from "../../test-fixtures";
import {
  arrangeParked,
  buildFwaiGroupBotItems,
  fwaiItemsEqual,
  rowOverrides,
} from "./groupBotItems";

// The "Group bot" folder on the phone list and the iPad sidebar: where a group AI's thread lists,
// the folder's items after Settled, and the rows' missing pin, settle, snooze and swipe.

const environmentId = EnvironmentId.make("environment-1");
const NOW = "2026-06-02T00:00:00.000Z";
const projectId = ProjectId.make("project-1");
const otherProject = ProjectId.make("project-2");

const thread = (id: string, extra: Partial<EnvironmentThreadShell> = {}) =>
  makeThreadShellFixture({ environmentId, id: ThreadId.make(id), title: id, projectId, ...extra });

const keys = (live: string[], retired: string[] = []): GroupBotThreadKeys => ({
  live: new Set(live.map((id) => `${environmentId}:${id}`)),
  retired: new Set(retired.map((id) => `${environmentId}:${id}`)),
  signature: `${live.join(",")}|${retired.join(",")}`,
});

const bot = thread("bot", { pinnedAt: "2026-06-01T00:00:00.000Z" });
const working = thread("working-bot");
const retired = thread("retired-bot", { snoozedAt: NOW, snoozedUntil: "2099-01-01T00:00:00.000Z" });
const plain = thread("plain");
const settled = thread("settled", { settledOverride: "settled", settledAt: NOW });
const elsewhere = thread("elsewhere-bot", { projectId: otherProject });
const threads = [bot, working, retired, plain, settled, elsewhere];

const groupBotKeys = keys(["bot", "working-bot", "elsewhere-bot"], ["retired-bot"]);
const isWorking = (candidate: EnvironmentThreadShell) => candidate.id === working.id;
const override = groupBotThreadOverride(groupBotKeys, { workingShelfEnabled: true, isWorking });

const layout = (
  input: Partial<Parameters<typeof buildThreadListItems>[0]> = {},
): ReturnType<typeof buildThreadListItems> =>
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
    ...input,
  });

const ids = (items: ReadonlyArray<{ readonly thread: EnvironmentThreadShell }>) =>
  items.map((item) => item.thread.id);
const listIds = (items: ReadonlyArray<{ readonly type: string }>) =>
  items.map((item) =>
    item.type === "list-thread"
      ? (item as Extract<ThreadListRowItem, { type: "list-thread" }>).item.thread.id
      : item.type,
  );

describe("the thread list with group AIs", () => {
  it("lists a live bot only in the folder, a working one in Working, a retired one in Settled", () => {
    const result = layout();
    expect(ids(result.items).toSorted()).toEqual(
      [plain.id, working.id, settled.id, retired.id].toSorted(),
    );
    expect(result.workingCount).toBe(1);
    expect(ids(result.items)).not.toContain(bot.id);
    expect(result.items.find((item) => item.thread.id === bot.id)).toBeUndefined();
    expect(result.items.find((item) => item.thread.id === retired.id)).toMatchObject({
      variant: "slim",
      snoozed: false,
      pinned: false,
    });
    expect(result.fwaiOmittedThreads?.map((item) => item.id).sort()).toEqual(
      [bot.id, elsewhere.id].sort(),
    );
  });

  it("applies the project scope to the folder too", () => {
    const result = layout({ projectRefs: [{ environmentId, projectId }] });
    expect(result.fwaiOmittedThreads?.map((item) => item.id)).toEqual([bot.id]);
  });

  it("does not split while searching, so a group AI's thread is found", () => {
    const result = layout({ searchQuery: "bot" });
    expect(result.fwaiOmittedThreads).toBeUndefined();
    expect(ids(result.items)).toContain(bot.id);
  });

  it("never orders a group AI's thread", () => {
    const pinned = getThreadListOrderedSection({
      threads,
      section: "pinned",
      now: NOW,
      fwaiOverrideThread: override,
    });
    expect(pinned).toEqual([]);
    const active = getThreadListOrderedSection({
      threads,
      section: "active",
      now: NOW,
      fwaiOverrideThread: override,
    });
    expect(ids(active.map((item) => ({ thread: item })))).toEqual([plain.id]);
  });
});

describe("buildFwaiGroupBotItems", () => {
  const base = (result: ReturnType<typeof layout>) =>
    buildThreadListRowItems({
      ...result,
      pendingTasks: [],
      workingShelfExpanded: true,
      settledShelfExpanded: true,
      includeSharedThreads: true,
    });

  it("puts the folder after Settled and its Show more, with card rows that cannot move", () => {
    const result = layout({ projectRefs: [{ environmentId, projectId }] });
    const items = buildFwaiGroupBotItems({
      base: base(result),
      omitted: result.fwaiOmittedThreads,
      expanded: true,
      disabled: false,
      selectedThreadKey: null,
      showMore: { hiddenCount: 3 },
    });
    const order = listIds(items);
    expect(order.indexOf("v2-fwai-show-more")).toBeGreaterThan(order.indexOf("list-settled-shelf"));
    expect(order.slice(-2)).toEqual(["v2-fwai-group-bot", bot.id]);
    const row = items.at(-1) as Extract<ThreadListRowItem, { type: "list-thread" }>;
    expect(row.item).toMatchObject({ variant: "card", pinned: false, snoozed: false });
    expect(row).toMatchObject({ reorderSupported: false, canMoveUp: false, canMoveDown: false });
    expect(items.at(-2)).toMatchObject({ count: 1, expanded: true });
  });

  it("keeps only the open thread's row while collapsed", () => {
    const result = layout();
    const build = (selectedThreadKey: string | null) =>
      buildFwaiGroupBotItems({
        base: base(result),
        omitted: result.fwaiOmittedThreads,
        expanded: false,
        disabled: false,
        selectedThreadKey,
        showMore: null,
      });
    expect(listIds(build(null)).slice(-1)).toEqual(["v2-fwai-group-bot"]);
    expect(listIds(build(`${environmentId}:${bot.id}`)).slice(-2)).toEqual([
      "v2-fwai-group-bot",
      bot.id,
    ]);
  });

  it("lists the shared threads before the folder when nothing else would", () => {
    const items = buildFwaiGroupBotItems({
      base: [] as ThreadListRowItem[],
      omitted: [bot],
      expanded: false,
      disabled: false,
      selectedThreadKey: null,
      showMore: null,
    });
    expect(listIds(items)).toEqual(["v2-shared", "v2-fwai-group-bot"]);
  });

  it("returns the list itself without a folder, and compares equal when rebuilt", () => {
    const list = base(layout({ fwaiOverrideThread: undefined }));
    const input = {
      base: list,
      omitted: [],
      expanded: false,
      disabled: false,
      selectedThreadKey: null,
      showMore: null,
    };
    expect(buildFwaiGroupBotItems(input)).toBe(list);
    const first = buildFwaiGroupBotItems({ ...input, base: [], omitted: [bot] });
    const second = buildFwaiGroupBotItems({ ...input, base: [], omitted: [bot] });
    const header = (items: typeof first) =>
      items.find((item) => item.type === "v2-fwai-group-bot") as ThreadListRowItem;
    expect(threadListRowsAreEqual(header(first), header(second))).toBe(true);
  });
});

describe("a group AI's topics in the folder", () => {
  const topic = thread("chat-bot-topic-t1");
  const input = (expanded: boolean) => ({
    base: [] as ThreadListRowItem[],
    omitted: [bot],
    expanded,
    disabled: false,
    selectedThreadKey: null,
    showMore: null,
    topicsOf: (parent: EnvironmentThreadShell) => (parent.id === bot.id ? [topic] : []),
  });

  it("lists each topic's side chat under its AI's row while the folder is open", () => {
    const items = buildFwaiGroupBotItems(input(true));
    expect(listIds(items)).toEqual(["v2-shared", "v2-fwai-group-bot", bot.id, topic.id]);
    const row = items.at(-1) as Extract<ThreadListRowItem, { type: "list-thread" }>;
    expect(row.item.variant).toBe("folder");
    // The folder counts the AIs, not their topics.
    expect(items.at(1)).toMatchObject({ count: 1 });
    expect(listIds(buildFwaiGroupBotItems(input(false)))).toEqual([
      "v2-shared",
      "v2-fwai-group-bot",
    ]);
  });

  it("offers no pin, settle, snooze or swipe on a topic's row", () => {
    expect(rowOverrides(keys([]), topic)).toMatchObject({
      settlementSupported: false,
      pinningSupported: false,
      swipeEnabled: false,
    });
  });
});

describe("rowOverrides", () => {
  it("takes pin, settle, snooze and auto-settle off a group AI's row, and swipe off a live one", () => {
    expect(rowOverrides(groupBotKeys, bot)).toEqual({
      settlementSupported: false,
      snoozeSupported: false,
      pinningSupported: false,
      autoSettleOptOutSupported: false,
      reorderSupported: false,
      wokeAt: null,
      swipeEnabled: false,
    });
    expect(rowOverrides(groupBotKeys, retired)).not.toHaveProperty("swipeEnabled");
    expect(rowOverrides(groupBotKeys, retired)).toMatchObject({ settlementSupported: false });
    expect(rowOverrides(groupBotKeys, plain)).toEqual({});
  });
});

describe("arrangeParked", () => {
  const arrangementOverride = groupBotThreadOverride<EnvironmentThreadShell>(groupBotKeys, {
    workingShelfEnabled: false,
    isWorking: () => false,
  });
  const snoozedPlain = thread("snoozed-plain", {
    snoozedAt: NOW,
    snoozedUntil: "2099-01-01T00:00:00.000Z",
  });
  const isSnoozed = (candidate: EnvironmentThreadShell) => candidate.snoozedUntil != null;

  it("leaves out a live group AI's thread and settles a retired one whatever its snooze", () => {
    const result = arrangeParked(
      [bot, retired, snoozedPlain, settled],
      arrangementOverride,
      isSnoozed,
      NOW,
    );
    expect(result.snoozed.map((item) => item.id)).toEqual([snoozedPlain.id]);
    expect(result.settled.map((item) => item.id)).toEqual([retired.id, settled.id]);
  });

  it("keeps a retired thread settled without its server config or with queued messages", () => {
    // The override reads only the binding, so neither config nor the outbox moves it.
    const queuedRetired = thread("retired-bot", { settledOverride: null, settledAt: null });
    const result = arrangeParked([queuedRetired], arrangementOverride, isSnoozed, NOW);
    expect(result.settled.map((item) => item.id)).toEqual([queuedRetired.id]);
  });
});

describe("fwaiItemsEqual", () => {
  it("compares the folder header, Show more and shared threads, and leaves the rest", () => {
    const header = {
      type: "v2-fwai-group-bot",
      key: "v2-fwai-group-bot",
      count: 1,
      expanded: false,
      disabled: false,
    };
    expect(fwaiItemsEqual(header, { ...header })).toBe(true);
    const bigger: typeof header = { ...header, count: 2 };
    expect(fwaiItemsEqual(header, bigger)).toBe(false);
    const more = { type: "v2-fwai-show-more", key: "v2-fwai-show-more", hiddenCount: 3 };
    expect(fwaiItemsEqual(more, { ...more })).toBe(true);
    const loading: typeof more & { readonly state: string } = { ...more, state: "loading" };
    expect(fwaiItemsEqual(more, loading)).toBe(false);
    expect(fwaiItemsEqual({ type: "v2-shared" }, { type: "v2-shared" })).toBe(true);
    expect(fwaiItemsEqual({ type: "list-thread" }, { type: "list-thread" })).toBeUndefined();
  });
});
