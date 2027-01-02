import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  type OrchestrationV2Command,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2RuntimeRequest,
  ProviderSessionId,
  RunId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts";
import { QUIET_REPLY } from "@t3tools/shared/fwaiQuietReply";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as TestClock from "effect/testing/TestClock";

import type * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import { newOpenedThread } from "./agentOpenedThreads.ts";
import { handleTaskApproval, handleTurnedOn } from "./agentTaskApprovals.ts";
import { makeTaskWaits, TASK_WAIT_QUIET, type TaskWaits } from "./agentTaskWaits.ts";
import { jobsGoLive } from "./jobs/jobsLive.ts";
import { EMPTY_PERSONAL_AGENT_CONFIG } from "./PersonalAgentStore.ts";

const WINDOW = ThreadId.make("personal-agent-0b6f7a1e-3c2d-4e5f-8a9b-1c2d3e4f5a6b");
const TASK = ThreadId.make("task");
const SUBTASK = ThreadId.make("subtask");
const NOW = DateTime.makeUnsafe("2026-12-01T00:00:00.000Z");

const request = (
  overrides: Partial<OrchestrationV2RuntimeRequest> = {},
): OrchestrationV2RuntimeRequest => ({
  id: RuntimeRequestId.make("request-1"),
  nodeId: NodeId.make("node-1"),
  providerTurnId: null,
  nativeRequestRef: null,
  kind: "command",
  status: "pending",
  responseCapability: { type: "live", providerSessionId: ProviderSessionId.make("session") },
  createdAt: NOW,
  resolvedAt: null,
  ...overrides,
});

interface World {
  readonly enabled?: boolean;
  /** The request as it is by the time the event is handled. */
  readonly current?: OrchestrationV2RuntimeRequest;
  readonly mode?: string;
  readonly relationship?: string;
  readonly delegatedBy?: string;
  /** The task's run that asks, or that delegated the subtask asking. */
  readonly taskRun?: string;
  /** The task the subtask hangs under is gone from the records, or marked deleted. */
  readonly task?: "missing" | "deleted";
  /** The user left these supervised tasks' requests to the window. */
  readonly approvals?: ReadonlyArray<ThreadId>;
  /** The asking thread is a colleague's approved work. */
  readonly work?: boolean;
  readonly waits?: TaskWaits;
  /** What earlier events left for when the agent is on; given, the agent is turned on now. */
  readonly missed?: Parameters<typeof handleTurnedOn>[0]["missed"];
  readonly told?: Parameters<typeof handleTurnedOn>[0]["told"];
  readonly turnsOn?: boolean;
  readonly queued?: ReadonlyArray<{ readonly id: string; readonly userMessageId: string }>;
  /** The asking thread is no task but one the window opened, by `delegatedBy` or its user's turn. */
  readonly opened?: boolean;
}

const PHONE = "session-phone";

