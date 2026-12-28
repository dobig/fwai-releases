import type {
  MessageId,
  OrchestrationV2Command,
  OrchestrationV2DomainEvent,
  OrchestrationV2Run,
  OrchestrationV2RuntimeRequest,
  OrchestrationV2TurnItem,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FiberMap from "effect/FiberMap";
import * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import { isActiveRun } from "../orchestration-v2/CommandPolicy.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import { forkParked } from "../serverActivation.ts";
import {
  AGENT_WINDOW_REMINDER_AFTER,
  type ReminderMessage,
  reminderCommand,
  remindsRun,
} from "./agentWindowReminderCommand.ts";
import { isAgentWindowThreadId } from "./personalAgentPolicy.ts";

/**
 * A request the reply waits on the user for: an approval or question its live turn holds. A
 * client-run tool call or a sign-in refresh is not one, nor a question left for a later message.
 */
const waitsOnUser = (request: OrchestrationV2RuntimeRequest) =>
  request.status === "pending" &&
  request.responseCapability.type === "live" &&
  request.kind !== "dynamic_tool_call" &&
  request.kind !== "auth_refresh";

/** What the reminders read and send, over the orchestrator. */
export interface ReminderDeps {
  readonly events: Stream.Stream<OrchestrationV2DomainEvent, Orchestrator.OrchestratorV2Error>;
  readonly message: (
    threadId: ThreadId,
    messageId: MessageId,
  ) => Effect.Effect<ReminderMessage | undefined, Orchestrator.OrchestratorV2Error>;
  /** Whether the run is still running and not waiting on the user. */
  readonly stillRunning: (
    threadId: ThreadId,
    runId: RunId,
  ) => Effect.Effect<boolean, Orchestrator.OrchestratorV2Error>;
  readonly dispatch: (
    command: OrchestrationV2Command,
  ) => Effect.Effect<unknown, Orchestrator.OrchestratorV2Error>;
}

/** Work a steered message can join: the agent reads it with the result, before it writes on. */
const TOOL_ITEMS: ReadonlySet<OrchestrationV2TurnItem["type"]> = new Set([
  "command_execution",
  "dynamic_tool",
  "file_change",
  "file_search",
  "web_search",
]);
/**
 * How long a tool call must have run to take the reminder. One that is about to end lets it slip
 * into the text that follows, which is often the final answer, and then brings an extra reply.
 */
const TOOL_RUNS_FOR_MS = 1_000;
/** This long after it was due, any tool call takes it: many short ones block the window too. */
const OVERDUE_MS = 60_000;

interface Tracked {
  readonly runId: RunId;
  readonly waiting: Set<string>;
  /** The reply's running tool calls, by when they started. */
  readonly tools: Map<string, number>;
  /** When its 30 seconds were over; from then on it waits for a tool call to join. */
  dueSince: number | null;
  remainingMs: number;
  /** When the clock last started counting, or null while the reply waits on the user. */
  countingSince: number | null;
}

/**
 * One reminder per reply, `AGENT_WINDOW_REMINDER_AFTER` after it started, not counting time it
 * waits on the user's approval or answer, and only while a tool call runs: a message that reaches
 * the agent while it writes its final answer makes it write another. A one-shot timer per reply, started by its run event;
 * replies that started before this server did are not reminded.
 */
export const runReminders = Effect.fn("AgentWindowReminder.run")(function* (deps: ReminderDeps) {
  const startedAt = yield* Clock.currentTimeMillis;
  const scope = yield* Effect.scope;
  const timers = yield* FiberMap.make<ThreadId>();
  const tracked = new Map<ThreadId, Tracked>();
  const seen = new Set<RunId>();

  const remind = Effect.fn("AgentWindowReminder.remind")(
    function* (threadId: ThreadId, entry: Tracked) {
      if (tracked.get(threadId) !== entry) return;
      if (entry.waiting.size > 0 || entry.tools.size === 0) return;
      tracked.delete(threadId);
      if (!(yield* deps.stillRunning(threadId, entry.runId))) return;
      yield* deps.dispatch(reminderCommand(threadId, entry.runId));
    },
    (effect, threadId) =>
      Effect.catchCause(effect, (cause) =>
        Effect.logWarning("agent window reminder failed", { threadId, cause }),
      ),
  );

  // Runs per event, like `startCounting`.
  const joinTool = Effect.fnUntraced(function* (threadId: ThreadId, entry: Tracked) {
    if (entry.dueSince === null) return;
    yield* FiberMap.remove(timers, threadId);
    if (entry.waiting.size > 0 || entry.tools.size === 0) return;
    const now = yield* Clock.currentTimeMillis;
    const ran = now - Math.min(...entry.tools.values());
    const wait = now - entry.dueSince >= OVERDUE_MS ? 0 : Math.max(0, TOOL_RUNS_FOR_MS - ran);
    yield* Effect.sleep(Duration.millis(wait)).pipe(
      Effect.andThen(remind(threadId, entry)),
      FiberMap.run(timers, threadId),
    );
  });

  // Runs per event; `AgentWindowReminder.remind` is the span worth tracing.
  const startCounting = Effect.fnUntraced(function* (threadId: ThreadId, entry: Tracked) {
    entry.countingSince = yield* Clock.currentTimeMillis;
    yield* Effect.sleep(Duration.millis(entry.remainingMs)).pipe(
      Effect.andThen(Clock.currentTimeMillis),
      Effect.flatMap((now) => {
        entry.dueSince = now;
        entry.countingSince = null;
        // From a fiber of its own: this one is the timer `joinTool` replaces.
        return joinTool(threadId, entry).pipe(Effect.forkIn(scope));
      }),
      FiberMap.run(timers, threadId),
    );
  });

  // Runs per event, like `startCounting`.
  const stopCounting = Effect.fnUntraced(function* (threadId: ThreadId, entry: Tracked) {
    if (entry.countingSince === null) return;
    entry.remainingMs -= (yield* Clock.currentTimeMillis) - entry.countingSince;
    entry.countingSince = null;
    yield* FiberMap.remove(timers, threadId);
  });

  // Runs for every run update in every agent window; its caller logs its failures.
  const onRun = Effect.fnUntraced(function* (threadId: ThreadId, run: OrchestrationV2Run) {
    const entry = tracked.get(threadId);
    // The reply ended, or another one became active; a queued follow-up or an earlier run's
    // update leaves it be.
    if (entry !== undefined && (entry.runId === run.id ? !isActiveRun(run) : isActiveRun(run))) {
      tracked.delete(threadId);
      yield* FiberMap.remove(timers, threadId);
    }
    if (!isActiveRun(run)) {
      seen.delete(run.id);
      return;
    }
    if (run.status !== "running" || seen.has(run.id)) return;
    seen.add(run.id);
    if (run.startedAt === null || DateTime.toEpochMillis(run.startedAt) < startedAt) return;
    if (!remindsRun(run, yield* deps.message(threadId, run.userMessageId))) return;
    const next: Tracked = {
      runId: run.id,
      waiting: new Set(),
      tools: new Map(),
      dueSince: null,
      remainingMs: Duration.toMillis(AGENT_WINDOW_REMINDER_AFTER),
      countingSince: null,
    };
    tracked.set(threadId, next);
    yield* startCounting(threadId, next);
  });

  const onEvent = (event: OrchestrationV2DomainEvent): Effect.Effect<void, never, Scope.Scope> => {
    if (!isAgentWindowThreadId(event.threadId)) return Effect.void;
    if (event.type === "run.updated") {
      return onRun(event.threadId, event.payload).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("agent window reminder could not read a run", {
            threadId: event.threadId,
            cause,
          }),
        ),
      );
    }
    const entry = tracked.get(event.threadId);
    if (entry === undefined) return Effect.void;
    if (event.type === "turn-item.updated") {
      const item = event.payload;
      if (item.runId !== entry.runId || !TOOL_ITEMS.has(item.type)) return Effect.void;
      return Effect.flatMap(Clock.currentTimeMillis, (now) => {
        const known = entry.tools.has(item.id);
        if (item.status !== "running") entry.tools.delete(item.id);
        else if (!known) entry.tools.set(item.id, now);
        return known === entry.tools.has(item.id) ? Effect.void : joinTool(event.threadId, entry);
      });
    }
    if (event.type !== "runtime-request.updated") return Effect.void;
    const request = event.payload;
    if (event.runId === entry.runId && waitsOnUser(request)) {
      entry.waiting.add(request.id);
      return stopCounting(event.threadId, entry);
    }
    // Settling events may not name the run; only requests this reply waits on are in the set.
    if (!entry.waiting.delete(request.id)) return Effect.void;
    if (entry.dueSince !== null) return joinTool(event.threadId, entry);
    return entry.waiting.size === 0 && entry.countingSince === null
      ? startCounting(event.threadId, entry)
      : Effect.void;
  };

  yield* Stream.runForEach(deps.events, onEvent);
});

