import { assert, describe, it } from "@effect/vitest";
import {
  EventId,
  MessageId,
  NodeId,
  type OrchestrationV2Command,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
  type OrchestrationV2RuntimeRequest,
  ProviderInstanceId,
  ProviderSessionId,
  RunId,
  RuntimeRequestId,
  ScheduledTaskId,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import type * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import { orchestratorDeps, runReminders } from "./agentWindowReminder.ts";
import {
  AGENT_WINDOW_REMINDER_SUMMARY,
  AGENT_WINDOW_REMINDER_TEXT,
  isAgentWindowReminder,
  type ReminderMessage,
  reminderCommand,
  reminderMessageId,
} from "./agentWindowReminderCommand.ts";
import { requestThreadId, workThreadId } from "./personalAgentPolicy.ts";

const WINDOW = ThreadId.make("personal-agent-0b6f7a1e-3c2d-4e5f-8a9b-1c2d3e4f5a6b");
const USER: ReminderMessage = { createdBy: "user", text: "refactor the build", attachments: [] };

/** The reminders over a fake orchestrator; `send` returns once the event was handled. */
const harness = Effect.gen(function* () {
  const inbox = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
  const pulled = yield* Queue.unbounded<void>();
  const dispatched = yield* Queue.unbounded<OrchestrationV2Command>();
  const messages = new Map<MessageId, ReminderMessage>();
  const running = new Set<RunId>();
  yield* runReminders({
    // Each pull says the event before it was handled, so a test waits for it without polling.
    events: Stream.fromEffectRepeat(
      Queue.offer(pulled, undefined).pipe(Effect.andThen(Queue.take(inbox))),
    ),
    message: (_threadId, messageId) => Effect.succeed(messages.get(messageId)),
    stillRunning: (_threadId, runId) => Effect.succeed(running.has(runId)),
    dispatch: (command) => Queue.offer(dispatched, command),
  }).pipe(Effect.forkScoped);
  yield* Queue.take(pulled);
  let sent = 0;
  const send = (event: Omit<OrchestrationV2DomainEvent, "id" | "occurredAt">) =>
    Effect.gen(function* () {
      sent += 1;
      yield* Queue.offer(inbox, {
        ...event,
        id: EventId.make(`event:${sent}`),
        occurredAt: yield* DateTime.now,
      } as OrchestrationV2DomainEvent);
      yield* Queue.take(pulled);
    });
  let runs = 0;
  /** A run that starts now, from a message `message` describes. */
  const startRun = Effect.fn("test.startRun")(function* (
    threadId: ThreadId = WINDOW,
    message: ReminderMessage = USER,
    extra: Partial<OrchestrationV2Run> = {},
  ) {
    runs += 1;
    const now = yield* DateTime.now;
    const run: OrchestrationV2Run = {
      id: RunId.make(`run:${runs}`),
      threadId,
      ordinal: runs,
      providerInstanceId: ProviderInstanceId.make("claudeAgent"),
      modelSelection: { instanceId: ProviderInstanceId.make("claudeAgent"), model: "haiku" },
      providerThreadId: null,
      userMessageId: MessageId.make(`message:${runs}`),
      rootNodeId: null,
      activeAttemptId: null,
      status: "running",
      requestedAt: now,
      startedAt: now,
      completedAt: null,
      checkpointId: null,
      contextHandoffId: null,
      ...extra,
    };
    messages.set(run.userMessageId, message);
    running.add(run.id);
    yield* send({ type: "run.updated", threadId, runId: run.id, payload: run });
    return run;
  });
  const endRun = Effect.fn("test.endRun")(function* (run: OrchestrationV2Run) {
    running.delete(run.id);
    yield* send({
      type: "run.updated",
      threadId: run.threadId,
      runId: run.id,
      payload: { ...run, status: "completed", completedAt: yield* DateTime.now },
    });
  });
  /** An update of `run` alone, such as a queued follow-up or an earlier run its task reported to. */
  const updateRun = (run: OrchestrationV2Run, status: OrchestrationV2Run["status"]) =>
    send({
      type: "run.updated",
      threadId: run.threadId,
      runId: run.id,
      payload: { ...run, status },
    });
  const request = Effect.fn("test.request")(function* (
    run: OrchestrationV2Run,
    id: string,
    status: OrchestrationV2RuntimeRequest["status"],
    extra: { readonly runId?: RunId | undefined } & Partial<OrchestrationV2RuntimeRequest> = {},
  ) {
    const { runId: named, ...fields } = extra;
    const runId = "runId" in extra ? named : run.id;
    yield* send({
      type: "runtime-request.updated",
      threadId: run.threadId,
      ...(runId === undefined ? {} : { runId }),
      payload: {
        ...runtimeRequest(id, status, yield* DateTime.now),
        ...fields,
      },
    });
  });
  const tool = Effect.fn("test.tool")(function* (
    run: OrchestrationV2Run,
    id: string,
    status: "running" | "completed",
  ) {
    yield* send({
      type: "turn-item.updated",
      threadId: run.threadId,
      runId: run.id,
      payload: { id, runId: run.id, type: "command_execution", status },
    } as unknown as Omit<OrchestrationV2DomainEvent, "id" | "occurredAt">);
  });
  return { dispatched, startRun, endRun, updateRun, request, tool };
});

const runtimeRequest = (
  id: string,
  status: OrchestrationV2RuntimeRequest["status"],
  now: DateTime.Utc,
): OrchestrationV2RuntimeRequest => ({
  id: RuntimeRequestId.make(id),
  nodeId: NodeId.make(`node:${id}`),
  providerTurnId: null,
  nativeRequestRef: null,
  kind: "command",
  status,
  responseCapability: { type: "live", providerSessionId: ProviderSessionId.make("session") },
  createdAt: now,
  resolvedAt: status === "pending" ? null : now,
});

const noneSent = (dispatched: Queue.Queue<OrchestrationV2Command>) =>
  Queue.size(dispatched).pipe(Effect.map((size) => assert.equal(size, 0)));

describe("agent window reminder", () => {
  it.effect("is sent once, 30 seconds into a reply the user started, as a system notice", () =>
    Effect.gen(function* () {
      const { dispatched, startRun, tool } = yield* harness;
      const run = yield* startRun();
      yield* tool(run, "build", "running");
      yield* TestClock.adjust("29 seconds");
      yield* noneSent(dispatched);
      yield* TestClock.adjust("1 second");
      const command = yield* Queue.take(dispatched);
      assert.deepInclude(command, {
        type: "message.dispatch",
        threadId: WINDOW,
        text: AGENT_WINDOW_REMINDER_TEXT,
        messageId: reminderMessageId(run.id),
        createdBy: "agent",
        creationSource: "server",
      });
      assert.deepEqual(command.type === "message.dispatch" ? command.notification : undefined, {
        source: { kind: "system" },
        outcome: "updated",
        summary: AGENT_WINDOW_REMINDER_SUMMARY,
      });
      yield* TestClock.adjust("10 minutes");
      yield* noneSent(dispatched);
    }).pipe(Effect.scoped),
  );

  it.effect("waits for a tool call to join, never for the final answer being written", () =>
    Effect.gen(function* () {
      const { dispatched, startRun, tool, endRun } = yield* harness;
      const finishing = yield* startRun();
      yield* tool(finishing, "notes", "running");
      yield* tool(finishing, "notes", "completed");
      yield* TestClock.adjust("30 seconds");
      yield* noneSent(dispatched);
      // A last quick step, such as writing WORK.md, runs right before the answer.
      yield* tool(finishing, "work-md", "running");
      yield* TestClock.adjust("100 millis");
      yield* tool(finishing, "work-md", "completed");
      yield* TestClock.adjust("20 seconds");
      yield* endRun(finishing);
      yield* noneSent(dispatched);

      const working = yield* startRun();
      yield* TestClock.adjust("40 seconds");
      yield* noneSent(dispatched);
      yield* tool(working, "build", "running");
      yield* TestClock.adjust("1 second");
      assert.equal(yield* Queue.size(dispatched), 1);
    }).pipe(Effect.scoped),
  );

  it.effect("joins any tool call once it is a minute overdue", () =>
    Effect.gen(function* () {
      const { dispatched, startRun, tool } = yield* harness;
      const run = yield* startRun();
      yield* TestClock.adjust("90 seconds");
      yield* tool(run, "quick", "running");
      yield* TestClock.adjust("1 millis");
      assert.equal(yield* Queue.size(dispatched), 1);
    }).pipe(Effect.scoped),
  );

  it.effect("is not sent for a reply that ended first", () =>
    Effect.gen(function* () {
      const { dispatched, startRun, endRun } = yield* harness;
      const run = yield* startRun();
      yield* TestClock.adjust("20 seconds");
      yield* endRun(run);
      yield* TestClock.adjust("1 minute");
      yield* noneSent(dispatched);
    }).pipe(Effect.scoped),
  );

  it.effect("does not count the time a reply waits on the user's approval", () =>
    Effect.gen(function* () {
      const { dispatched, startRun, request, tool } = yield* harness;
      const run = yield* startRun();
      yield* tool(run, "build", "running");
      yield* TestClock.adjust("10 seconds");
      yield* request(run, "approval-1", "pending");
      yield* TestClock.adjust("5 minutes");
      yield* noneSent(dispatched);
      yield* request(run, "approval-1", "resolved");
      yield* TestClock.adjust("19 seconds");
      yield* noneSent(dispatched);
      yield* TestClock.adjust("1 second");
      const command = yield* Queue.take(dispatched);
      assert.deepInclude(command, { type: "message.dispatch", threadId: WINDOW });
    }).pipe(Effect.scoped),
  );

  it.effect("is not sent outside the window or for replies the user did not start", () =>
    Effect.gen(function* () {
      const { dispatched, startRun } = yield* harness;
      const agentId = "0b6f7a1e-3c2d-4e5f-8a9b-1c2d3e4f5a6b";
      yield* startRun(ThreadId.make("thread-1"));
      yield* startRun(ThreadId.make(requestThreadId(agentId)));
      yield* startRun(ThreadId.make(workThreadId(agentId)));
      yield* startRun(WINDOW, {
        ...USER,
        createdBy: "system",
        delegatedCompletion: {
          parentRunId: RunId.make("run:parent"),
          generation: 1,
          taskIds: [NodeId.make("task-1")],
        },
      });
      yield* startRun(WINDOW, {
        ...USER,
        createdBy: "agent",
        senderThreadId: ThreadId.make("thread-2"),
      });
      yield* startRun(WINDOW, {
        ...USER,
        scheduledTaskId: ScheduledTaskId.make("scheduled-1"),
      });
      yield* startRun(WINDOW, USER, { restartContinuationOfRunId: RunId.make("run:before") });
      yield* TestClock.adjust("5 minutes");
      yield* noneSent(dispatched);
    }).pipe(Effect.scoped),
  );

  it.effect("is not sent for a reply that started before the server did", () =>
    Effect.gen(function* () {
      yield* TestClock.adjust("1 hour");
      const startedEarlier = DateTime.makeUnsafe(0);
      const { dispatched, startRun } = yield* harness;
      yield* startRun(WINDOW, USER, { startedAt: startedEarlier });
      yield* TestClock.adjust("5 minutes");
      yield* noneSent(dispatched);
    }).pipe(Effect.scoped),
  );
  it.effect("keeps counting through other runs' updates", () =>
    Effect.gen(function* () {
      const { dispatched, startRun, updateRun, tool } = yield* harness;
      const earlier = yield* startRun();
      yield* updateRun(earlier, "completed");
      const run = yield* startRun();
      yield* tool(run, "build", "running");
      yield* TestClock.adjust("10 seconds");
      yield* updateRun({ ...run, id: RunId.make("run:follow-up"), ordinal: 99 }, "queued");
      yield* updateRun(earlier, "completed");
      yield* TestClock.adjust("20 seconds");
      const command = yield* Queue.take(dispatched);
      assert.equal(
        command.type === "message.dispatch" ? command.messageId : undefined,
        reminderMessageId(run.id),
      );
    }).pipe(Effect.scoped),
  );

  it.effect("counts through requests that do not wait on the user for this reply", () =>
    Effect.gen(function* () {
      const { dispatched, startRun, request, tool } = yield* harness;
      const run = yield* startRun();
      yield* tool(run, "build", "running");
      yield* TestClock.adjust("5 seconds");
      yield* request(run, "other-run", "pending", { runId: RunId.make("run:earlier") });
      yield* request(run, "no-run", "pending", { runId: undefined });
      yield* request(run, "auth", "pending", { kind: "auth_refresh" });
      yield* request(run, "tool", "pending", { kind: "dynamic_tool_call" });
      yield* request(run, "left-for-later", "pending", { responseCapability: { type: "message" } });
      yield* TestClock.adjust("25 seconds");
      const command = yield* Queue.take(dispatched);
      assert.equal(
        command.type === "message.dispatch" ? command.messageId : undefined,
        reminderMessageId(run.id),
      );
    }).pipe(Effect.scoped),
  );

  it.effect("resumes when a request settles without naming the run", () =>
    Effect.gen(function* () {
      const { dispatched, startRun, request, tool } = yield* harness;
      const run = yield* startRun();
      yield* tool(run, "build", "running");
      yield* request(run, "approval-1", "pending");
      yield* TestClock.adjust("1 minute");
      yield* request(run, "approval-1", "cancelled", { runId: undefined });
      yield* TestClock.adjust("30 seconds");
      assert.equal(yield* Queue.size(dispatched), 1);
    }).pipe(Effect.scoped),
  );

  it.effect("is not sent for a native maintenance command such as /compact", () =>
    Effect.gen(function* () {
      const { dispatched, startRun } = yield* harness;
      yield* startRun(WINDOW, { ...USER, text: "/compact" });
      yield* TestClock.adjust("5 minutes");
      yield* noneSent(dispatched);
    }).pipe(Effect.scoped),
  );
});

describe("agent window reminder command", () => {
  const runId = RunId.make("run:1");
  const command = reminderCommand(WINDOW, runId);

  it("is recognised only with the server's provenance", () => {
    assert.isTrue(isAgentWindowReminder(command));
    // What a client's or collaborator's dispatch with the reminder's id looks like after ws.ts.
    assert.isFalse(isAgentWindowReminder({ ...command, createdBy: "user", creationSource: "web" }));
    assert.isFalse(isAgentWindowReminder({ ...command, createdBy: "user" }));
    assert.isFalse(isAgentWindowReminder({ ...command, creationSource: "mcp" }));
    assert.isFalse(isAgentWindowReminder({ ...command, notification: undefined }));
    assert.isFalse(
      isAgentWindowReminder({
        ...command,
        notification: { ...command.notification, source: { kind: "command" } },
      }),
    );
    assert.isFalse(isAgentWindowReminder({ ...command, threadId: ThreadId.make("thread-1") }));
    assert.isFalse(isAgentWindowReminder({ ...command, messageId: MessageId.make("message:1") }));
  });
});

describe("agent window reminder's run check", () => {
  const runId = RunId.make("run:1");
  /** Answers like `getThreadRecords`: `runIds` narrows runs only, `nodeIds` narrows nodes. */
  const check = (requests: ReadonlyArray<OrchestrationV2RuntimeRequest>) =>
    Effect.gen(function* () {
      const now = yield* DateTime.now;
      const nodes = [
        { id: NodeId.make("node:mine"), runId },
        { id: NodeId.make("node:earlier"), runId: RunId.make("run:0") },
      ];
      const orchestrator = {
        streamDomainEvents: Stream.empty,
        dispatch: () => Effect.void,
        getThreadRecords: (
          _threadId: ThreadId,
          fields: ReadonlyArray<string>,
          filter: { readonly nodeIds?: ReadonlyArray<NodeId> },
        ) =>
          Effect.succeed(
            fields.includes("nodes")
              ? { nodes: nodes.filter((node) => filter.nodeIds?.includes(node.id) === true) }
              : {
                  runs: [{ id: runId, status: "running", startedAt: now }],
                  runtimeRequests: requests.filter((request) => request.status === "pending"),
                },
          ),
      } as unknown as Orchestrator.OrchestratorV2["Service"];
      return yield* orchestratorDeps(orchestrator).stillRunning(WINDOW, runId);
    });
  const at = DateTime.makeUnsafe(0);
  const pending = (
    id: string,
    nodeId: string,
    extra: Partial<OrchestrationV2RuntimeRequest> = {},
  ) => ({
    ...runtimeRequest(id, "pending", at),
    nodeId: NodeId.make(nodeId),
    ...extra,
  });

  it.effect("waits only on this reply's live approvals and questions", () =>
    Effect.gen(function* () {
      assert.isTrue(yield* check([]));
      assert.isFalse(yield* check([pending("mine", "node:mine")]));
      assert.isFalse(yield* check([pending("mine", "node:mine", { kind: "user_input" })]));
      assert.isTrue(yield* check([pending("earlier", "node:earlier")]));
      assert.isTrue(
        yield* check([pending("left", "node:mine", { responseCapability: { type: "message" } })]),
      );
      assert.isTrue(yield* check([pending("auth", "node:mine", { kind: "auth_refresh" })]));
      assert.isTrue(yield* check([pending("tool", "node:mine", { kind: "dynamic_tool_call" })]));
    }),
  );
});