const handle = (
  event: { readonly threadId: ThreadId; readonly payload: OrchestrationV2RuntimeRequest },
  world: World = {},
) => {
  const dispatched: Array<OrchestrationV2Command> = [];
  const dispatch = (command: OrchestrationV2Command) => void dispatched.push(command);
  const thread = (id: string, parent: string | null, extra: object = {}) => ({
    id,
    deletedAt: null,
    archivedAt: null,
    title: `Title of ${id}`,
    runtimeMode: "auto",
    lineage: { parentThreadId: parent, relationshipToParent: parent === null ? null : "subagent" },
    ...extra,
  });
  // Each from the phone: only the owner's own attended turn lends it.
  const runs = [
    { id: "run-user", originClientSessionId: PHONE },
    { id: "run-check-in", unattended: true, originClientSessionId: PHONE },
    { id: "run-bob-window", actingAccountId: "bob", originClientSessionId: PHONE },
    { id: "run-group", originBotDeliveryId: "delivery-1", originClientSessionId: PHONE },
    ...(world.queued ?? []).map((run) => ({ ...run, status: "queued" })),
  ];
  const projections = {
    getRuntimeRequest: () => Effect.succeed(world.current ?? event.payload),
    getRun: (_threadId: string, runId: string) =>
      Effect.succeed(runs.find((run) => run.id === runId)),
    getThreadRecords: (id: string) =>
      id === TASK && world.task === "missing"
        ? Effect.fail("missing")
        : Effect.succeed(
            id === WINDOW
              ? {
                  thread: thread(WINDOW, null),
                  runs,
                  contextTransfers: [],
                  subagents: [
                    // The task's first record; a follow-up's, last, is what it works on now.
                    {
                      id: "node-0",
                      origin: "app_owned",
                      childThreadId: TASK,
                      runId: "run-check-in",
                    },
                    {
                      id: "node-1",
                      threadId: WINDOW,
                      origin: "app_owned",
                      childThreadId: TASK,
                      runId: world.delegatedBy ?? "run-user",
                      title: "#849 Fix the build",
                      prompt: "Fix it",
                    },
                  ],
                }
              : {
                  thread: thread(id, id === SUBTASK ? TASK : WINDOW, {
                    ...(id === TASK && world.task === "deleted" ? { deletedAt: NOW } : {}),
                    ...(world.work === true ? { originAgentRequestId: "areq_1" } : {}),
                    ...(id === event.threadId && world.mode !== undefined
                      ? { runtimeMode: world.mode }
                      : {}),
                    ...(world.relationship === undefined
                      ? {}
                      : {
                          lineage: {
                            parentThreadId: WINDOW,
                            relationshipToParent: world.relationship,
                          },
                        }),
                    ...(id === TASK && world.opened === true
                      ? { lineage: { parentThreadId: null, relationshipToParent: null } }
                      : {}),
                  }),
                  messages: [],
                  runs: [
                    { id: "run-task" },
                    { id: "run-check-in", unattended: true },
                    ...(world.taskRun === "run-bob"
                      ? [{ id: "run-bob", actingAccountId: "bob" }]
                      : []),
                  ],
                  contextTransfers: [],
                  runtimeRequests: [event.payload],
                  nodes: [
                    {
                      id: event.payload.nodeId,
                      runId: id === TASK ? (world.taskRun ?? "run-task") : "run-task",
                    },
                  ],
                  subagents: [
                    {
                      id: "node-2",
                      origin: "app_owned",
                      childThreadId: SUBTASK,
                      runId: world.taskRun ?? "run-task",
                    },
                  ],
                },
          ),
  } as unknown as ProjectionStore.ProjectionStoreV2["Service"];
  const deps: Parameters<typeof handleTurnedOn>[0] = {
    projections,
    orchestrator: {
      dispatch: (command) =>
        Effect.sync(() => {
          dispatch(command as OrchestrationV2Command);
          return { sequence: 1, storedEvents: [] };
        }),
    },
    store: {
      get: Effect.sync(() => ({
        ...EMPTY_PERSONAL_AGENT_CONFIG,
        enabled: world.enabled ?? true,
        threadId: WINDOW,
        approvedTasks: (world.approvals ?? []).map((threadId) => ({
          threadId,
          mode: "approval-required" as const,
        })),
        openedThreads:
          world.opened === true
            ? [
                newOpenedThread({
                  threadId: TASK,
                  windowId: WINDOW,
                  runId: RunId.make(world.delegatedBy ?? "run-user"),
                }),
              ]
            : [],
      })),
    },
    environmentId: Effect.succeed(EnvironmentId.make("env")),
    waits: world.waits ?? {
      asked: (_thread, _request, tell) => Effect.asVoid(tell),
      settled: () => Effect.void,
    },
    missed: world.missed ?? new Map(),
    told: world.told ?? { at: null },
  };
  const happened = {
    id: EventId.make("event-1"),
    type: "runtime-request.updated",
    occurredAt: NOW,
    ...event,
  } satisfies OrchestrationV2DomainEvent;
  return (world.turnsOn === true ? handleTurnedOn(deps) : handleTaskApproval(deps, happened)).pipe(
    Effect.as(dispatched),
  );
};

