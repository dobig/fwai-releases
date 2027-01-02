import * as NodeSqlite from "node:sqlite";
import { assert, it, vi } from "@effect/vitest";
import { EventId, ThreadId, TurnItemId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as Layer from "effect/Layer";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

const layerDatabase = Layer.mergeAll(
  SqlitePersistence.layerMemory,
  ProjectionStore.layer.pipe(
    Layer.provide(NodeCrypto.layerDigest),
    Layer.provide(SqlitePersistence.layerMemory),
  ),
);

it.effect(
  "finds a thread's attachments without loading every tool output that names a marker",
  () =>
    Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread:marker-text");
      const pageId = "thread-marker-text-0b9f6c1e-3c1d-4f7a-9d2e-5a6b7c8d9e0f";
      const putTool = (ordinal: number, toolName: string, output: unknown) =>
        store.apply({
          id: EventId.make(`marker-text:event:${ordinal}`),
          type: "turn-item.updated",
          threadId,
          occurredAt: now,
          payload: {
            id: TurnItemId.make(`marker-text:${ordinal}`),
            threadId,
            runId: null,
            nodeId: null,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal,
            status: "completed",
            title: null,
            startedAt: now,
            completedAt: now,
            updatedAt: now,
            type: "dynamic_tool",
            toolName,
            input: {},
            output,
          },
        });
      // Source code an agent read, which names the marker but renders nothing.
      const content = `const htmlRender = 1;${"x".repeat(120_000)}`;
      yield* Effect.forEach(
        Array.from({ length: 200 }, (_, index) => index + 1),
        (ordinal) => putTool(ordinal, "Read", { type: "text", file: { content } }),
        { discard: true },
      );
      yield* putTool(201, "mcp__t3-code__html_render", {
        htmlRender: { attachmentId: pageId, title: "Page", height: 400 },
      });

      const all = NodeSqlite.StatementSync.prototype.all;
      let largestRead = 0;
      const spy = vi.spyOn(NodeSqlite.StatementSync.prototype, "all").mockImplementation(function (
        this: NodeSqlite.StatementSync,
        ...params
      ) {
        const rows = Reflect.apply(all, this, params);
        largestRead = Math.max(largestRead, JSON.stringify(rows).length);
        return rows;
      });
      const attachmentIds = yield* store
        .getThreadAttachmentIds(threadId)
        .pipe(Effect.ensuring(Effect.sync(() => spy.mockRestore())));

      assert.deepEqual(attachmentIds, [pageId]);
      // The outputs total 24 MB. A page of them may be in memory, never all of them.
      assert.isBelow(largestRead, 10_000_000);
      assert.isAbove(largestRead, 1_000_000);
    }).pipe(Effect.provide(layerDatabase)),
);
