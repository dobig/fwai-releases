import { assert, describe, it } from "@effect/vitest";
import {
  AUTOMATION_SETTLED_KEPT,
  type OrchestrationV2ThreadShell,
  ProjectId,
  ScheduledTaskId,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

import type { ActiveShellIndexEntry } from "../ProjectionStore.ts";
import { omitOlderSettledShells } from "../ShellStream.ts";
import { automationLaneEntries, olderSettledAutomations } from "./automationThreads.ts";

// fwai: the Automations lane in snapshots that omit older settled threads. It keeps the newest
// settled automation threads and pages the rest, apart from Settled's window, counts and pages.

const DAY = 24 * 60 * 60 * 1000;
const now = DateTime.makeUnsafe(1000 * DAY);
const projectId = ProjectId.make("project-a");
const task = ScheduledTaskId.make("task:nightly");
const lineage = (id: string) => ({
  parentThreadId: null,
  relationshipToParent: null,
  rootThreadId: ThreadId.make(id),
});

const entry = (
  id: string,
  settledDaysAgo: number | null,
  extra: Partial<ActiveShellIndexEntry> = {},
): ActiveShellIndexEntry => ({
  id: ThreadId.make(id),
  projectId,
  lineage: lineage(id),
  settledOverride: settledDaysAgo === null ? null : "settled",
  settledAt:
    settledDaysAgo === null ? null : DateTime.makeUnsafe(1000 * DAY - settledDaysAgo * DAY),
  pinnedAt: null,
  pinOrderKey: null,
  snoozedUntil: null,
  mayBeLive: false,
  hasRemoteTasks: false,
  ...extra,
});

const ids = (rows: ReadonlyArray<{ readonly id: string }>) => rows.map((row) => String(row.id));

describe("automationLaneEntries", () => {
  const automations = Array.from({ length: AUTOMATION_SETTLED_KEPT + 3 }, (_, index) =>
    entry(`auto-${index}`, index + 1),
  );
  const pinnedOld = entry("auto-pinned", 500, { pinnedAt: now });
  const runningOld = entry("auto-live", 501, { mayBeLive: true });
  const unsettled = entry("auto-active", null);
  const user = entry("user-old", 900);
  const index = [...automations, pinnedOld, runningOld, unsettled, user];
  const taskIds = new Map(
    [...automations, pinnedOld, runningOld, unsettled].map((row) => [String(row.id), task]),
  );
  const omit = { omitOlderSettled: true, omitIdleSubagents: true };

  it("keeps the newest settled automation threads and those pinned, live or unsettled", () => {
    const { entries } = automationLaneEntries(index, taskIds, omit);
    assert.deepEqual(
      ids(entries),
      ids([
        ...automations.slice(0, AUTOMATION_SETTLED_KEPT),
        pinnedOld,
        runningOld,
        unsettled,
        user,
      ]),
    );
    assert.isTrue(
      entries.every(
        (row) =>
          (row as { fwaiScheduledTaskId?: string }).fwaiScheduledTaskId ===
          (String(row.id) === "user-old" ? undefined : task),
      ),
    );
  });

  it("names the cut and counts every older automation thread per project, kept or not", () => {
    const otherProject = ProjectId.make("project-b");
    const elsewhere = entry("auto-b", 700, { projectId: otherProject });
    const { cut } = automationLaneEntries(
      [...index, elsewhere],
      new Map([...taskIds, ["auto-b", task]]),
      omit,
    );
    assert.strictEqual(
      cut?.beforeMs,
      DateTime.toEpochMillis(automations[AUTOMATION_SETTLED_KEPT - 1]!.settledAt!),
    );
    // Three past the 25th, plus the pinned and live ones the snapshot keeps; the user's are not.
    assert.sameDeepMembers(
      [...(cut?.counts ?? [])],
      [
        { projectId, count: 5 },
        { projectId: otherProject, count: 1 },
      ],
    );
    const field = olderSettledAutomations(cut!, 7);
    assert.strictEqual(field.asOfSequence, 7);
    assert.strictEqual(
      field.before,
      DateTime.formatIso(automations[AUTOMATION_SETTLED_KEPT - 1]!.settledAt!),
    );
  });

  it("names no cut for a lane with no settled thread, nor without the opt-in", () => {
    assert.isUndefined(automationLaneEntries([unsettled], taskIds, omit).cut);
    const all = automationLaneEntries(index, taskIds, { omitOlderSettled: false });
    assert.deepEqual(ids(all.entries), ids(index));
    assert.isUndefined(all.cut);
  });

  it("keeps an older automation thread above a side chat or a live subagent", () => {
    const sideChatRoot = entry("auto-side-root", 600);
    const sideChat = entry("side-chat", null, {
      lineage: {
        parentThreadId: ThreadId.make("auto-side-root"),
        relationshipToParent: "fork",
        rootThreadId: ThreadId.make("auto-side-root"),
        sideChat: true,
      },
    });
    const subagentRoot = entry("auto-sub-root", 601);
    const liveSubagent = entry("live-subagent", null, {
      mayBeLive: true,
      lineage: {
        parentThreadId: ThreadId.make("auto-sub-root"),
        relationshipToParent: "subagent",
        rootThreadId: ThreadId.make("auto-sub-root"),
      },
    });
    const idleRoot = entry("auto-idle-root", 602);
    const idleSubagent = entry("idle-subagent", null, {
      lineage: {
        parentThreadId: ThreadId.make("auto-idle-root"),
        relationshipToParent: "subagent",
        rootThreadId: ThreadId.make("auto-idle-root"),
      },
    });
    const roots = [sideChatRoot, subagentRoot, idleRoot];
    const { entries } = automationLaneEntries(
      [...automations, ...roots, sideChat, liveSubagent, idleSubagent],
      new Map([...taskIds, ...roots.map((row) => [String(row.id), task] as const)]),
      omit,
    );
    const kept = ids(entries);
    assert.includeMembers(kept, ["auto-side-root", "auto-sub-root"]);
    assert.notInclude(kept, "auto-idle-root");
    // A snapshot that keeps idle subagents keeps the thread above them too.
    const withIdle = automationLaneEntries(
      [...automations, idleRoot, idleSubagent],
      new Map([...taskIds, ["auto-idle-root", task]]),
      { omitOlderSettled: true, omitIdleSubagents: false },
    );
    assert.include(ids(withIdle.entries), "auto-idle-root");
  });
});

describe("Settled's window and counts", () => {
  const shell = (id: string, settledDaysAgo: number, automation: boolean) =>
    ({
      id: ThreadId.make(id),
      archivedAt: null,
      projectId,
      lineage: lineage(id),
      status: "completed",
      activityRunStatus: null,
      pendingRuntimeRequest: null,
      pendingBackgroundTasks: [],
      pinnedAt: null,
      snoozedUntil: null,
      settledOverride: "settled",
      settledAt: DateTime.makeUnsafe(1000 * DAY - settledDaysAgo * DAY),
      ...(automation ? { fwaiScheduledTaskId: task } : {}),
    }) as unknown as OrchestrationV2ThreadShell;

  it("leave automation threads out: newer ones neither push user threads out nor count", () => {
    const users = Array.from({ length: 26 }, (_, index) =>
      shell(`user-${index}`, 10 + index, false),
    );
    const automations = Array.from({ length: 40 }, (_, index) =>
      shell(`auto-${index}`, index, true),
    );
    const result = omitOlderSettledShells({
      threads: [...automations, ...users],
      snapshotSequence: 1,
      now,
    });
    const kept = ids(result.threads);
    // The 25 newest user threads stay and only the 26th is older; no automation thread is.
    assert.includeMembers(kept, ids(users.slice(0, 25)));
    assert.notInclude(kept, "user-25");
    assert.includeMembers(kept, ids(automations));
    assert.deepEqual(result.olderSettled.counts, [{ projectId, count: 1 }]);
  });
});
