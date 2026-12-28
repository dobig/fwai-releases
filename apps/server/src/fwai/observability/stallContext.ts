import * as NodeOS from "node:os";
import * as NodePerfHooks from "node:perf_hooks";

import * as DateTime from "effect/DateTime";
import * as Tracer from "effect/Tracer";

import type { EventLoopReadings } from "../../observability/EventLoopMonitor.ts";

const MB = 1024 * 1024;
const MAX_OPEN_SPANS = 1024;
const MAX_ENDED_SPANS = 256;
// A shorter span cannot explain a multi-second stall; skipping them keeps the ring covering more time.
const MIN_ENDED_SPAN_MS = 50;
// Gaps near the 1 s timer are normal ticks and get no snapshot; stalls start at 3 s gaps.
const MIN_SNAPSHOT_GAP_MS = 2000;
const REPORTED_SPANS = 10;
// Spans open this long before a stall are subscriptions or sessions, so they go last.
const LONG_LIVED_MS = 60_000;
const MAX_NAME_LENGTH = 200;

interface TrackedSpan {
  readonly name: string;
  readonly startMs: number;
}

interface EndedSpan extends TrackedSpan {
  readonly endMs: number;
}

interface StallSpan {
  readonly name: string;
  readonly startedAt: string;
  readonly durationMs: number;
  readonly open?: true;
}

interface StallWindow {
  readonly startMs: number;
  readonly endMs: number;
  readonly mainThreadCpuMs: number | undefined;
  readonly spans: ReadonlyArray<StallSpan>;
}

interface LagTracker {
  readonly tick: (now: number) => void;
  readonly take: (now: number) => number;
}

const now = () => NodePerfHooks.performance.now();

/** Main-thread CPU time in µs, undefined when the runtime cannot tell. */
const threadCpuMicros = () => {
  // Node added it in 23.9 and 22.19; the server still supports older 22.x releases.
  if (typeof process.threadCpuUsage !== "function") return undefined;
  const { user, system } = process.threadCpuUsage();
  return user + system;
};

/**
 * Keeps names and times of in-flight and recently ended spans, never their attributes, so a
 * stall log can say what was running. Both stores are bounded and fed by the existing lag timer.
 */
