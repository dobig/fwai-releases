import { assert, it } from "@effect/vitest";
import {
  type OrchestrationV2Run,
  type OrchestrationV2Subagent,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import {
  cameOfDelivery,
  type DeliveryThreadRecords,
  deliverySubtree,
  isOwnDelegatedTask,
} from "./chatBotDeliveryThreads.ts";

// A group chat request's work is one subtree, however deep and wherever it went: stopping and
// cleaning up the request reaches all of it, and only it.

const deliveryId = "d1";
const sideChat = ThreadId.make("side-chat");
const child = ThreadId.make("child");
const grandchild = ThreadId.make("grandchild");
const ownersChild = ThreadId.make("owners-child");
const sentTo = ThreadId.make("sent-to");

const carrying = (ordinal = 1) =>
  ({ id: `run-${ordinal}`, ordinal, originBotDeliveryId: deliveryId }) as OrchestrationV2Run;
const owners = (ordinal = 1) => ({ id: `owner-${ordinal}`, ordinal }) as OrchestrationV2Run;
const task = (childThreadId: ThreadId, extra: Partial<OrchestrationV2Subagent> = {}) =>
  ({
    id: `task-${childThreadId}`,
    runId: "run-1",
    childThreadId,
    ...extra,
  }) as OrchestrationV2Subagent;

const ours = { originBotDeliveryId: deliveryId };
const records: ReadonlyMap<ThreadId, DeliveryThreadRecords> = new Map([
  [sideChat, { thread: {}, runs: [carrying()], subagents: [task(child), task(ownersChild)] }],
  [child, { thread: ours, runs: [carrying()], subagents: [task(grandchild)] }],
  [grandchild, { thread: ours, runs: [carrying()], subagents: [] }],
  [ownersChild, { thread: {}, runs: [owners()], subagents: [] }],
  [sentTo, { thread: {}, runs: [owners(1), carrying(2)], subagents: [] }],
]);
const read = (threadId: ThreadId) =>
  Effect.succeed(records.get(threadId) ?? { thread: undefined, runs: [], subagents: [] });

it.effect("walks its delegated tasks at any depth, never the owner's", () =>
  Effect.gen(function* () {
    const tree = yield* deliverySubtree([sideChat], deliveryId, read, Option.none());
    assert.deepStrictEqual([...tree.keys()], [sideChat, child, grandchild]);
  }),
);

it.effect("finds the threads it sent to or launched by the runs that carry it", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const insert = (threadId: string, ordinal: number, origin: string | null) =>
      sql`
        INSERT INTO orchestration_v2_projection_runs
          (run_id, thread_id, ordinal, provider, status, requested_at, payload_json)
        VALUES (${`${threadId}:${ordinal}`}, ${threadId}, ${ordinal}, 'codex', 'running',
          '2026-12-23T00:00:00.000Z',
          ${JSON.stringify(origin === null ? {} : { originBotDeliveryId: origin })})
      `;
    yield* insert(sentTo, 1, null);
    yield* insert(sentTo, 2, deliveryId);
    yield* insert("another-request", 1, "d2");
    const tree = yield* deliverySubtree([sideChat], deliveryId, read, Option.some(sql));
    assert.deepStrictEqual([...tree.keys()], [sideChat, sentTo, child, grandchild]);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it("a thread is the request's when its work created it or it is its side chat, not by its runs", () => {
  assert.isTrue(cameOfDelivery(records.get(child)!, deliveryId));
  assert.isFalse(cameOfDelivery(records.get(sentTo)!, deliveryId));
  assert.isFalse(cameOfDelivery(records.get(ownersChild)!, deliveryId));
  // An owner thread with no run of its own, whose first run is the request's: still the owner's.
  assert.isFalse(cameOfDelivery({ thread: {}, runs: [carrying(1)] }, deliveryId));
  // The delivery's own run marks its side chat, whatever the thread started from.
  assert.isTrue(
    cameOfDelivery(
      {
        thread: {},
        runs: [owners(1), { ...carrying(2), botDeliveryId: deliveryId } as OrchestrationV2Run],
      },
      deliveryId,
    ),
  );
});

it("only a task its own run delegated into a thread its work created is its own to stop", () => {
  const parent = records.get(sideChat)!;
  const childRecords = records.get(child)!;
  assert.isTrue(isOwnDelegatedTask(task(child), parent, childRecords, deliveryId));
  // A linked or assigned thread is someone's: only the request's runs there stop.
  assert.isFalse(
    isOwnDelegatedTask(task(child, { assignee: {} as never }), parent, childRecords, deliveryId),
  );
  assert.isFalse(
    isOwnDelegatedTask(task(child, { link: {} as never }), parent, childRecords, deliveryId),
  );
  // An owner's run delegated it, or the child thread is not the request's.
  assert.isFalse(
    isOwnDelegatedTask(
      task(child, { runId: "owner-1" as never }),
      parent,
      childRecords,
      deliveryId,
    ),
  );
  assert.isFalse(isOwnDelegatedTask(task(child), parent, { thread: {} }, deliveryId));
});