describe("a task's permission request", () => {
  it.effect("wakes the window as the run that delegated the task", () =>
    Effect.gen(function* () {
      for (const threadId of [TASK, SUBTASK]) {
        for (const kind of [
          "command",
          "file-read",
          "file-change",
          "permission",
          "mcp-elicitation",
        ] as const) {
          const [wake, ...more] = yield* handle({ threadId, payload: request({ kind }) });
          assert.deepEqual(more, []);
          assert.deepInclude(wake, {
            type: "message.dispatch",
            threadId: WINDOW,
            messageId: MessageId.make("fwai-agent-task-approval:request-1"),
            createdBy: "agent",
            creationSource: "server",
          });
          if (wake?.type !== "message.dispatch") return assert.fail("no wake");
          assert.deepEqual(wake.dispatchMode, { type: "queue_after_active" });
          assert.notProperty(wake, "unattended");
          for (const part of [threadId, "request-1", "#849 Fix the build"]) {
            assert.include(wake.text, part);
          }
        }
      }
    }),
  );

  const textOf = (commands: ReadonlyArray<OrchestrationV2Command>) =>
    commands.map((command) => (command.type === "message.dispatch" ? command.text : ""));

  it.effect("only the user answers wakes the window to tell them, with a link", () =>
    Effect.gen(function* () {
      const event = { threadId: TASK, payload: request() };
      const below = { threadId: SUBTASK, payload: request() };
      const link = (id: string) => `[Title of ${id}](t3-thread://v2/env/${id})`;
      for (const [why, of, world, expected] of [
        ["supervised", event, { mode: "approval-required" }, /It is supervised/],
        ["accepts edits only", event, { mode: "auto-accept-edits" }, /It is supervised/],
        ["a check-in's task", event, { delegatedBy: "run-check-in" }, /did not start from/],
        ["a check-in inside the task", event, { taskRun: "run-check-in" }, /did not start from/],
        ["delegated by one inside it", below, { taskRun: "run-check-in" }, /did not start from/],
        [
          "a supervised task below one the user left to the window",
          below,
          { mode: "approval-required", approvals: [TASK, SUBTASK] },
          /It is supervised/,
        ],
      ] as const) {
        const [text = "", ...more] = textOf(yield* handle(of, world));
        assert.deepEqual(more, [], why);
        assert.match(text, expected, why);
        assert.include(text, "do not approve or deny it", why);
        assert.include(text, link(of.threadId), why);
        assert.include(text, "the card above the message box", why);
      }
      for (const of of [event, below]) {
        const [text = ""] = textOf(yield* handle(of, { taskRun: "run-bob" }));
        // Somebody else had a hand in it: facts only, without a title they may have set.
        assert.include(text, "do not look into it");
        assert.include(text, `<t3-thread://v2/env/${of.threadId}>`);
        assert.notInclude(text, "Title of");
      }
    }),
  );

  it.effect("leaves a card the user has in the window to speak for itself, once for a batch", () =>
    Effect.gen(function* () {
      const off = jobsGoLive();
      const told = { at: null };
      const world = { mode: "approval-required", told } as const;
      const asks = (id: string, more: object = {}) =>
        Effect.map(
          handle(
            { threadId: TASK, payload: request({ id: RuntimeRequestId.make(id) }) },
            {
              ...world,
              ...more,
            },
          ),
          textOf,
        );
      const [text = "", ...more] = yield* asks("a");
      assert.deepEqual(more, []);
      assert.include(text, QUIET_REPLY);
      assert.include(text, "do not approve or deny it");
      for (const said of ["the card above", "Tell them to", "t3-thread://"]) {
        assert.notInclude(text, said);
      }
      assert.deepEqual(yield* asks("b"), []);
      yield* TestClock.adjust("3 minutes");
      assert.lengthOf(yield* asks("c"), 1);
      // Left to the window before it was told: it has to hear of it, whatever was told just now.
      const approvals: Array<ThreadId> = [];
      const [left = "", ...others] = yield* asks("left", {
        approvals,
        waits: {
          asked: (_thread: string, _request: string, tell: Effect.Effect<boolean>) =>
            Effect.suspend(() => {
              approvals.push(TASK);
              return Effect.asVoid(tell);
            }),
          settled: () => Effect.void,
        },
      });
      assert.deepEqual(others, []);
      assert.include(left, "then approve it");
      off();
      // Without jobs the window has no such cards, and all of it is told as before.
      assert.include((yield* asks("d"))[0], "the card above the message box");
    }),
  );

  it.effect("is the window's once the user left the supervised task to it", () =>
    Effect.gen(function* () {
      const event = { threadId: TASK, payload: request() };
      const world = { mode: "approval-required", approvals: [TASK] };
      const [text = ""] = textOf(yield* handle(event, world));
      assert.include(text, "then approve it");
      // Everything else that keeps a request from the window still does.
      const unattended = textOf(yield* handle(event, { ...world, taskRun: "run-check-in" }));
      assert.include(unattended[0], "do not approve or deny it");
    }),
  );

  it.effect("brings nothing where the thread is no task, or nothing waits any more", () =>
    Effect.gen(function* () {
      const event = { threadId: TASK, payload: request() };
      const below = { threadId: SUBTASK, payload: request() };
      assert.deepEqual(yield* handle(event, { enabled: false }), []);
      assert.deepEqual(yield* handle(event, { relationship: "fork" }), []);
      assert.deepEqual(yield* handle(below, { task: "deleted" }), []);
      // Unreadable: the watcher logs it and nothing is sent.
      assert.isTrue(Exit.isFailure(yield* Effect.exit(handle(below, { task: "missing" }))));
      // A task's question has upstream's own wake.
      const question = { threadId: TASK, payload: request({ kind: "user_input" }) };
      assert.deepEqual(yield* handle(question), []);
      // Nor is a question of a colleague's work a permission it waits for.
      assert.deepEqual(yield* handle(question, { work: true }), []);
      assert.lengthOf(yield* handle(event, { work: true }), 1);
    }),
  );

  it.effect("made while the agent was off is told once it is on, if it still waits", () =>
    Effect.gen(function* () {
      const event = { threadId: TASK, payload: request() };
      const missed: NonNullable<World["missed"]> = new Map();
      const supervised = { mode: "approval-required", missed };
      assert.deepEqual(yield* handle(event, { ...supervised, enabled: false }), []);
      const [text = "", ...more] = textOf(yield* handle(event, { ...supervised, turnsOn: true }));
      assert.include(text, "do not approve or deny it");
      assert.deepEqual(more, []);
      assert.deepEqual(yield* handle(event, { ...supervised, turnsOn: true }), []);

      yield* handle(event, { missed, enabled: false });
      const settled = { threadId: TASK, payload: request({ status: "resolved" }) };
      yield* handle(settled, { missed, enabled: false });
      assert.deepEqual(yield* handle(event, { missed, turnsOn: true }), []);
    }),
  );

  it.effect("tells the user once while a task waits, however much it asks", () =>
    Effect.gen(function* () {
      const waits = yield* makeTaskWaits;
      const told: Array<string> = [];
      let on = true;
      const ask = (id: string, threadId = "task") =>
        waits.asked(
          threadId,
          id,
          Effect.sync(() => {
            if (!on) return false;
            told.push(id);
            return true;
          }),
        );
      yield* ask("1");
      yield* ask("1");
      yield* ask("2");
      yield* ask("other", "another-task");
      assert.deepEqual(told, ["1", "other"]);
      // The user is at the cards: the next commands follow without a message each.
      yield* waits.settled("task", "1");
      yield* waits.settled("task", "2");
      yield* ask("3");
      yield* waits.settled("task", "3");
      yield* ask("4");
      yield* TestClock.adjust("4 minutes");
      assert.deepEqual(told, ["1", "other"]);
      // They left, and it still waits.
      yield* TestClock.adjust(TASK_WAIT_QUIET);
      assert.deepEqual(told, ["1", "other", "4"]);
      yield* TestClock.adjust("1 hour");
      assert.deepEqual(told, ["1", "other", "4"]);
      yield* waits.settled("task", "4");
      yield* TestClock.adjust(TASK_WAIT_QUIET);
      yield* ask("5");
      assert.deepEqual(told, ["1", "other", "4", "5"]);
      // Not told while the agent is off, so the next request says it once it is on again.
      yield* waits.settled("task", "5");
      yield* TestClock.adjust(TASK_WAIT_QUIET);
      on = false;
      yield* ask("6");
      on = true;
      yield* ask("7");
      assert.deepEqual(told, ["1", "other", "4", "5", "7"]);
    }).pipe(Effect.scoped),
  );

  it.effect("settled before the window ran drops the queued wake only", () =>
    Effect.gen(function* () {
      const queued = [
        { id: "run-other", userMessageId: "fwai-agent-task-approval:request-2" },
        { id: "run-wake", userMessageId: "fwai-agent-task-approval:request-1" },
      ];
      const settled = request({ status: "resolved" });
      // Also when the agent was turned off meanwhile, or nobody hears of the task's next request.
      const ended: Array<string> = [];
      const waits: TaskWaits = {
        asked: () => Effect.void,
        settled: (threadId, id) => Effect.sync(() => void ended.push(`${threadId} ${id}`)),
      };
      const off = { queued, waits, enabled: false };
      assert.lengthOf(yield* handle({ threadId: TASK, payload: settled }, off), 1);
      assert.deepEqual(ended, ["task request-1"]);
      const [cancel, ...more] = yield* handle({ threadId: TASK, payload: settled }, { queued });
      assert.deepEqual(more, []);
      assert.deepInclude(cancel, {
        type: "queued-run.cancel",
        commandId: CommandId.make("fwai-agent-task-approval:cancel:run-wake"),
        runId: RunId.make("run-wake"),
      });
      assert.deepEqual(yield* handle({ threadId: TASK, payload: settled }), []);
      // The pending event came late: the request has been answered since.
      assert.deepEqual(
        yield* handle({ threadId: TASK, payload: request() }, { current: settled }),
        [],
      );
    }),
  );
});

