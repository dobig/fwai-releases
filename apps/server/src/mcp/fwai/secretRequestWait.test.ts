import { assert, it } from "@effect/vitest";
import {
  EnvironmentId,
  MessageId,
  NodeId,
  type OrchestrationV2Run,
  type OrchestrationV2ServerCommand,
  type OrchestrationV2TurnItem,
  ProviderInstanceId,
  RunId,
  SECRET_REQUEST_UNSAVED_NOTE,
  type SecretRequestError,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Queue from "effect/Queue";
import * as TestClock from "effect/testing/TestClock";

import * as McpToolkitSupport from "../../../testkit/McpToolkitSupport.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import * as SecretRequests from "../../secrets/SecretRequests.ts";
import type * as McpInvocationContext from "../McpInvocationContext.ts";
import { idleThreadProjection, liveThreadShell } from "../McpToolAccess.testkit.ts";
import * as OrchestratorMcpService from "../OrchestratorMcpService.ts";
import { makeThreadEventLog } from "./threadEventLog.testkit.ts";

const threadId = ThreadId.make("thread-secret-wait");
const instanceId = ProviderInstanceId.make("codex");
const runId = RunId.make("run-secret-wait");
const rootNodeId = NodeId.make("node-secret-wait-root");
const now = DateTime.makeUnsafe("2026-12-27T00:00:00.000Z");
const VALUE = "hunter2-secret-wait-value";
const shell = liveThreadShell(threadId, { activeRunId: runId });

const scope: McpInvocationContext.McpInvocationScope = {
  environmentId: EnvironmentId.make("environment-secret-wait"),
  requestNamespace: "provider-session-secret-wait",
  thread: {
    threadId,
    providerSessionId: "provider-session-secret-wait",
    providerInstanceId: instanceId,
  },
  client: undefined,
  capabilities: new Set(["orchestration"]),
  issuedAt: 1,
};

type SecretItem = Extract<OrchestrationV2TurnItem, { readonly type: "secret_request" }>;
type SecretRecord = Extract<
  OrchestrationV2ServerCommand,
  { readonly type: "secret_request.record" }
>;

const itemOf = (command: SecretRecord): SecretItem => ({
  id: command.turnItemId,
  threadId: command.threadId,
  runId: command.runId,
  nodeId: command.nodeId,
  providerThreadId: null,
  providerTurnId: null,
  nativeItemRef: null,
  parentItemId: null,
  ordinal: 1,
  type: "secret_request",
  status: command.secretStatus === "pending" ? "waiting" : "completed",
  title: command.label,
  label: command.label,
  reason: command.reason,
  secretStatus: command.secretStatus,
  startedAt: now,
  completedAt: command.secretStatus === "pending" ? null : now,
  updatedAt: now,
});

/**
 * The real secret store and refs over the in-memory MCP test environment. The thread is a fake
 * that applies `secret_request.record` as the orchestrator does, emits its events, and counts
 * its reads.
 */
const makeHarness = Effect.fnUntraced(function* () {
  const dispatched: Array<OrchestrationV2ServerCommand> = [];
  const items = new Map<TurnItemId, SecretItem>();
  const logs: Array<string> = [];
  const pendingRecorded = yield* Queue.unbounded<TurnItemId>();
  const events = yield* makeThreadEventLog();
  const reads = { count: 0 };
  // Runs right after the first read once a card opens, so a change lands just past that read.
  const afterNextRead: { effect: Effect.Effect<void> | undefined; armed: boolean } = {
    effect: undefined,
    armed: false,
  };
  let run: OrchestrationV2Run = {
    id: runId,
    threadId,
    ordinal: 1,
    status: "running",
    modelSelection: { instanceId, model: "gpt-5" },
    providerInstanceId: instanceId,
    providerThreadId: null,
    userMessageId: MessageId.make("msg:secret-wait"),
    rootNodeId,
    activeAttemptId: null,
    requestedAt: now,
    startedAt: now,
    completedAt: null,
    checkpointId: null,
    contextHandoffId: null,
  };
  const updateItem = (item: SecretItem) =>
    Effect.suspend(() => {
      items.set(item.id, item);
      return events.turnItemUpdated(item);
    });

  const layerThreads = Layer.effect(
    ThreadManagementService.ThreadManagementService,
    Effect.map(ThreadManagementService.ThreadManagementService, (real) =>
      ThreadManagementService.ThreadManagementService.of({
        ...real,
        ...events.threads,
        getThreadShell: () => Effect.succeed(shell),
        getThreadRecords: () =>
          Effect.gen(function* () {
            reads.count += 1;
            const snapshot = {
              ...idleThreadProjection(shell),
              runs: [run],
              turnItems: Array.from(items.values()),
            };
            const effect = afterNextRead.armed ? afterNextRead.effect : undefined;
            if (effect !== undefined) {
              afterNextRead.effect = undefined;
              yield* effect;
            }
            return snapshot;
          }),
        awaitActiveSteerDelivery: () => Effect.void,
        dispatch: (command) =>
          Effect.gen(function* () {
            dispatched.push(command);
            if (command.type === "secret_request.record") {
              const existing = items.get(command.turnItemId);
              // As the orchestrator: the first status after pending sticks.
              if (
                existing === undefined ||
                (existing.secretStatus === "pending" && command.secretStatus !== "pending")
              ) {
                yield* updateItem(itemOf(command));
              }
              if (command.secretStatus === "pending") {
                afterNextRead.armed = true;
                yield* Queue.offer(pendingRecorded, command.turnItemId);
              }
            }
            return { sequence: events.log.length, storedEvents: [] };
          }),
      }),
    ),
  );
  const layer = OrchestratorMcpService.layer.pipe(
    Layer.provideMerge(Layer.fresh(SecretRequests.layer)),
    Layer.provide(layerThreads),
    Layer.provideMerge(
      Logger.layer([Logger.make(({ message }) => void logs.push(JSON.stringify(message)))], {
        mergeWithExisting: false,
      }),
    ),
  );
  return {
    layer,
    dispatched,
    items,
    logs,
    reads,
    events,
    pendingRecorded,
    run: () => run,
    /** Recorded statuses of the card, in order. */
    recorded: () =>
      dispatched.flatMap((command) =>
        command.type === "secret_request.record"
          ? [command.expired === true ? "expired" : command.secretStatus]
          : [],
      ),
    afterCardOpensRead: (effect: Effect.Effect<void>) => {
      afterNextRead.effect = effect;
    },
    /** The user closes the card, as a steer or Stop does while the run goes on. */
    dismiss: (id: TurnItemId) =>
      updateItem({ ...items.get(id)!, status: "cancelled", secretStatus: "cancelled" }),
    updateRun: (update: Partial<Pick<OrchestrationV2Run, "status" | "rootNodeId">>) =>
      Effect.suspend(() => {
        run = { ...run, ...update };
        return events.runUpdated(run);
      }),
  };
});

type Harness = Effect.Success<ReturnType<typeof makeHarness>>;
type Services = {
  readonly mcp: OrchestratorMcpService.OrchestratorMcpService["Service"];
  readonly secrets: SecretRequests.SecretRequests["Service"];
  readonly harness: Harness;
};

const withHarness = <A, E>(body: (services: Services) => Effect.Effect<A, E>) =>
  Effect.gen(function* () {
    const harness = yield* makeHarness();
    return yield* Effect.gen(function* () {
      const mcp = yield* OrchestratorMcpService.OrchestratorMcpService;
      const secrets = yield* SecretRequests.SecretRequests;
      return yield* body({ mcp, secrets, harness });
    }).pipe(Effect.provide(harness.layer));
  });

/** Opens a card and returns once it is recorded as pending. */
const openCard = ({ mcp, harness }: Services, clientRequestId: string, timeoutMs = 3_600_000) =>
  Effect.gen(function* () {
    const fiber = yield* mcp
      .requestSecret(scope, {
        label: "Router key",
        reason: "Reads the rules.",
        clientRequestId,
        timeoutMs,
      })
      .pipe(Effect.forkChild({ startImmediately: true }));
    const turnItemId = yield* Queue.take(harness.pendingRecorded);
    return { fiber, turnItemId };
  });

type Opened = Effect.Success<ReturnType<typeof openCard>>;

const layerBase = McpToolkitSupport.makeMcpTestBaseLayer({
  prefix: "t3-secret-wait-test-",
  name: "secret-wait-test",
});

it.layer(layerBase)("request_secret waits on events", (it) => {
  it.effect("a waiting card reads the thread only when its card or run changes", () =>
    withHarness((services) =>
      Effect.gen(function* () {
        const { harness, secrets } = services;
        const { fiber, turnItemId } = yield* openCard(services, "no-timer");
        const readsAtOpen = harness.reads.count;
        yield* TestClock.adjust("1 minute");
        const readsWhileWaiting = harness.reads.count;
        assert.isAtMost(readsWhileWaiting - readsAtOpen, 1, "one read as the wait starts");
        yield* TestClock.adjust("1 minute");
        assert.equal(harness.reads.count, readsWhileWaiting, "no reads on a timer");

        // Another item on the thread and another run read nothing.
        yield* harness.events.turnItemUpdated({
          ...harness.items.get(turnItemId)!,
          id: TurnItemId.make("turn-item:other"),
        });
        yield* harness.events.runUpdated({
          ...harness.run(),
          id: RunId.make("run-secret-wait-other"),
        });
        yield* TestClock.adjust("1 minute");
        assert.equal(harness.reads.count, readsWhileWaiting, "unrelated events read nothing");

        yield* secrets.answer({ threadId, turnItemId, answer: { type: "save", secret: VALUE } });
        const result = yield* Fiber.join(fiber);
        assert.equal(result.status, "saved");
        const ref = "secretRef" in result ? result.secretRef : undefined;
        assert.equal(yield* secrets.consume({ ref: ref!, projectId: shell.projectId }), VALUE);
        assert.deepEqual(harness.recorded(), ["pending", "saved"]);
        // Neither the value nor anything derived from it is logged, recorded or returned.
        assert.notInclude(JSON.stringify(harness.dispatched), VALUE);
        assert.notInclude(JSON.stringify(harness.events.log), VALUE);
        assert.notInclude(harness.logs.join("\n"), VALUE);
        assert.notInclude(JSON.stringify(result), VALUE);
      }),
    ),
  );

  it.effect("a secret saved between the cursor and the first read still ends the wait", () =>
    withHarness((services) =>
      Effect.gen(function* () {
        const { harness, secrets } = services;
        harness.afterCardOpensRead(
          Effect.suspend(() => {
            const [card] = harness.items.keys();
            return secrets.answer({
              threadId,
              turnItemId: card!,
              answer: { type: "save", secret: VALUE },
            });
          }).pipe(Effect.orDie),
        );
        const { fiber } = yield* openCard(services, "race");
        const result = yield* Fiber.join(fiber);
        assert.equal(result.status, "saved");
        assert.deepEqual(harness.recorded(), ["pending", "saved"]);
      }),
    ),
  );

  it.effect("each way a card ends returns what it did before", () =>
    Effect.gen(function* () {
      const ends: Record<
        string,
        (input: Services & Opened) => Effect.Effect<unknown, SecretRequestError>
      > = {
        declined: ({ secrets, turnItemId }) =>
          secrets.answer({ threadId, turnItemId, answer: { type: "decline" } }),
        dismissed: ({ harness, turnItemId }) => harness.dismiss(turnItemId),
        timedOut: () => TestClock.adjust("1 second"),
        runEnded: ({ harness }) => harness.updateRun({ status: "completed" }),
        steered: ({ harness }) =>
          harness.updateRun({ rootNodeId: NodeId.make("node-secret-wait-steered") }),
        interrupted: ({ fiber }) => Fiber.interrupt(fiber),
      };
      const results: Record<string, unknown> = {};
      for (const [name, end] of Object.entries(ends)) {
        results[name] = yield* withHarness((services) =>
          Effect.gen(function* () {
            const opened = yield* openCard(services, `end-${name}`, 1_000);
            yield* end({ ...services, ...opened });
            const exit = yield* Fiber.await(opened.fiber);
            return {
              result: exit._tag === "Success" ? exit.value : "interrupted",
              recorded: services.harness.recorded(),
            };
          }),
        );
      }
      assert.deepEqual(results, {
        declined: {
          result: { status: "declined", note: SECRET_REQUEST_UNSAVED_NOTE.declined },
          recorded: ["pending", "declined"],
        },
        dismissed: {
          result: { status: "cancelled", note: SECRET_REQUEST_UNSAVED_NOTE.cancelled },
          recorded: ["pending"],
        },
        timedOut: {
          result: { status: "timed_out", note: SECRET_REQUEST_UNSAVED_NOTE.timed_out },
          recorded: ["pending", "expired"],
        },
        runEnded: {
          result: { status: "cancelled", note: SECRET_REQUEST_UNSAVED_NOTE.cancelled },
          recorded: ["pending", "cancelled"],
        },
        steered: {
          result: { status: "cancelled", note: SECRET_REQUEST_UNSAVED_NOTE.cancelled },
          recorded: ["pending", "cancelled"],
        },
        interrupted: { result: "interrupted", recorded: ["pending", "cancelled"] },
      });
    }),
  );

  it.effect("a failed or finished event stream ends the wait with an orchestration error", () =>
    Effect.gen(function* () {
      for (const live of ["fail", "end"] as const) {
        const failure = yield* withHarness((services) =>
          Effect.gen(function* () {
            services.harness.events.streams.live = live;
            const { fiber } = yield* openCard(services, `stream-${live}`);
            return yield* Fiber.join(fiber).pipe(Effect.flip);
          }),
        );
        assert.equal(failure.code, "orchestration_error");
        assert.include(failure.message, "Unable to read the secret request");
      }
    }),
  );
});
