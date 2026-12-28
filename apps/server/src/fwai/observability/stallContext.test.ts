import * as NodePerfHooks from "node:perf_hooks";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it, vi } from "@effect/vitest";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../../config.ts";
import * as EventLoopMonitor from "../../observability/EventLoopMonitor.ts";
import * as FwaiStall from "./stallContext.ts";

const STALL_LOG_MAX_BYTES = 256 * 1024;

interface StallRecord {
  readonly delayMaxMs: number;
  readonly stallStartedAt: string;
  readonly stallEndedAt: string;
  readonly spans: ReadonlyArray<Record<string, unknown>>;
  readonly [field: string]: unknown;
}

const monitorLayer = EventLoopMonitor.layer.pipe(
  Layer.provideMerge(
    ServerConfig.layerTest(process.cwd(), { prefix: "fwai-stall-context-" }).pipe(Layer.orDie),
  ),
  Layer.provideMerge(NodeServices.layer),
);

// The monitor reads the lag clock and loop activity from perf_hooks; the test owns both.
const fakeLoopClock = (startMs: number) => {
  const clock = { ms: startMs };
  const now = vi.spyOn(NodePerfHooks.performance, "now").mockImplementation(() => clock.ms);
  const utilization = vi
    .spyOn(NodePerfHooks.performance, "eventLoopUtilization")
    .mockReturnValue({ idle: 0, active: 60_000, utilization: 1 });
  return {
    clock,
    [Symbol.dispose]: () => {
      now.mockRestore();
      utilization.mockRestore();
    },
  };
};

const readStallLog = Effect.fn(function* (suffix = "") {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { serverTracePath } = yield* ServerConfig.ServerConfig;
  const filePath = path.join(path.dirname(serverTracePath), `event-loop-stalls.ndjson${suffix}`);
  const text = yield* fs.readFileString(filePath);
  return {
    sizeBytes: Buffer.byteLength(text),
    records: text
      .split("\n")
      .filter((line) => line.length > 0)
      .map((line) => JSON.parse(line) as StallRecord),
  };
});

