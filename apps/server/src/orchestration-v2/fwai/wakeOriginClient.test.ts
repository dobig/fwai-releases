// fwai: a turn the agent's own background work wakes up keeps the client of the owner turn that
// started that work, so client actions reach it; a scheduled run's wake-up still has none.
import { assert, it } from "@effect/vitest";
import {
  AuthSessionId,
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  RunId,
  ThreadId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as FwaiClientActions from "../../fwai/clientActions/FwaiClientActions.ts";
import { requestOriginClient } from "../../mcp/fwai/currentClient/originClient.ts";
import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as ProviderReplayHarness from "../../../testkit/ProviderReplayHarness.ts";
import { CodexProviderCapabilities } from "../Adapters/CodexAdapter.ts";
import * as EventSink from "../EventSink.ts";
import * as Orchestrator from "../Orchestrator.ts";
import * as ProviderAdapterRegistry from "../ProviderAdapterRegistry.ts";
import * as FwaiFields from "./fwaiFields.ts";
import { withMessageAuthor } from "./MessageAuthor.ts";
import { makeActingAccounts } from "./OrchestratorFwai.ts";

const driver = ProviderDriverKind.make("codex");
const instanceId = ProviderInstanceId.make("codex");
const modelSelection = { instanceId, model: "gpt-5.4" };
const threadId = ThreadId.make("thread:wake-origin");
const providerThreadId = ProviderThreadId.make("provider-thread:wake-origin");
const phone = { sessionId: AuthSessionId.make("session-phone") };

const idleAdapter: ProviderAdapter.ProviderAdapter["Service"] = {
  instanceId,
  driver,
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
  openSession: () => Effect.die("these tests do not run provider sessions"),
};

const harness = (name: string) =>
  Layer.merge(
    ProviderReplayHarness.layerWithRegistry(
      { name },
      ProviderAdapterRegistry.layerSingle(idleAdapter),
      { runEffectWorker: false },
    ),
    FwaiClientActions.layer,
  );

/** Finished turns on the provider thread; the last one left background work running. */
const seedFinishedRuns = (
  runs: ReadonlyArray<Pick<OrchestrationV2Run, "originClientSessionId" | "originBotDeliveryId">>,
) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make(`create:${threadId}`),
      threadId,
      projectId: ProjectId.make("project:wake-origin"),
      title: "wake",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
    const now = yield* DateTime.now;
    yield* (yield* EventSink.EventSinkV2).write({
      events: runs.map((fields, index) => {
        const ordinal = index + 1;
        const runId = RunId.make(`run:wake-origin:${ordinal}`);
        return {
          id: EventId.make(`evt:wake-origin:run:${ordinal}`),
          type: "run.created" as const,
          threadId,
          runId,
          occurredAt: now,
          payload: {
            id: runId,
            threadId,
            ordinal,
            providerInstanceId: instanceId,
            modelSelection,
            providerThreadId,
            userMessageId: MessageId.make(`message:wake-origin:${ordinal}`),
            rootNodeId: NodeId.make(`node:wake-origin:${ordinal}`),
            activeAttemptId: null,
            status: "completed" as const,
            requestedAt: now,
            startedAt: now,
            completedAt: now,
            checkpointId: null,
            contextHandoffId: null,
            ...fields,
          },
        };
      }),
    });
  });

/** The provider's background command finishes and wakes the agent without a message. */
const wake = Effect.gen(function* () {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const created = yield* orchestrator.streamDomainEvents.pipe(
    Stream.filter(
      (event): event is Extract<OrchestrationV2DomainEvent, { type: "run.created" }> =>
        event.type === "run.created" && event.threadId === threadId,
    ),
    Stream.runHead,
    Effect.forkScoped({ startImmediately: true }),
  );
  const requests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
  yield* requests.offer({
    threadId,
    providerThreadId,
    driver,
    detail: "Command 'Wait 25 seconds' finished.",
    delivery: "message_text",
  });
  return Option.getOrThrow(yield* Fiber.join(created)).payload;
});

const statusFromRun = (run: OrchestrationV2Run) =>
  requestOriginClient({ action: "cloud_environment", operation: "status" }).pipe(
    Effect.provideService(McpInvocationContext.McpInvocationContext, {
      environmentId: EnvironmentId.make("environment-wake"),
      requestNamespace: "wake",
      thread: { threadId, providerSessionId: "wake", providerInstanceId: instanceId },
      client: undefined,
      capabilities: new Set<McpInvocationContext.McpCapability>(["orchestration"]),
      issuedAt: 1,
      fwaiRun:
        run.originClientSessionId === undefined
          ? {}
          : { originClientSessionId: run.originClientSessionId },
    }),
  );

/** The phone serving client actions, answering a status read. */
const servePhone = (asked: Array<string>) =>
  Effect.gen(function* () {
    const actions = yield* FwaiClientActions.FwaiClientActions;
    const requests = yield* actions.connect(phone, { surface: "mobile" });
    yield* Stream.runForEach(requests, (request) => {
      asked.push(request.request.action);
      return actions.respond(phone, {
        requestId: request.requestId,
        outcome: {
          type: "ok",
          result: {
            action: "cloud_environment",
            state: {
              phase: "connected",
              desired: true,
              entitled: true,
              environmentId: "environment-cloud",
              displayName: "Cloud",
              stage: null,
              error: null,
            },
            settled: true,
          },
        },
      });
    }).pipe(Effect.forkScoped);
  });