export const orchestratorDeps = (
  orchestrator: Orchestrator.OrchestratorV2["Service"],
): ReminderDeps => ({
  events: orchestrator.streamDomainEvents,
  message: (threadId, messageId) =>
    orchestrator
      .getThreadRecords(threadId, ["messages"], { messageIds: [messageId] })
      .pipe(Effect.map(({ messages }) => messages.find((message) => message.id === messageId))),
  stillRunning: Effect.fn("AgentWindowReminder.stillRunning")(function* (threadId, runId) {
    // `runIds` narrows the runs only; pending requests come back for the whole thread.
    const { runs, runtimeRequests } = yield* orchestrator.getThreadRecords(
      threadId,
      ["runs", "runtimeRequests"],
      { runIds: [runId], runtimeRequestStatuses: ["pending"] },
    );
    if (runs.find((run) => run.id === runId)?.status !== "running") return false;
    const pending = runtimeRequests.filter(waitsOnUser);
    if (pending.length === 0) return true;
    const { nodes } = yield* orchestrator.getThreadRecords(threadId, ["nodes"], {
      nodeIds: pending.map((request) => request.nodeId),
    });
    return !nodes.some((node) => node.runId === runId);
  }),
  dispatch: orchestrator.dispatch,
});

/** Watches the agent's window and reminds a long reply to hand its work to a task. */
export const layerWatcher = Layer.effectDiscard(
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    yield* forkParked(
      runReminders(orchestratorDeps(orchestrator)).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("agent window reminder event stream failed", { cause }),
        ),
      ),
    );
  }),
);
