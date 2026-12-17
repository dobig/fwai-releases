// oxlint-disable effecttsgo/global-date -- Shells carry ISO times; fixtures count back from one instant.
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { scopeThreadRef, scopedThreadKey } from "../../environment/scoped.ts";
import type { EnvironmentThreadShell } from "../models.ts";
import { partitionThreadList } from "../threadList.ts";
import { activeOrderKeyAt, planPinnedReorder } from "../threadSort.ts";
import { resolveThreadListRowStatus } from "../threadStatus.ts";
import {
  createFwaiUnreadFirst,
  fwaiPlanUnreadFirstDrop,
  fwaiThreadNeedsYou,
} from "./fwaiUnreadFirst.ts";

const NOW_MS = Date.parse("2026-12-15T12:00:00.000Z");
const NOW = new Date(NOW_MS).toISOString();
const ago = (minutes: number) => new Date(NOW_MS - minutes * 60_000).toISOString();

type Run = NonNullable<EnvironmentThreadShell["latestRun"]>;

function shell(
  id: string,
  input: {
    readonly createdAgo: number;
    readonly completedAgo?: number;
    readonly runStatus?: Run["status"];
    readonly visitedAgo?: number | null;
  } & Partial<EnvironmentThreadShell>,
): EnvironmentThreadShell {
  const { createdAgo, completedAgo, runStatus = "completed", visitedAgo = null, ...rest } = input;
  const thread: Partial<EnvironmentThreadShell> = {
    id: ThreadId.make(id),
    environmentId: EnvironmentId.make("env-a"),
    projectId: ProjectId.make("project-a"),
    title: id,
    createdAt: ago(createdAgo),
    updatedAt: ago(createdAgo),
    archivedAt: null,
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: ThreadId.make(id) },
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    runtime: null,
    latestRun:
      completedAgo === undefined
        ? null
        : ({
            runId: `${id}-run`,
            status: runStatus,
            requestedAt: ago(completedAgo + 1),
            startedAt: ago(completedAgo + 1),
            completedAt: ago(completedAgo),
          } as Run),
    lastVisitedAt: visitedAgo === null ? null : ago(visitedAgo),
    ...rest,
  };
  return thread as EnvironmentThreadShell;
}

const keyOf = (thread: EnvironmentThreadShell) =>
  scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));

function activeIds(
  threads: readonly EnvironmentThreadShell[],
  options: {
    readonly workingShelfEnabled: boolean;
    readonly needsYou?: (thread: EnvironmentThreadShell) => boolean;
  },
) {
  return partitionThreadList({
    threads,
    now: NOW,
    workingShelfEnabled: options.workingShelfEnabled,
    fwaiNeedsYou: options.needsYou,
  }).activeThreads.map((thread) => thread.id);
}

// Newest return first: fresh (just created), readLate, unreadMid, unreadEarly, readEarly.
const unreadEarly = shell("unread-early", { createdAgo: 120, completedAgo: 60, visitedAgo: 90 });
const unreadMid = shell("unread-mid", { createdAgo: 110, completedAgo: 30, visitedAgo: 40 });
const readLate = shell("read-late", { createdAgo: 100, completedAgo: 10, visitedAgo: 5 });
const readEarly = shell("read-early", { createdAgo: 130, completedAgo: 90, visitedAgo: 80 });
const fresh = shell("fresh", { createdAgo: 2 });
const threads = [readEarly, unreadEarly, fresh, readLate, unreadMid];

