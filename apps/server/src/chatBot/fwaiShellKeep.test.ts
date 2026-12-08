import { assert, describe, it } from "@effect/vitest";
import {
  type ChatBot,
  type OrchestrationV2ThreadShell,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import type { ActiveShellIndexEntry } from "../orchestration-v2/ProjectionStore.ts";
import {
  loadSubscriberShellSnapshot,
  omitOlderSettledShells,
} from "../orchestration-v2/ShellStream.ts";
import * as ChatBotStore from "./ChatBotStore.ts";
import { liveBotThreadIds } from "./fwaiShellKeep.ts";

// A live group AI's thread stays in a snapshot that omits older settled threads, as a pinned one
// does, so the client's "Group bot" folder never loses it to the Settled pages.

const DAY = 24 * 60 * 60 * 1000;
const now = DateTime.makeUnsafe(100 * DAY);
const projectId = ProjectId.make("project-a");

const row = (id: string, settledDaysAgo: number): OrchestrationV2ThreadShell =>
  ({
    id: ThreadId.make(id),
    archivedAt: null,
    projectId,
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: ThreadId.make(id) },
    status: "completed",
    activityRunStatus: null,
    pendingRuntimeRequest: null,
    pendingBackgroundTasks: [],
    pinnedAt: null,
    snoozedUntil: null,
    settledOverride: "settled",
    settledAt: DateTime.makeUnsafe(100 * DAY - settledDaysAgo * DAY),
  }) as unknown as OrchestrationV2ThreadShell;

const newest = Array.from({ length: 25 }, (_, index) => row(`new-${index}`, index / 10));
const threads = [...newest, row("bot", 30), row("old", 40)];
const kept = new Set(["bot"]);

const bot = (threadId: string, status: ChatBot["status"]): ChatBot => ({
  id: `bot-${threadId}`,
  conversationId: "group-1",
  name: threadId,
  ownerUserId: "owner",
  ownerUsername: "owner",
  environmentId: "environment-1" as ChatBot["environmentId"],
  threadId: ThreadId.make(threadId),
  status,
  pausedReason: null,
  policy: {
    mentionPolicy: "all_members",
    selectedUserIds: [],
    runtimeModeCeiling: null,
    allowSchedules: true,
  },
  createdSeq: 1,
  lastReplySeq: null,
  createdAt: "2026-12-01T00:00:00.000Z",
});

describe("older settled omission and group AIs", () => {
  it("keeps a live group AI's older settled thread and still counts it", () => {
    const result = omitOlderSettledShells({
      threads,
      snapshotSequence: 1,
      now,
      fwaiKeptThreadIds: kept,
    });
    const ids = result.threads.map((thread) => String(thread.id));
    assert.include(ids, "bot");
    assert.notInclude(ids, "old");
    // Counted like a kept pinned row: the client subtracts the rows it holds from the count.
    assert.deepStrictEqual(result.olderSettled.counts, [{ projectId, count: 2 }]);
    assert.notInclude(
      omitOlderSettledShells({ threads, snapshotSequence: 1, now }).threads.map((t) =>
        String(t.id),
      ),
      "bot",
    );
  });

  it.effect("reads the kept thread's shell in a subscriber snapshot", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const index: ReadonlyArray<ActiveShellIndexEntry> = threads.map((thread) => ({
        id: thread.id,
        projectId: thread.projectId,
        lineage: thread.lineage,
        settledOverride: thread.settledOverride,
        settledAt: thread.settledAt,
        pinnedAt: null,
        pinOrderKey: null,
        snoozedUntil: null,
        mayBeLive: false,
        hasRemoteTasks: false,
      }));
      let asked: ReadonlyArray<string> | undefined;
      const { snapshot } = yield* loadSubscriberShellSnapshot({
        sql,
        listShellIndex: Effect.succeed(index),
        readThreads: (threadIds) => {
          asked = threadIds;
          return Effect.succeed(
            Effect.succeed({
              schemaVersion: 1,
              threads: threads.filter((thread) => threadIds?.includes(thread.id) ?? true),
            } as never),
          );
        },
        listProjects: Effect.succeed([]),
        latestSequence: Effect.succeed(1),
        options: { omitIdleSubagents: false, omitOlderSettled: true, fwaiKeptThreadIds: kept },
      });
      assert.include(asked ?? [], "bot");
      assert.notInclude(asked ?? [], "old");
      assert.include(
        snapshot.threads.map((thread) => String(thread.id)),
        "bot",
      );
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );

  it.effect("lists only live bots' threads, and none without group chat", () =>
    Effect.gen(function* () {
      assert.strictEqual((yield* liveBotThreadIds).size, 0);
      const ids = yield* Effect.gen(function* () {
        const store = yield* ChatBotStore.ChatBotStore;
        yield* store.replaceBots([
          bot("live", "active"),
          bot("paused", "paused"),
          bot("gone", "removed"),
          bot("broken", "invalid"),
        ]);
        return yield* liveBotThreadIds;
      }).pipe(Effect.provide(ChatBotStore.layerMemory));
      assert.deepStrictEqual([...ids].toSorted(), ["live", "paused"]);
    }),
  );
});