describe("a task's wake as its window turn's", () => {
  const clientOf = (commands: ReadonlyArray<OrchestrationV2Command>, why: string) => {
    assert.lengthOf(commands, 1, why);
    const [wake] = commands;
    if (wake?.type !== "message.dispatch") return assert.fail("no wake");
    return wake;
  };
  const asked = { threadId: TASK, payload: request() };
  const question = { threadId: TASK, payload: request({ kind: "user_input" }) };

  it.effect("borrows the client of the owner's turn that delegated the task or opened it", () =>
    Effect.gen(function* () {
      for (const [why, event, world] of [
        ["a task's permission request", asked, {}],
        ["its subtask's", { threadId: SUBTASK, payload: request() }, {}],
        ["one only the user answers", asked, { mode: "approval-required" }],
        ["an opened thread's permission request", asked, { opened: true }],
        ["an opened thread's question", question, { opened: true }],
      ] as const) {
        const wake = clientOf(yield* handle(event, world), why);
        assert.strictEqual(wake.originClientSessionId, PHONE, why);
        assert.isTrue(wake.inheritedOriginClient, why);
        assert.notProperty(wake, "actingAccountId", why);
      }
    }),
  );

  it.effect.each([
    ["a colleague's", "run-bob-window", { actingAccountId: "bob" }],
    ["a group chat's", "run-group", { originBotDeliveryId: "delivery-1" }],
    ["a scheduled", "run-check-in", { unattended: true }],
  ] as const)("lends no client where %s turn delegated or opened it", ([, run, identity]) =>
    Effect.gen(function* () {
      for (const [event, world] of [
        [asked, { delegatedBy: run }],
        [asked, { delegatedBy: run, opened: true }],
        [question, { delegatedBy: run, opened: true }],
      ] as const) {
        const wake = clientOf(yield* handle(event, world), JSON.stringify(world));
        assert.notProperty(wake, "originClientSessionId");
        assert.notProperty(wake, "inheritedOriginClient");
        assert.deepInclude(wake, identity);
      }
    }),
  );

  it.effect("lends none where a colleague's or a scheduled run asked inside the owner's task", () =>
    Effect.gen(function* () {
      for (const taskRun of ["run-bob", "run-check-in"]) {
        for (const world of [{ taskRun }, { taskRun, opened: true }]) {
          const wake = clientOf(yield* handle(asked, world), JSON.stringify(world));
          assert.notProperty(wake, "originClientSessionId");
          assert.notProperty(wake, "inheritedOriginClient");
          // Still the owner's turn's wake, as before.
          assert.notProperty(wake, "actingAccountId");
        }
      }
    }),
  );

  it.effect("lends none when a colleague's work asks for permission", () =>
    Effect.gen(function* () {
      const wake = clientOf(yield* handle(asked, { work: true }), "work");
      assert.notProperty(wake, "originClientSessionId");
      assert.notProperty(wake, "inheritedOriginClient");
    }),
  );
});