describe("unread rows first in Active", () => {
  it("lists an older unread completion above a newer read one, each part newest first", () => {
    expect(activeIds(threads, { workingShelfEnabled: true })).toEqual([
      "fresh",
      "read-late",
      "unread-mid",
      "unread-early",
      "read-early",
    ]);
    const pass = createFwaiUnreadFirst().pass(null, NOW);
    expect(activeIds(threads, { workingShelfEnabled: true, needsYou: pass })).toEqual([
      "unread-mid",
      "unread-early",
      "fresh",
      "read-late",
      "read-early",
    ]);
  });

  it("leaves the manual order alone with the Working section off", () => {
    const arranged = threads.map((thread, index) =>
      Object.assign({}, thread, { activeOrderKey: activeOrderKeyAt(NOW_MS - index * 60_000) }),
    );
    const before = activeIds(arranged, { workingShelfEnabled: false });
    const pass = createFwaiUnreadFirst().pass(null, NOW);
    expect(activeIds(arranged, { workingShelfEnabled: false, needsYou: pass })).toEqual(before);
    expect(before).toEqual(["read-early", "unread-early", "fresh", "read-late", "unread-mid"]);
  });

  it("lists requests, unseen failures and wakes first, and a seen failure with the read rows", () => {
    const base = { createdAgo: 200, completedAgo: 150, visitedAgo: 100 };
    const failedRuntime = {
      status: "failed",
      lastErrorClass: null,
    } as EnvironmentThreadShell["runtime"];
    const failedUnseen = shell("failed-unseen", {
      ...base,
      completedAgo: 20,
      runStatus: "failed",
      visitedAgo: 30,
      runtime: failedRuntime,
    });
    const failedSeen = shell("failed-seen", {
      ...base,
      completedAgo: 20,
      runStatus: "failed",
      visitedAgo: 10,
      runtime: failedRuntime,
    });
    const limited = (id: string, visitedAgo: number) =>
      shell(id, {
        ...base,
        completedAgo: 25,
        runStatus: "failed",
        visitedAgo,
        runtime: {
          status: "failed",
          lastErrorClass: "usage_limit",
        } as EnvironmentThreadShell["runtime"],
      });
    const woke = shell("woke", {
      ...base,
      snoozedAt: ago(60),
      snoozedUntil: ago(5),
    });
    const approval = shell("approval", { ...base, hasPendingApprovals: true });
    const input = shell("input", { ...base, hasPendingUserInput: true });
    const request = shell("request", { ...base, pendingGuestMessageCount: 1 });
    const action = shell("action", {
      ...base,
      hasPendingUserInput: true,
      pendingBackgroundTasks: [
        { needsUserAction: true },
      ] as unknown as EnvironmentThreadShell["pendingBackgroundTasks"],
    });
    const read = shell("read", base);

    // Each fixture shows the label it stands for, so every branch below is exercised.
    expect(
      [failedUnseen, failedSeen, approval, input, action, request, read].map(
        resolveThreadListRowStatus,
      ),
    ).toEqual(["failed", "ready", "approval", "input", "action", "request", "ready"]);

    const needsYou = (thread: EnvironmentThreadShell) => fwaiThreadNeedsYou(thread, NOW);
    expect(needsYou(failedUnseen)).toBe(true);
    expect(needsYou(limited("limited-unseen", 30))).toBe(true);
    expect(needsYou(woke)).toBe(true);
    expect(needsYou(approval)).toBe(true);
    expect(needsYou(input)).toBe(true);
    expect(needsYou(request)).toBe(true);
    expect(needsYou(action)).toBe(true);
    expect(needsYou(failedSeen)).toBe(false);
    expect(needsYou(limited("limited-seen", 10))).toBe(false);
    expect(needsYou(read)).toBe(false);
    // Imported history: a failed run never visited, but its row shows no label.
    expect(needsYou(shell("imported", { ...base, runStatus: "failed", visitedAgo: null }))).toBe(
      false,
    );
    // Opening the woken thread acknowledges the wake.
    expect(needsYou({ ...woke, lastVisitedAt: ago(1) })).toBe(false);

    const pass = createFwaiUnreadFirst().pass(null, NOW);
    const listed = activeIds(
      [read, failedSeen, failedUnseen, woke, approval, input, action, request],
      { workingShelfEnabled: true, needsYou: pass },
    );
    expect(listed.slice(6)).toEqual(expect.arrayContaining(["read", "failed-seen"]));
    expect(listed.slice(0, 6)).toEqual(
      expect.arrayContaining(["failed-unseen", "woke", "approval", "input", "action", "request"]),
    );
  });

  it("keeps the open unread thread with the unread rows until the user leaves it", () => {
    const tracker = createFwaiUnreadFirst();
    const list = (selected: string | null, rows: readonly EnvironmentThreadShell[]) =>
      activeIds(rows, { workingShelfEnabled: true, needsYou: tracker.pass(selected, NOW) });
    const opened = { ...unreadEarly, lastVisitedAt: ago(0) };
    const afterOpen = threads.map((thread) => (thread === unreadEarly ? opened : thread));
    const openKey = keyOf(unreadEarly);

    expect(list(null, threads).slice(0, 2)).toEqual(["unread-mid", "unread-early"]);
    // Opened: the visit lands, and the row stays where the user found it.
    expect(list(openKey, threads).slice(0, 2)).toEqual(["unread-mid", "unread-early"]);
    expect(list(openKey, afterOpen).slice(0, 2)).toEqual(["unread-mid", "unread-early"]);
    expect(tracker.listedFirst(openKey)).toBe(true);
    // Back to the list: it falls into the read rows at its time.
    expect(list(null, afterOpen)).toEqual([
      "unread-mid",
      "fresh",
      "read-late",
      "unread-early",
      "read-early",
    ]);
    expect(tracker.listedFirst(openKey)).toBe(false);
  });

  it("drops an opened thread when another thread opens, and never lifts a read thread", () => {
    const tracker = createFwaiUnreadFirst();
    const list = (selected: string | null, rows: readonly EnvironmentThreadShell[]) =>
      activeIds(rows, { workingShelfEnabled: true, needsYou: tracker.pass(selected, NOW) });
    const afterOpen = threads.map((thread) =>
      thread === unreadEarly ? { ...unreadEarly, lastVisitedAt: ago(0) } : thread,
    );
    list(null, threads);
    list(keyOf(unreadEarly), afterOpen);
    expect(list(keyOf(readLate), afterOpen)).toEqual([
      "unread-mid",
      "fresh",
      "read-late",
      "unread-early",
      "read-early",
    ]);
    // A new completion, or Mark unread, brings it back up.
    const unreadAgain = afterOpen.map((thread) =>
      thread.id === unreadEarly.id ? { ...thread, lastVisitedAt: ago(90) } : thread,
    );
    expect(list(keyOf(readLate), unreadAgain).slice(0, 2)).toEqual(["unread-mid", "unread-early"]);
  });
});