it.effect("a wake-up of the owner's turn keeps its client, and client actions reach it", () => {
  const asked: Array<string> = [];
  return Effect.gen(function* () {
    yield* seedFinishedRuns([{ originClientSessionId: phone.sessionId }]);
    yield* servePhone(asked);
    const woken = yield* wake;
    assert.strictEqual(woken.originClientSessionId, phone.sessionId);
    const status = yield* statusFromRun(woken);
    assert.deepInclude(status, { action: "cloud_environment", settled: true });
    assert.deepStrictEqual(asked, ["cloud_environment"]);
  }).pipe(Effect.provide(harness("wake-origin-owner")), Effect.scoped);
});

it.effect("a wake-up of a scheduled task's run has no client, even after an owner turn", () => {
  const asked: Array<string> = [];
  return Effect.gen(function* () {
    // A scheduled task's run names no client; it ran after the owner's turn on the same session.
    yield* seedFinishedRuns([{ originClientSessionId: phone.sessionId }, {}]);
    yield* servePhone(asked);
    const woken = yield* wake;
    assert.isUndefined(woken.originClientSessionId);
    const refused = yield* statusFromRun(woken).pipe(Effect.flip);
    assert.strictEqual(refused.code, "no_origin_client");
    assert.deepStrictEqual(asked, []);
  }).pipe(Effect.provide(harness("wake-origin-scheduled")), Effect.scoped);
});

it("a group or colleague turn's wake-up lends no client", () => {
  const run = (fields: Partial<OrchestrationV2Run>) =>
    ({ providerThreadId, startedAt: 1, ordinal: 1, ...fields }) as unknown as OrchestrationV2Run;
  const client = { originClientSessionId: phone.sessionId };
  assert.deepStrictEqual(FwaiFields.wakeOriginClientFields([run(client)], providerThreadId), {
    ...client,
    inheritedOriginClient: true,
  });
  for (const other of [{ originBotDeliveryId: "delivery-1" }, { actingAccountId: "bob" }]) {
    assert.deepStrictEqual(
      FwaiFields.wakeOriginClientFields([run({ ...client, ...other })], providerThreadId),
      {},
    );
  }
  // Another provider session's turn, or one that never started, started no background work here.
  assert.deepStrictEqual(
    FwaiFields.wakeOriginClientFields(
      [run({ ...client, providerThreadId: ProviderThreadId.make("other") })],
      providerThreadId,
    ),
    {},
  );
  assert.deepStrictEqual(
    FwaiFields.wakeOriginClientFields([run({ ...client, startedAt: null })], providerThreadId),
    {},
  );
});

it.effect("a completion wake-up borrows its turn's client; the owner's next message does not", () =>
  Effect.gen(function* () {
    const parent = {
      id: RunId.make("run-parent"),
      status: "completed",
      originClientSessionId: "session-phone",
    } as unknown as OrchestrationV2Run;
    const { resolveActingAccountId } = makeActingAccounts({
      getThreadRecords: () => Effect.die("unused"),
    } as never);
    const dispatch = (fields: Record<string, unknown>) =>
      ({
        type: "message.dispatch",
        commandId: CommandId.make(`dispatch-${Object.keys(fields).join("-")}`),
        messageId: MessageId.make("message-1"),
        threadId: ThreadId.make("thread-1"),
        text: "go on",
        attachments: [],
        createdBy: "user",
        creationSource: "server",
        dispatchMode: { type: "queue_after_active" },
        ...fields,
      }) as Parameters<typeof resolveActingAccountId>[0];
    const woken = yield* resolveActingAccountId(
      dispatch({
        delegatedCompletion: { parentRunId: parent.id, parentNodeId: NodeId.make("node-1") },
      }),
      [parent],
    );
    assert.include(woken, { originClientSessionId: "session-phone", inheritedOriginClient: true });
    // The owner's own message from that client: its own turn, no borrowed mark, not even `false`.
    const owner = yield* resolveActingAccountId(
      withMessageAuthor(
        dispatch({ inheritedOriginClient: true }),
        undefined,
        undefined,
        "session-phone",
      ) as Parameters<typeof resolveActingAccountId>[0],
      [{ ...parent, inheritedOriginClient: true } as OrchestrationV2Run],
    );
    assert.include(owner, {
      originClientSessionId: "session-phone",
      inheritedOriginClient: undefined,
    });
  }),
);

it("a client cannot claim a borrowed client for its message or a continuation", () => {
  const message = withMessageAuthor(
    {
      type: "message.dispatch",
      commandId: CommandId.make("claimed"),
      messageId: MessageId.make("claimed"),
      threadId: ThreadId.make("thread-1"),
      text: "hi",
      attachments: [],
      createdBy: "user",
      creationSource: "web",
      dispatchMode: { type: "queue_after_active" },
      inheritedOriginClient: true,
    } as never,
    undefined,
  );
  assert.notProperty(message, "inheritedOriginClient");
  const metadata = withMessageAuthor(
    {
      type: "thread.metadata.update",
      commandId: CommandId.make("claimed-metadata"),
      threadId: ThreadId.make("thread-1"),
      continuationOriginClientSessionId: "session-phone",
      continuationInheritedOriginClient: true,
    } as never,
    undefined,
  );
  assert.notProperty(metadata, "continuationInheritedOriginClient");
  assert.notProperty(metadata, "continuationOriginClientSessionId");
});
