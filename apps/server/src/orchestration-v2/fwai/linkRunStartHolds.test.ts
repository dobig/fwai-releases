import { assert, it } from "@effect/vitest";
import { RunId, ThreadId } from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";

import { makeLinkRunStartHolds, type QueueStartOptions } from "./linkRunStartHolds.ts";

const threadId = ThreadId.make("thread:assignee");
const runId = RunId.make("run:link");

/** Holds, with the queue starts its end makes recorded. */
const holding = () => {
  const starts: Array<QueueStartOptions> = [];
  const holds = makeLinkRunStartHolds();
  const hold = holds.hold({ withLock: (_threadId, effect) => effect }, (_threadId, options) =>
    Effect.sync(() => starts.push(options)),
  );
  return { holds, hold, starts };
};

it.effect(
  "a start the queue skipped while held happens at the end, told of the run that ended",
  () =>
    Effect.gen(function* () {
      const { holds, hold, starts } = holding();
      const release = yield* Deferred.make<void>();
      const held = yield* hold(threadId, runId, Deferred.await(release)).pipe(
        Effect.forkChild({ startImmediately: true }),
      );
      const failed = RunId.make("run:failed");
      assert.isTrue(holds.holds(runId, { endedRunId: failed, failedRunId: failed }));
      // A later check told nothing of it, such as a mode change's, keeps the failure for the end.
      assert.isTrue(holds.holds(runId, undefined));
      assert.isTrue(holds.holds(runId, {}));
      // A person's own start never waits.
      assert.isFalse(holds.holds(runId, { userStarted: true }));
      assert.isFalse(holds.holds(RunId.make("run:other"), undefined));
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(held);
      assert.deepEqual(starts, [{ endedRunId: failed, failedRunId: failed }]);
      assert.isFalse(holds.holds(runId, undefined));
    }),
);

it.effect("a hold nothing tried to pass, or one a shutdown ends, starts nothing", () =>
  Effect.gen(function* () {
    const { holds, hold, starts } = holding();
    yield* hold(threadId, runId, Effect.void);
    const shutdown = yield* hold(threadId, runId, Effect.never).pipe(
      Effect.forkChild({ startImmediately: true }),
    );
    assert.isTrue(holds.holds(runId, { latestRunEnded: true }));
    yield* Fiber.interrupt(shutdown);
    assert.deepEqual(starts, []);
    assert.isFalse(holds.holds(runId, undefined));
  }),
);