describe("fwaiPlanUnreadFirstDrop", () => {
  // Display order: unread U1 U2, then read R1 R2. Keys rise within each part but not across.
  const keyAt = (minutesAgo: number) => activeOrderKeyAt(NOW_MS - minutesAgo * 60_000);
  const keysById = new Map([
    ["U1", keyAt(60)],
    ["U2", keyAt(120)],
    ["R1", keyAt(5)],
    ["R2", keyAt(10)],
    ["R3", keyAt(200)],
  ]);
  const first = new Set(["U1", "U2"]);
  const listedFirst = (key: string) => first.has(key);
  const current = ["U1", "U2", "R1", "R2", "R3"];
  const plan = (input: {
    readonly activeKey: string;
    readonly target: { readonly section: string; readonly activeOrder: readonly string[] };
    readonly activeOrder: readonly string[];
  }) => {
    const order = input.target.activeOrder;
    if (order.every((key, index) => key === input.activeOrder[index])) {
      return { kind: "none" as const };
    }
    const assignments = planPinnedReorder({
      orderedIds: order,
      keysById,
      movedId: input.activeKey,
    });
    return { kind: "move-active" as const, order, assignments };
  };

  it("places a read thread dropped on the boundary at the top of the read rows with one write", () => {
    const planned = fwaiPlanUnreadFirstDrop(plan, listedFirst, {
      activeKey: "R3",
      target: { section: "active", activeOrder: ["U1", "U2", "R3", "R1", "R2"] },
      activeOrder: current,
    });
    expect(planned.kind).toBe("move-active");
    if (planned.kind !== "move-active") return;
    expect(planned.assignments).toHaveLength(1);
    expect(planned.assignments[0]!.orderKey < keysById.get("R1")!).toBe(true);
    expect(planned.order).toEqual(["U1", "U2", "R3", "R1", "R2"]);
  });

  it("lists a read thread dropped above the unread rows first among the read rows", () => {
    const planned = fwaiPlanUnreadFirstDrop(plan, listedFirst, {
      activeKey: "R3",
      target: { section: "active", activeOrder: ["R3", "U1", "U2", "R1", "R2"] },
      activeOrder: current,
    });
    expect(planned.kind === "move-active" && planned.order).toEqual(["U1", "U2", "R3", "R1", "R2"]);
  });

  it("does nothing when an unread thread is dropped among the read rows", () => {
    const planned = fwaiPlanUnreadFirstDrop(plan, listedFirst, {
      activeKey: "U2",
      target: { section: "active", activeOrder: ["U1", "R1", "U2", "R2", "R3"] },
      activeOrder: current,
    });
    expect(planned.kind).toBe("none");
  });

  it("leaves a drop with group bounds to the planner, which writes no key across the boundary", () => {
    const input = {
      activeKey: "R3",
      target: {
        section: "active",
        activeOrder: ["U1", "U2", "R3", "R1", "R2"],
        bounds: { before: "U2", after: "R1" },
      },
      activeOrder: current,
    };
    const seen: unknown[] = [];
    fwaiPlanUnreadFirstDrop(
      (received: typeof input) => {
        seen.push(received);
        return { kind: "none" as const };
      },
      listedFirst,
      input,
    );
    expect(seen).toEqual([input]);
  });

  it("passes the drop through unchanged when no row is listed first", () => {
    const input = {
      activeKey: "R3",
      target: { section: "active", activeOrder: ["R3", "R1", "R2"] },
      activeOrder: ["R1", "R2", "R3"],
    };
    expect(fwaiPlanUnreadFirstDrop(plan, () => false, input)).toEqual(plan(input));
  });
});
