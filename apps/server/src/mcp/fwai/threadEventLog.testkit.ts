import {
  EventId,
  type OrchestrationV2Run,
  type OrchestrationV2StoredEvent,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as PubSub from "effect/PubSub";
import * as Stream from "effect/Stream";

import { OrchestratorDomainEventStreamError } from "../../orchestration-v2/Orchestrator.ts";
import type * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";

type StreamInput = Parameters<
  ThreadManagementService.ThreadManagementService["Service"]["streamStoredEventsFrom"]
>[0];

const occurredAt = DateTime.makeUnsafe("2026-12-27T00:00:00.000Z");

/**
 * An in-memory event log standing in for the event sink: streams replay what follows their
 * cursor, then follow live appends. Set `streams.live` to make the next streams fail or end
 * after their replay instead.
 */
export const makeThreadEventLog = Effect.fnUntraced(function* () {
  const live = yield* PubSub.unbounded<OrchestrationV2StoredEvent>();
  const log: Array<OrchestrationV2StoredEvent> = [];
  const streams: { live: "follow" | "fail" | "end" } = { live: "follow" };
  const append = (event: OrchestrationV2StoredEvent["event"]) =>
    Effect.suspend(() => {
      const stored = { sequence: log.length + 1, commandId: null, event };
      log.push(stored);
      return PubSub.publish(live, stored);
    });
  const matches = (input: StreamInput) => (stored: OrchestrationV2StoredEvent) =>
    stored.sequence > (input?.afterSequence ?? 0) &&
    (input?.threadId === undefined || stored.event.threadId === input.threadId) &&
    (input?.eventType === undefined || stored.event.type === input.eventType);
  const threads = {
    getThreadEventSequence: () => Effect.sync(() => log.length),
    streamStoredEventsFrom: (input: StreamInput) =>
      Stream.unwrap(
        Effect.gen(function* () {
          const subscription = yield* PubSub.subscribe(live);
          const highWater = log.length;
          const replay = Stream.fromIterable(log.filter(matches(input)));
          if (streams.live === "end") return replay;
          if (streams.live === "fail") {
            return Stream.concat(replay, Stream.fail(new OrchestratorDomainEventStreamError({})));
          }
          return Stream.concat(
            replay,
            Stream.fromSubscription(subscription).pipe(
              Stream.filter((stored) => stored.sequence > highWater && matches(input)(stored)),
            ),
          );
        }),
      ),
  } satisfies Pick<
    ThreadManagementService.ThreadManagementService["Service"],
    "getThreadEventSequence" | "streamStoredEventsFrom"
  >;
  return {
    log,
    streams,
    threads,
    turnItemUpdated: (item: OrchestrationV2TurnItem) =>
      append({
        id: EventId.make(`event:turn-item:${log.length + 1}`),
        type: "turn-item.updated",
        threadId: item.threadId,
        ...(item.runId === null ? {} : { runId: item.runId }),
        occurredAt,
        payload: item,
      }),
    runUpdated: (run: OrchestrationV2Run) =>
      append({
        id: EventId.make(`event:run:${log.length + 1}`),
        type: "run.updated",
        threadId: run.threadId,
        runId: run.id,
        occurredAt,
        payload: run,
      }),
  };
});