const make = () => {
  const open = new Map<Tracer.Span, TrackedSpan>();
  const ended: Array<EndedSpan> = [];
  let endedNext = 0;
  let latestWindow: StallWindow | undefined;

  const recordEnded = (span: EndedSpan) => {
    ended[endedNext] = span;
    endedNext = (endedNext + 1) % MAX_ENDED_SPANS;
  };

  const wrapTracer = (tracer: Tracer.Tracer) =>
    Tracer.make({
      ...(tracer.context === undefined ? {} : { context: tracer.context }),
      span(spanOptions) {
        const span = tracer.span(spanOptions);
        const tracked: TrackedSpan = { name: spanOptions.name, startMs: now() };
        if (open.size >= MAX_OPEN_SPANS) {
          // Map order is insertion order, so the oldest, usually a subscription, goes first.
          const oldest = open.keys().next();
          if (!oldest.done) open.delete(oldest.value);
        }
        open.set(span, tracked);
        const end = span.end;
        // Not open.delete's result: a span evicted from the open map still belongs in the ring.
        let recorded = false;
        span.end = (endTime, exit) => {
          open.delete(span);
          const endMs = now();
          if (!recorded && endMs - tracked.startMs >= MIN_ENDED_SPAN_MS) {
            recorded = true;
            recordEnded({ ...tracked, endMs });
          }
          end.call(span, endTime, exit);
        };
        return span;
      },
    });

  const isoAt = (ms: number) =>
    DateTime.formatIso(DateTime.makeUnsafe(NodePerfHooks.performance.timeOrigin + ms));

  const overlapping = (startMs: number, endMs: number): ReadonlyArray<StallSpan> => {
    const candidates: Array<TrackedSpan & { readonly endMs: number | undefined }> = [];
    for (const span of open.values()) {
      if (span.startMs < endMs) candidates.push({ ...span, endMs: undefined });
    }
    for (const span of ended) {
      if (span.endMs > startMs && span.startMs < endMs) candidates.push(span);
    }
    // The interval starts at the last on-time tick, so the culprit starts inside it and overlaps
    // less than in-flight spans that merely cover it; those rank after it.
    const ranked = candidates.map((span) => ({
      span,
      longLived: span.startMs < startMs - LONG_LIVED_MS,
      coversWhole: span.startMs < startMs && (span.endMs ?? endMs) >= endMs,
      overlapMs: Math.min(span.endMs ?? endMs, endMs) - Math.max(span.startMs, startMs),
    }));
    return ranked
      .toSorted(
        (left, right) =>
          Number(left.longLived) - Number(right.longLived) ||
          Number(left.coversWhole) - Number(right.coversWhole) ||
          right.overlapMs - left.overlapMs ||
          right.span.startMs - left.span.startMs,
      )
      .slice(0, REPORTED_SPANS)
      .map(({ span }) => ({
        name: span.name.slice(0, MAX_NAME_LENGTH),
        startedAt: isoAt(span.startMs),
        durationMs: Math.round((span.endMs ?? endMs) - span.startMs),
        ...(span.endMs === undefined ? { open: true as const } : {}),
      }));
  };

  /** Sees every gap the lag tracker sees and snapshots the longest one per sample window. */
  const trackLag = (lag: LagTracker): LagTracker => {
    let previousAt = now();
    let previousCpu = threadCpuMicros();
    let worstGapMs = Number.NEGATIVE_INFINITY;
    let worst: StallWindow | undefined;
    const observe = (at: number) => {
      const cpu = threadCpuMicros();
      const gapMs = at - previousAt;
      if (gapMs > worstGapMs) {
        worstGapMs = gapMs;
        worst =
          gapMs < MIN_SNAPSHOT_GAP_MS
            ? undefined
            : {
                startMs: previousAt,
                endMs: at,
                mainThreadCpuMs:
                  cpu === undefined || previousCpu === undefined
                    ? undefined
                    : Math.round((cpu - previousCpu) / 1000),
                spans: overlapping(previousAt, at),
              };
      }
      previousAt = at;
      previousCpu = cpu;
    };
    return {
      tick: (at) => {
        observe(at);
        lag.tick(at);
      },
      take: (at) => {
        observe(at);
        latestWindow = worst;
        worst = undefined;
        worstGapMs = Number.NEGATIVE_INFINITY;
        return lag.take(at);
      },
    };
  };

  /** Fields appended to a stall record; the interval starts at the last on-time timer tick. */
  const stallAttributes = (readings: EventLoopReadings) => {
    const window = latestWindow;
    return {
      ...(readings.loadAverage === undefined
        ? {}
        : { loadAverage: Math.round(readings.loadAverage * 100) / 100 }),
      cpuCount: readings.cpuCount,
      freeMemoryMb: Math.round(NodeOS.freemem() / MB),
      heapUsedMb: Math.round(readings.heapUsedBytes / MB),
      windowMs: Math.round(readings.elapsedMs),
      activeMs: Math.round(readings.activeMs),
      ...(window === undefined
        ? {}
        : {
            stallStartedAt: isoAt(window.startMs),
            stallEndedAt: isoAt(window.endMs),
            ...(window.mainThreadCpuMs === undefined
              ? {}
              : { mainThreadCpuMs: window.mainThreadCpuMs }),
            spans: window.spans,
          }),
    };
  };

  return {
    wrapTracer,
    trackLag,
    stallAttributes,
    trackedSpanCount: () => open.size + ended.length,
  };
};

const shared = make();

export const wrapTracer = shared.wrapTracer;
export const trackLag = shared.trackLag;
export const stallAttributes = shared.stallAttributes;
export const trackedSpanCount = shared.trackedSpanCount;