describe("stall context", () => {
  it.effect("logs the span a stall happened in by name and timing only", () =>
    Effect.gen(function* () {
      using loop = fakeLoopClock(0);
      yield* Effect.gen(function* () {
        const tracer = FwaiStall.wrapTracer(yield* Effect.tracer);
        const subscribed = yield* Deferred.make<void>();
        yield* Deferred.succeed(subscribed, undefined).pipe(
          Effect.andThen(Effect.never),
          Effect.withSpan("fwai.test.subscription"),
          Effect.withTracer(tracer),
          Effect.forkChild,
        );
        yield* Deferred.await(subscribed);
        loop.clock.ms = 120_000;
        // The warm-up sample takes the first window, including the jump above.
        yield* TestClock.adjust("30 seconds");

        // Work on the loop starts a little after the last on-time tick, as it does for real.
        loop.clock.ms += 250;
        yield* Effect.sync(() => {
          loop.clock.ms += 4_000;
        }).pipe(
          Effect.withSpan("fwai.test.blocking", {
            attributes: { path: "/Users/someone/private-repo", token: "sk-do-not-log" },
          }),
          Effect.withTracer(tracer),
        );
        yield* TestClock.adjust("30 seconds");

        const { records } = yield* readStallLog();
        assert.strictEqual(records.length, 1);
        const record = records[0]!;
        assert.strictEqual(record.delayMaxMs, 3_250);
        assert.strictEqual(
          Date.parse(record.stallEndedAt) - Date.parse(record.stallStartedAt),
          4_250,
        );
        for (const field of ["cpuCount", "freeMemoryMb", "heapUsedMb", "windowMs", "activeMs"]) {
          assert.isNumber(record[field], field);
        }
        assert.deepStrictEqual(record.spans, [
          {
            name: "fwai.test.blocking",
            startedAt: DateTime.formatIso(
              DateTime.makeUnsafe(Date.parse(record.stallStartedAt) + 250),
            ),
            durationMs: 4_000,
          },
          {
            name: "fwai.test.subscription",
            startedAt: DateTime.formatIso(
              DateTime.makeUnsafe(NodePerfHooks.performance.timeOrigin),
            ),
            durationMs: 124_250,
            open: true,
          },
        ]);
        assert.notInclude(JSON.stringify(record), "private-repo");
        assert.notInclude(JSON.stringify(record), "sk-do-not-log");
      }).pipe(Effect.provide(monitorLayer));
    }),
  );

  it.effect("ranks a span that started during the stall above younger spans it overlaps", () =>
    Effect.gen(function* () {
      // Far from the other tests' clocks, so spans left in the shared registry cannot overlap.
      using loop = fakeLoopClock(20_000_000);
      yield* Effect.gen(function* () {
        const tracer = FwaiStall.wrapTracer(yield* Effect.tracer);
        const inFlight = Array.from({ length: 12 }, (_, index) =>
          tracer.span({
            name: `fwai.test.in-flight.${index}`,
            parent: Option.none(),
            annotations: Context.empty(),
            links: [],
            startTime: 0n,
            kind: "internal",
            root: true,
            sampled: true,
          }),
        );
        loop.clock.ms += 10_000;
        // The warm-up sample takes the first window, including the jump above.
        yield* TestClock.adjust("30 seconds");

        loop.clock.ms += 250;
        yield* Effect.sync(() => {
          loop.clock.ms += 4_000;
        }).pipe(Effect.withSpan("fwai.test.culprit"), Effect.withTracer(tracer));
        yield* TestClock.adjust("30 seconds");
        for (const span of inFlight) span.end(0n, Exit.void);

        const { records } = yield* readStallLog();
        assert.strictEqual(records.length, 1);
        const spans = records[0]!.spans;
        assert.strictEqual(spans.length, 10);
        assert.strictEqual(spans[0]?.name, "fwai.test.culprit");
        assert.strictEqual(spans[1]?.open, true);
      }).pipe(Effect.provide(monitorLayer));
    }),
  );

  it.effect("stays bounded under many concurrent spans and keeps the log rotating", () =>
    Effect.gen(function* () {
      // Far from the other test's clock, so spans left in the shared registry cannot overlap.
      using loop = fakeLoopClock(10_000_000);
      yield* Effect.gen(function* () {
        const tracer = FwaiStall.wrapTracer(yield* Effect.tracer);
        const spans = Array.from({ length: 5_000 }, (_, index) =>
          tracer.span({
            name: `fwai.test.concurrent.${index}.${"x".repeat(300)}`,
            parent: Option.none(),
            annotations: Context.empty(),
            links: [],
            startTime: 0n,
            kind: "internal",
            root: true,
            sampled: true,
          }),
        );
        assert.isAtMost(FwaiStall.trackedSpanCount(), 1024 + 256);
        yield* TestClock.adjust("30 seconds");
        for (let stall = 0; stall < 120; stall++) {
          loop.clock.ms += 4_000;
          yield* TestClock.adjust("30 seconds");
        }
        for (const span of spans) span.end(0n, Exit.void);
        assert.isAtMost(FwaiStall.trackedSpanCount(), 1024 + 256);

        const current = yield* readStallLog();
        const rotated = yield* readStallLog(".1");
        assert.isAtMost(current.sizeBytes, STALL_LOG_MAX_BYTES);
        assert.isAtMost(rotated.sizeBytes, STALL_LOG_MAX_BYTES);
        for (const record of [...rotated.records, ...current.records]) {
          assert.strictEqual(record.spans.length, 10);
          for (const span of record.spans) assert.isAtMost(String(span.name).length, 200);
        }
      }).pipe(Effect.provide(monitorLayer));
    }),
  );
});
