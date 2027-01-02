// fwai: a colleague's approved work from the window's context to its one reported result, through
// the real orchestrator, the service's own watchers and the real confirm cards, on both request paths.
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, describe, it } from "@effect/vitest";
import {
  AgentRequestId,
  type AgentRequest,
  EMPTY_PERSONAL_AGENT_PERMISSIONS,
  EnvironmentId,
  type FwaiConfirmCard,
  isAgentRequestOpen,
  ProjectId,
  ProviderInstanceId,
  RuntimeRequestId,
  ScheduledTaskId,
  ThreadId,
  VaultEntryId,
} from "@t3tools/contracts";
import {
  decideByRulesRule,
  proposeRule,
  reportExecutionRule,
} from "@t3tools/shared/fwaiAgentRequestRules";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import { StepFailed } from "../../../testkit/story/Report.ts";
import { Provider, Story, Thread } from "../../../testkit/story/Story.ts";
import type { CommandBuilder, CommandContext } from "../../../testkit/story/ThreadCommands.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import { AgentChannelSignals } from "../../fwai/agentMessages/AgentChannelLocal.ts";
import { makeAgentRows, newRow } from "../../fwai/agentMessages/agentRows.ts";
import * as FwaiConfirmCards from "../../fwai/confirmCards/FwaiConfirmCards.ts";
import * as RelayMessageChannel from "../../fwai/relayMessages/RelayMessageChannel.ts";
import createAgentTables from "../../persistence/fwai/Migrations/028_AgentRequests.ts";
import { callerRunFields } from "../../mcp/fwai/callerRun.ts";
import * as AgentTaskApprovals from "../../personalAgent/agentTaskApprovals.ts";
import { windowVerdict } from "../../personalAgent/agentWindowTask.ts";
import * as PersonalAgentRelay from "../../personalAgent/PersonalAgentRelay.ts";
import * as PersonalAgentScope from "../../personalAgent/PersonalAgentScope.ts";
import * as PersonalAgentService from "../../personalAgent/PersonalAgentService.ts";
import * as PersonalAgentStore from "../../personalAgent/PersonalAgentStore.ts";
import * as ProviderInstanceRegistry from "../../provider/ProviderInstanceRegistry.ts";
import * as ProviderInstanceRegistryMutator from "../../provider/ProviderInstanceRegistryMutator.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as ThreadShareService from "../../threadShare/ThreadShareService.ts";
import * as EventSink from "../EventSink.ts";
import * as Orchestrator from "../Orchestrator.ts";
import * as ProjectionStore from "../ProjectionStore.ts";

const ENV = EnvironmentId.make("environment-local");
const WINDOW = ThreadId.make("personal-agent-00000000-0000-4000-8000-000000000145");
const WORK = ThreadId.make("personal-agent-work-areq_1");
const DRAFT = ThreadId.make("personal-agent-req-areq_1");
/** A thread of the test's own, for the command every `act` ends with. */
const DESK = ThreadId.make("thread:desk");
const TASK = "Rename the export button.";
const ENTRY = VaultEntryId.make("entry-1");
const PLAIN = { key: "areq_1", entry: { kind: "vault-use", entryId: ENTRY, name: "npm" } } as const;

const accepted = (projectId: ProjectId): AgentRequest => ({
  id: AgentRequestId.make("areq_1"),
  organizationId: "org",
  from: {
    accountId: "bob",
    environmentId: EnvironmentId.make("bob-env"),
    threadId: ThreadId.make("bob-thread"),
    threadTitle: "BOB-TITLE",
  },
  toAccountId: "alice",
  body: "BOB-BODY",
  context: null,
  status: "accepted",
  proposal: {
    summary: "s",
    action: { kind: "start_thread", projectId, task: TASK },
    draft: "",
    disclosure: [],
    suspicious: [],
    proposedAt: "2020-01-01T00:00:00.000Z",
  },
  decision: {
    by: "alice",
    at: "2020-01-01T00:00:01.000Z",
    action: { kind: "start_thread", projectId, title: "Export button", task: TASK },
    text: "",
    reason: null,
  },
  execution: {
    state: "pending",
    detail: null,
    result: null,
    updatedAt: "2020-01-01T00:00:01.000Z",
  },
  reply: null,
  forwardedFrom: null,
  forwardedTo: null,
  createdAt: "2020-01-01T00:00:00.000Z",
  updatedAt: "2020-01-01T00:00:01.000Z",
  expiresAt: "2999-01-01T00:00:00.000Z",
});

type Path = "old" | "channel";
type Service = PersonalAgentService.PersonalAgentService["Service"];

/** What the approval watcher and gate read, from the story's orchestrator. */
const records = (orchestrator: CommandContext["orchestrator"]) =>
  ({
    getThreadRecords: orchestrator.getThreadRecords,
    getRuntimeRequest: (threadId: ThreadId, id: string) =>
      orchestrator
        .getThreadProjection(threadId)
        .pipe(Effect.map((p) => p.runtimeRequests.find((entry) => entry.id === id))),
    getRun: (threadId: ThreadId, id: string) =>
      orchestrator
        .getThreadProjection(threadId)
        .pipe(Effect.map((p) => p.runs.find((run) => run.id === id))),
  }) as unknown as ProjectionStore.ProjectionStoreV2["Service"];

/** alice's computer: the service over the story's orchestrator, which a restart builds again. */
const makeComputer = (path: Path, enabled = true, watchesRequests = false) => {
  /** The relay's record on the old path; on the channel the row in `sql` is it. */
  let relayed: AgentRequest | undefined;
  /** Whether the relay says this computer has the agent. */
  let here = true;
  let clock = 0;
  const at = () => `2020-01-02T00:00:00.${String((clock += 1)).padStart(3, "0")}Z`;
  let config: PersonalAgentStore.PersonalAgentConfig = {
    ...PersonalAgentStore.EMPTY_PERSONAL_AGENT_CONFIG,
    enabled,
    threadId: WINDOW,
    providerInstanceId: ProviderInstanceId.make("codex"),
    permissions: EMPTY_PERSONAL_AGENT_PERMISSIONS,
  };
  let sql: SqlClient.SqlClient | undefined;
  let running:
    | {
        readonly service: Service;
        readonly cards: FwaiConfirmCards.FwaiConfirmCards["Service"];
        readonly scope: Scope.Closeable;
      }
    | undefined;

  const answer = (apply: (request: AgentRequest) => ReturnType<typeof proposeRule>) =>
    Effect.sync(() => {
      const result = apply(relayed!);
      if (!result.ok) return null;
      relayed = result.value;
      return { request: relayed };
    });
  const relay = {
    sync: Effect.sync(() => ({
      agent: here ? { environmentId: ENV, threadId: WINDOW, enabledAt: "now" } : null,
      inbox: relayed === undefined || !isAgentRequestOpen(relayed.status) ? [] : [relayed],
      outbox: [],
    })),
    setAgent: (change: { readonly enabled: boolean }) =>
      Effect.sync(() => {
        here = change.enabled;
        return { agent: here ? { environmentId: ENV, threadId: WINDOW, enabledAt: at() } : null };
      }),
    propose: (_id: string, proposal: never) => answer((r) => proposeRule(r, proposal, at())),
    decideByRules: (_id: string, decision: never) =>
      answer((r) => {
        const result = decideByRulesRule(r, decision, "alice", at());
        return result.ok && result.value.kind === "updated"
          ? { ok: true, value: result.value.request }
          : ({ ok: false, refusal: { code: "conflict", message: "no" } } as const);
      }),
    reportExecution: (_id: string, report: never) =>
      answer((r) => reportExecutionRule(r, report, at())),
    prior: () => Effect.succeed({ requests: [] }),
  } as unknown as PersonalAgentRelay.PersonalAgentRelay["Service"];

  const start = Effect.fnUntraced(function* (ctx: CommandContext) {
    const { orchestrator } = ctx;
    config = { ...config, projectId: config.projectId ?? ProjectId.make("agent-project") };
    const scope = yield* Scope.make();
    if (sql === undefined) {
      const database = yield* Layer.buildWithScope(
        NodeSqliteClient.layer({ filename: ":memory:" }),
        yield* Scope.make(),
      );
      sql = Context.get(database, SqlClient.SqlClient);
      yield* createAgentTables.pipe(Effect.provideService(SqlClient.SqlClient, sql));
    }
    const eventSink = {
      latestSequence: () => Effect.succeed(0),
      stream: ({ eventType }: { readonly eventType: string }) =>
        orchestrator.streamDomainEvents.pipe(
          Stream.filter((event) => event.type === eventType),
          Stream.map((event) => ({ event })),
        ),
    } as unknown as EventSink.EventSinkV2["Service"];
    const channel = Layer.mergeAll(
      Layer.succeed(RelayMessageChannel.RelayMessageChannel, {
        send: () => Effect.succeed("message"),
        reconnected: Stream.empty,
        bindings: Stream.empty,
      } as unknown as RelayMessageChannel.RelayMessageChannel["Service"]),
      Layer.succeed(RelayMessageChannel.RelayMessageBinding, {
        read: Effect.succeed({ relayUrl: "r", accountId: "alice", credential: "c" }),
        peek: Effect.succeed({ relayUrl: "r", accountId: "alice", credential: "c" }),
      }),
      AgentChannelSignals.layer,
    );
    const built = yield* Layer.buildWithScope(
      Layer.mergeAll(
        PersonalAgentService.layerWatchers,
        watchesRequests
          ? AgentTaskApprovals.layerWatcher.pipe(
              Layer.provide(
                Layer.succeed(ProjectionStore.ProjectionStoreV2, records(orchestrator)),
              ),
            )
          : Layer.empty,
      ).pipe(
        Layer.provideMerge(PersonalAgentService.layer),
        Layer.provideMerge(FwaiConfirmCards.layer),
        Layer.provideMerge(
          Layer.mergeAll(
            path === "channel" ? channel : Layer.empty,
            Layer.succeed(SqlClient.SqlClient, sql),
            Layer.succeed(Orchestrator.OrchestratorV2, orchestrator),
            Layer.succeed(EventSink.EventSinkV2, eventSink),
            Layer.succeed(PersonalAgentRelay.PersonalAgentRelay, relay),
            Layer.succeed(PersonalAgentStore.PersonalAgentStore, {
              get: Effect.sync(() => config),
              update: Effect.fn("Test.update")((change) =>
                Effect.sync(() => (config = change(config))),
              ),
            }),
            PersonalAgentScope.layerTest({
              projects: [{ id: ctx.defaultProjectId, title: "PROJECT", root: "/work" }],
              threads: [{ id: DESK, projectId: ctx.defaultProjectId, title: "Desk" }],
            }),
            Layer.succeed(ServerEnvironment.ServerEnvironment, {
              getEnvironmentId: Effect.succeed(ENV),
              getDescriptor: Effect.die("unused"),
            }),
            Layer.succeed(ProviderInstanceRegistry.ProviderInstanceRegistry, {
              getInstance: () =>
                Effect.succeed({
                  driverKind: "codex",
                  snapshot: { getSnapshot: Effect.succeed({}) },
                }),
            } as unknown as ProviderInstanceRegistry.ProviderInstanceRegistry["Service"]),
            Layer.succeed(
              ProviderInstanceRegistryMutator.ProviderInstanceRegistryMutator,
              {} as ProviderInstanceRegistryMutator.ProviderInstanceRegistryMutator["Service"],
            ),
            Layer.succeed(PersonalAgentService.PersonalAgentWorkspace, {
              upgradeFiles: () => Effect.void,
              projectExists: () => Effect.succeed(true),
              nameProject: () => Effect.void,
            } as unknown as PersonalAgentService.PersonalAgentWorkspace["Service"]),
            Layer.succeed(
              ThreadShareService.ThreadShareService,
              {} as ThreadShareService.ThreadShareService["Service"],
            ),
            ServerSettings.layerTest(),
            NodeCrypto.layer,
          ),
        ),
      ),
      scope,
    ).pipe(Effect.orDie);
    if (path === "channel") {
      const signals = Context.getUnsafe(built, AgentChannelSignals);
      yield* Ref.set(signals.path, { accountId: "alice", path: "channel" });
    }
    running = {
      service: Context.get(built, PersonalAgentService.PersonalAgentService),
      cards: Context.get(built, FwaiConfirmCards.FwaiConfirmCards),
      scope,
    };
  });

  const rows = () => makeAgentRows(sql!);
  const pass = Effect.suspend(() =>
    path === "channel" ? running!.service.channelWork : running!.service.sync,
  );
  const request = Effect.suspend(() =>
    path === "old"
      ? Effect.succeed(relayed)
      : rows()
          .get("alice", "handling", "areq_1")
          .pipe(
            Effect.map((row) => row?.request ?? undefined),
            Effect.orDie,
          ),
  );
  const change = (next: AgentRequest | null, resetCount = 0) =>
    path === "old"
      ? Effect.sync(() => {
          relayed = next ?? undefined;
        })
      : rows()
          .put({
            ...newRow({ accountId: "alice", role: "handling", requestId: "areq_1", at: 0 }),
            generation: 1,
            resetCount,
            request: next,
            open: next?.status === "accepted" || next?.status === "pending",
            confirmed: true,
            registeredAt: next?.decision?.at ?? null,
          })
          .pipe(Effect.orDie);

  return {
    start,
    stop: Effect.suspend(() => Scope.close(running!.scope, Exit.void)),
    restart: (ctx: CommandContext) =>
      Effect.suspend(() => Scope.close(running!.scope, Exit.void)).pipe(
        Effect.andThen(start(ctx)),
        Effect.andThen(pass),
      ),
    /** The owner approved the work on the request's card. */
    approve: (ctx: CommandContext) =>
      change(accepted(ctx.defaultProjectId)).pipe(Effect.andThen(pass)),
    change,
    /** The account turned the agent on somewhere else. */
    moveAway: Effect.sync(() => (here = false)),
    pass,
    request,
    service: () => running!.service,
    cards: Effect.suspend(() => running!.cards.pending),
    answer: (card: FwaiConfirmCard, decision: "approve" | "deny") =>
      running!.cards.answer({}, { cardId: card.cardId, decision }),
    config: () => config,
    setConfig: (next: Partial<PersonalAgentStore.PersonalAgentConfig>) => {
      config = { ...config, ...next };
    },
  };
};
type Computer = ReturnType<typeof makeComputer>;

/** Runs `effect` as a step, then lets the watchers' fibers finish what it started. */
const act = <E>(label: string, effect: (ctx: CommandContext) => Effect.Effect<unknown, E>) =>
  Story.when({
    _tag: "CommandBuilder",
    label,
    threadId: DESK,
    build: (ctx, threadId) =>
      effect(ctx).pipe(
        Effect.andThen(Effect.repeat(Effect.yieldNow, { times: 400 })),
        Effect.mapError((cause) => new StepFailed({ message: String(cause) })),
        Effect.as({
          type: "thread.auto-settle.set" as const,
          commandId: ctx.nextCommandId("act"),
          threadId,
          enabled: false,
        }),
      ),
  } satisfies CommandBuilder);

/** The story's session reports no background work, so the refusal it brings is made here. */
const whileWatching = (ctx: CommandContext, watching: () => boolean): CommandContext => ({
  ...ctx,
  orchestrator: {
    ...ctx.orchestrator,
    dispatch: (command) =>
      watching() && command.type === "thread.runtime-mode.set"
        ? Effect.fail(
            new Orchestrator.OrchestratorDispatchError({
              commandId: command.commandId,
              commandType: command.type,
              cause: "The current session is still running background agents or commands.",
            }),
          )
        : ctx.orchestrator.dispatch(command),
  },
});

const openCards = (alice: Computer, expected: number) =>
  Effect.map(alice.cards, (cards) => {
    assert.lengthOf(cards, expected);
    return cards;
  });

describe("fwai: the agent window's mode", () => {
  const story = Story.make({
    name: "fwai-agent-window-background",
    providers: { claudeAgent: { driver: "claudeAgent" } },
  });

  it.effect("is set once background work that outlived its turn ends", () => {
    const alice = makeComputer("old");
    let watching = true;
    const modeIs = (mode: string) =>
      Story.projection(WINDOW, (p) => assert.equal(p.thread.runtimeMode, mode));
    return story(
      Story.when(Thread.create(DESK)),
      Story.when(Thread.create(WINDOW, { title: "fwai Bot", runtimeMode: "approval-required" })),
      Story.when(Thread.send(WINDOW, "watch the build")),
      Story.turnStarts(WINDOW, /watch the build/),
      Story.emit(
        Provider.backgroundTasks(WINDOW, [
          { taskId: "watch", description: "watch", kind: "monitor" },
        ]),
      ),
      Story.emit(Provider.turnCompleted(WINDOW)),
      act("start alice's computer", (ctx) => alice.start(whileWatching(ctx, () => watching))),
      modeIs("approval-required"),
      act("the watched build ends", () => Effect.sync(() => (watching = false))),
      Story.emit(Provider.backgroundTasks(WINDOW, [])),
      act("the watchers run", () => Effect.void),
      modeIs("full-access"),
    );
  });
});

describe("fwai: a top-level thread the agent's window opened", () => {
  const story = Story.make({ name: "fwai-agent-window-opened-thread" });
  const OPENED = Thread.ref("opened");
  const TASK_OF_IT = Thread.ref("opened-task");

  /** The window's reply to its user opens the thread, as t3_thread_launch records it. */
  const turnOn = (alice: Computer) => alice.service().setEnabled({ enabled: true });
  const opened = (alice: Computer) => [
    Story.when(Thread.create(DESK)),
    Story.when(Thread.create(WINDOW, { title: "fwai Bot" })),
    act("start alice's computer", alice.start),
    Story.when(Thread.send(WINDOW, "open a thread for the docs")),
    ...Story.turnStarts(WINDOW, /open a thread/),
    Story.when(Thread.create(OPENED, { title: "Docs", runtimeMode: "auto" })),
    act("the launch is recorded", (ctx) =>
      Effect.gen(function* () {
        const { runs } = yield* ctx.orchestrator.getThreadProjection(WINDOW);
        yield* alice
          .service()
          .recordOpenedThread({ threadId: OPENED, windowId: WINDOW, runId: runs[0]!.id });
      }),
    ),
    fromWindow("write the docs"),
    ...Story.turnStarts(OPENED, /write the docs/),
    Story.emit(Provider.turnCompleted(WINDOW)),
  ];
  const fromWindow = (text: string) =>
    Story.when(
      Thread.send(OPENED, text, {
        createdBy: "agent",
        creationSource: "mcp",
        senderThreadId: WINDOW,
      }),
    );
  const denies = (request: string, createdBy: "user" | "agent") =>
    Story.when({
      _tag: "CommandBuilder",
      label: `${createdBy} denies ${request} with a reason`,
      threadId: OPENED,
      build: (ctx, threadId) =>
        Effect.succeed({
          type: "runtime-request.respond",
          commandId: ctx.nextCommandId("deny"),
          threadId,
          requestId: RuntimeRequestId.make(request),
          decision: "decline",
          feedback: "use make",
          createdBy,
        }),
    } satisfies CommandBuilder);
  const watch = (alice: Computer) =>
    act("the watcher sees its request", (ctx) =>
      Effect.gen(function* () {
        const { orchestrator } = ctx;
        const { runtimeRequests } = yield* orchestrator.getThreadProjection(OPENED);
        const request = runtimeRequests.at(-1)!;
        yield* AgentTaskApprovals.handleTaskApproval(
          {
            orchestrator,
            store: { get: Effect.sync(alice.config) },
            environmentId: Effect.succeed(ENV),
            waits: {
              asked: (_thread, _request, tell) => Effect.asVoid(tell),
              settled: () => Effect.void,
            },
            projections: records(orchestrator),
            missed: new Map(),
            told: { at: null },
          },
          { type: "runtime-request.updated", threadId: OPENED, payload: request } as never,
        );
      }),
    );
  /** What the approval gate asks before the window's approval goes through unasked. */
  const verdictIs = (alice: Computer, request: string, kind: string | undefined) =>
    act(`the window ${kind ?? "has no part"} in ${request}`, (ctx) =>
      windowVerdict(records(ctx.orchestrator), OPENED, WINDOW, request, alice.service()).pipe(
        Effect.map((verdict) => assert.equal(verdict?.kind, kind)),
      ),
    );
  it.effect("wakes the window once when its work is done, tasks of it included", () => {
    const alice = makeComputer("old");
    return story(
      ...opened(alice),
      Story.when(Thread.delegate(OPENED, "check the links", { as: TASK_OF_IT })),
      ...Story.turnStarts(TASK_OF_IT, /check the links/),
      Story.emit(Provider.turnCompleted(OPENED)),
      act("its task still runs", () => Effect.void),
      Story.runs(WINDOW, ["completed"]),
      Story.emit(Provider.turnCompleted(TASK_OF_IT)),
      ...Story.turnStarts(OPENED, /check the links|Delegated task/),
      Story.emit(Provider.assistantMessage(OPENED, "ALL DONE")),
      Story.emit(Provider.turnCompleted(OPENED)),
      ...Story.turnStarts(WINDOW, /The thread you opened[^]*\[Docs\]\(t3-thread:[^]*completed/),
      Story.emit(Provider.turnCompleted(WINDOW)),
      act("a restart tells it nothing again", alice.restart),
      Story.runs(WINDOW, ["completed", "completed"]),
      // A follow-up of the window's is no takeover: its end comes back too.
      fromWindow("add a table"),
      ...Story.turnStarts(OPENED, /add a table/),
      act("the server goes down", () => alice.stop),
      Story.emit(Provider.turnCompleted(OPENED)),
      act("and comes back", (ctx) => alice.start(ctx)),
      ...Story.turnStarts(WINDOW, /The thread you opened/),
    );
  });

  it.effect("asks the window, until the user writes there, and again once handed back", () => {
    const alice = makeComputer("old");
    return story(
      ...opened(alice),
      Story.emit(Provider.approvalRequest(OPENED, { id: "first" })),
      watch(alice),
      ...Story.turnStarts(WINDOW, /The thread you opened "Docs"[^]*then approve it/),
      verdictIs(alice, "first", "decide"),
      Story.when(Thread.respond(OPENED, "first", { decision: "accept" })),
      Story.call(Provider.respondToRuntimeRequest),
      Story.succeed(Provider.respondToRuntimeRequest),
      Story.emit(Provider.turnCompleted(WINDOW)),

      // The window's own reason for a denial is no message of the user's.
      Story.emit(Provider.approvalRequest(OPENED, { id: "denied", supportsFeedback: true })),
      denies("denied", "agent"),
      Story.call(Provider.respondToRuntimeRequest),
      Story.succeed(Provider.respondToRuntimeRequest),

      Story.emit(Provider.approvalRequest(OPENED, { id: "second" })),
      verdictIs(alice, "second", "decide"),
      Story.when(Thread.queue(OPENED, "let me do this part")),
      // The very request that waited when they wrote is theirs now.
      verdictIs(alice, "second", undefined),
      watch(alice),
      Story.runs(WINDOW, ["completed", "completed"]),
      act("the window is given it back", () => alice.service().setManaged(OPENED, true)),
      verdictIs(alice, "second", "decide"),
      act("the user keeps it", () => alice.service().setManaged(OPENED, false)),
      verdictIs(alice, "second", undefined),
    );
  });

  it.effect("is the user's once they deny a request in it in their own words", () => {
    const alice = makeComputer("old");
    return story(
      ...opened(alice),
      Story.emit(Provider.approvalRequest(OPENED, { id: "denied", supportsFeedback: true })),
      denies("denied", "user"),
      Story.call(Provider.respondToRuntimeRequest),
      Story.succeed(Provider.respondToRuntimeRequest),
      Story.emit(Provider.approvalRequest(OPENED, { id: "next" })),
      verdictIs(alice, "next", undefined),
    );
  });

  it.effect("keeps the user's approval for the mode it was given in only", () => {
    const alice = makeComputer("old");
    const mode = (runtimeMode: "approval-required" | "auto") =>
      act(`runs in ${runtimeMode}`, (ctx) =>
        ctx.orchestrator.dispatch({
          type: "thread.runtime-mode.set",
          commandId: ctx.nextCommandId("mode"),
          threadId: OPENED,
          runtimeMode,
        }),
      );
    const given = (expected: number) =>
      act("the record", () =>
        Effect.sync(() => assert.lengthOf(alice.config().approvedTasks, expected)),
      );
    return story(
      ...opened(alice),
      Story.emit(Provider.turnCompleted(OPENED)),
      ...Story.turnStarts(WINDOW, /The thread you opened/),
      mode("approval-required"),
      act("the user leaves it to the window", () =>
        alice.service().setTaskGrant(OPENED, "approval-required"),
      ),
      mode("approval-required"),
      given(1),
      mode("auto"),
      given(0),
    );
  });

  it.effect("reports once what it waited for is gone, whatever else it left running", () => {
    const alice = makeComputer("old");
    const server = { taskId: "server", kind: "command" } as const;
    return story(
      ...opened(alice),
      Story.emit(
        Provider.backgroundTasks(OPENED, [
          { taskId: "build", kind: "command", awaited: true },
          server,
        ]),
      ),
      Story.emit(Provider.turnCompleted(OPENED)),
      act("the build runs", () => Effect.void),
      Story.runs(WINDOW, ["completed"]),
      Story.emit(Provider.backgroundTasks(OPENED, [server])),
      ...Story.turnStarts(WINDOW, /The thread you opened/),
    );
  });

  it.effect("that ended while the agent was off is reported once it is on again", () => {
    const alice = makeComputer("old");
    return story(
      ...opened(alice),
      act("the agent is turned off", (ctx) =>
        Effect.sync(() => alice.setConfig({ enabled: false, projectId: ctx.defaultProjectId })),
      ),
      Story.emit(Provider.turnCompleted(OPENED)),
      act("nobody is told", () => Effect.void),
      Story.runs(WINDOW, ["completed"]),
      act("its user turns it on, as the app does", () => turnOn(alice)),
      ...Story.turnStarts(WINDOW, /The thread you opened/),
      Story.emit(Provider.turnCompleted(WINDOW)),
      act("on again changes nothing", () => turnOn(alice)),
      Story.runs(WINDOW, ["completed", "completed"]),
    );
  });

  it.effect("that asked while the agent was off wakes it once it is on again, once", () => {
    const alice = makeComputer("old", true, true);
    const turnOff = act("the agent is turned off", (ctx) =>
      Effect.sync(() => alice.setConfig({ enabled: false, projectId: ctx.defaultProjectId })),
    );
    return story(
      ...opened(alice),
      turnOff,
      Story.emit(Provider.approvalRequest(OPENED, { id: "answered" })),
      Story.when(Thread.respond(OPENED, "answered", { decision: "accept" })),
      Story.call(Provider.respondToRuntimeRequest),
      Story.succeed(Provider.respondToRuntimeRequest),
      Story.emit(Provider.approvalRequest(OPENED, { id: "meanwhile" })),
      act("nobody is told", () => Effect.void),
      Story.runs(WINDOW, ["completed"]),
      act("its user turns it on", () => turnOn(alice)),
      ...Story.turnStarts(WINDOW, /request meanwhile[^]*then approve it/),
      Story.emit(Provider.turnCompleted(WINDOW)),
      turnOff,
      act("off and on again", () => turnOn(alice)),
      Story.runs(WINDOW, ["completed", "completed"]),
    );
  });

  it.effect("the user took over reports nothing, nor does one that was archived", () => {
    const alice = makeComputer("old");
    return story(
      ...opened(alice),
      Story.emit(Provider.turnCompleted(OPENED)),
      ...Story.turnStarts(WINDOW, /The thread you opened/),
      Story.emit(Provider.turnCompleted(WINDOW)),
      Story.when(Thread.send(OPENED, "mine now")),
      ...Story.turnStarts(OPENED, /mine now/),
      Story.emit(Provider.turnCompleted(OPENED)),
      act("let the watchers look", () => Effect.void),
      Story.runs(WINDOW, ["completed", "completed"]),
      act("handed back, what they did is no news", () => alice.service().setManaged(OPENED, true)),
      act("restart", alice.restart),
      Story.runs(WINDOW, ["completed", "completed"]),
      Story.when(Thread.archive(OPENED)),
      Story.call(Provider.unloadThread),
      Story.succeed(Provider.unloadThread),
      act("it is forgotten", () =>
        Effect.map(alice.service().openedThread(OPENED), (record) => assert.isUndefined(record)),
      ),
    );
  });
});

describe("fwai: the owner joins an unattended run of the agent's window", () => {
  const story = Story.make({ name: "fwai-agent-window-joined" });
  const CHECK_IN = { scheduledTaskId: ScheduledTaskId.make("task:check-in") };
  const BEFORE = Thread.ref("before");
  const AFTER = Thread.ref("after");
  const steered = (
    threadId: ThreadId,
    text: string,
    options?: Parameters<typeof Thread.steer>[2],
  ) => [
    Story.when(Thread.steer(threadId, text, options)),
    Story.call(Provider.steerTurn, { threadId }),
    Story.succeed(Provider.steerTurn),
  ];
  const lastRun = (threadId: ThreadId, unattended: boolean | undefined) =>
    Story.projection(threadId, (p) => assert.equal(p.runs.at(-1)?.unattended, unattended));
  const FROM_AGENT = {
    createdBy: "agent",
    creationSource: "mcp",
    senderThreadId: DESK,
    ...CHECK_IN,
  } as const;
  const delegated = (task: string, as: ThreadId) => [
    Story.when(Thread.delegate(WINDOW, task, { as })),
    ...Story.turnStarts(as, new RegExp(task)),
  ];
  const checkIn = (alice: Computer) => [
    Story.when(Thread.create(DESK)),
    Story.when(Thread.create(WINDOW, { title: "fwai Bot" })),
    act("start alice's computer", alice.start),
    Story.when(Thread.send(WINDOW, "check in", CHECK_IN)),
    ...Story.turnStarts(WINDOW, /check in/),
  ];
  /** Whether what the window's run asks for now counts as its owner's. */
  const callerIs = (unattended: true | undefined) =>
    act("a call of the run", (ctx) =>
      callerRunFields(
        {
          projections: Option.some(
            ctx.orchestrator as unknown as ProjectionStore.ProjectionStoreV2["Service"],
          ),
          sql: Option.none(),
        },
        {
          thread: {
            threadId: WINDOW,
            providerSessionId: "session",
            providerInstanceId: ProviderInstanceId.make("codex"),
          },
          issuedAt: 0,
        },
      ).pipe(Effect.map(({ fwaiRun }) => assert.equal(fwaiRun?.unattended, unattended))),
    );
  const verdictIs = (alice: Computer, threadId: ThreadId, request: string, kind: string) =>
    Story.when({
      _tag: "CommandBuilder",
      label: `the window ${kind}s ${request}`,
      threadId,
      build: (ctx, id) =>
        windowVerdict(ctx.orchestrator, id, WINDOW, request, alice.service()).pipe(
          Effect.mapError((cause) => new StepFailed({ message: String(cause) })),
          Effect.map((verdict) => {
            assert.equal(verdict?.kind, kind);
            return {
              type: "thread.auto-settle.set" as const,
              commandId: ctx.nextCommandId("verdict"),
              threadId: id,
              enabled: false,
            };
          }),
        ),
    } satisfies CommandBuilder);

  it.effect("what it does from then on is attended, and what it did before is not", () => {
    const alice = makeComputer("old");
    const inAuto = (threadId: ThreadId) =>
      Story.when({
        _tag: "CommandBuilder",
        label: "runs in Auto",
        threadId,
        build: (ctx, id) =>
          Effect.succeed({
            type: "thread.runtime-mode.set",
            commandId: ctx.nextCommandId("mode"),
            threadId: id,
            runtimeMode: "auto",
          }),
      } satisfies CommandBuilder);
    return story(
      ...checkIn(alice),
      callerIs(true),
      ...delegated("old work", BEFORE),
      // Another agent's word is not the owner's, nor is a schedule's.
      ...steered(WINDOW, "a note", FROM_AGENT),
      lastRun(WINDOW, true),
      ...steered(WINDOW, "also fix the docs"),
      lastRun(WINDOW, false),
      callerIs(undefined),
      ...delegated("new work", AFTER),
      lastRun(BEFORE, true),
      lastRun(AFTER, undefined),
      Story.emit(Provider.turnCompleted(WINDOW)),
      // Its end is written from the run as it started.
      lastRun(WINDOW, false),
      inAuto(BEFORE),
      inAuto(AFTER),
      Story.emit(Provider.approvalRequest(BEFORE, { id: "old" })),
      verdictIs(alice, BEFORE, "old", "tell"),
      Story.emit(Provider.approvalRequest(AFTER, { id: "new" })),
      verdictIs(alice, AFTER, "new", "decide"),
    );
  });

  for (const [first, unattended] of [
    [BEFORE, true],
    [AFTER, undefined],
  ] as const) {
    it.effect(`a report of work from ${first} wakes it as that work was started`, () => {
      const alice = makeComputer("old");
      const old = first === BEFORE;
      return story(
        ...checkIn(alice),
        ...(old ? delegated("the work", first) : []),
        ...steered(WINDOW, "also fix the docs"),
        ...(old ? [] : delegated("the work", first)),
        Story.emit(Provider.turnCompleted(WINDOW)),
        Story.emit(Provider.turnCompleted(first)),
        ...Story.turnStarts(WINDOW, /Delegated task|the work/),
        lastRun(WINDOW, unattended),
      );
    });
  }

  it.effect("any other thread's scheduled run stays unattended, and a window's that is off", () => {
    const alice = makeComputer("old");
    return story(
      ...checkIn(alice),
      act("the agent is turned off", () => Effect.sync(() => alice.setConfig({ enabled: false }))),
      ...steered(WINDOW, "also fix the docs"),
      lastRun(WINDOW, true),
      Story.when(Thread.send(DESK, "nightly", CHECK_IN)),
      ...Story.turnStarts(DESK, /nightly/),
      ...steered(DESK, "and the docs"),
      lastRun(DESK, true),
    );
  });
});

const FULL = { kind: "full-access" } as const;

for (const path of ["old", "channel"] as const) {
  describe(`fwai: a colleague's approved work, ${path} path`, () => {
    const story = Story.make({ name: "fwai-agent-work" });

    const begin = (alice: Computer, start = alice.start) => [
      Story.when(Thread.create(DESK)),
      Story.when(Thread.create(WINDOW, { title: "fwai Bot" })),
      Story.when(Thread.create(DRAFT)),
      act("start alice's computer", start),
      act("the owner approves", alice.approve),
    ];
    /** The window reads the notice, gives context and ends; the work's first turn runs. */
    const started = (alice: Computer, start = alice.start) => [
      ...begin(alice, start),
      ...Story.turnStarts(WINDOW, /fwai_code_agent_work_start/),
      act("the window gives context", () =>
        alice.service().startWork({
          callerThreadId: WINDOW,
          requestId: "areq_1",
          context: "Keep the old label in the changelog.",
        }),
      ),
      Story.emit(Provider.turnCompleted(WINDOW)),
      ...Story.turnStarts(WORK, /Rename the export button\.[^]*Keep the old label/),
    ];
    /** The window is told once per ask, without what the colleague's work wrote. */
    const told = (need: RegExp) => [
      ...Story.turnStarts(WINDOW, need),
      Story.projection(WINDOW, (p) =>
        assert.notInclude(p.messages.map((message) => message.text).join("\n"), "BOB-"),
      ),
    ];
    const reported = (alice: Computer, state: string, result?: string) =>
      act(`the request's work is ${state}`, () =>
        Effect.map(alice.request, (request) => {
          assert.equal(request?.execution?.state, state);
          if (result !== undefined) assert.include(request?.execution?.result ?? "", result);
        }),
      );
    /** The result turn drafts the answer, so nothing reminds it. */
    const drafts = (alice: Computer) =>
      act("it drafts the answer", () =>
        Effect.map(
          alice.service().propose({
            callerThreadId: DRAFT,
            requestId: "areq_1",
            proposal: {
              summary: "done",
              action: { kind: "answer" },
              draft: "Done.",
              disclosure: [],
              suspicious: [],
            },
          }),
          (outcome) => assert.equal(outcome.outcome, "awaiting_owner"),
        ),
      );

    it.effect(
      "starts with the approved task and the window's context, once, across restarts",
      () => {
        const alice = makeComputer(path);
        return story(
          ...begin(alice),
          ...Story.turnStarts(WINDOW, /fwai_code_agent_work_start/),
          Story.projection(WINDOW, (p) => {
            const text = p.messages.map((message) => message.text).join("\n");
            assert.include(text, TASK);
            assert.include(text, "<<<TASK_areq_1");
            // What nobody approved for the window stays out of it.
            assert.notInclude(text, "BOB-");
          }),
          Story.projection(WORK, (p) => {
            assert.equal(p.thread.runtimeMode, "auto");
            assert.equal(p.thread.originAgentRequestId, "areq_1");
            assert.lengthOf(p.runs, 0);
          }),
          act("restart before the answer", alice.restart),
          act("another pass", () => alice.pass),
          Story.projection(WINDOW, (p) => assert.lengthOf(p.runs, 1)),
          act("only the window answers", () =>
            alice
              .service()
              .startWork({ callerThreadId: WORK, requestId: "areq_1", context: "" })
              .pipe(
                Effect.flip,
                Effect.map((error) => assert.equal(error.reason, "not_permitted")),
              ),
          ),
          act("the window gives context", () =>
            alice.service().startWork({
              callerThreadId: WINDOW,
              requestId: "areq_1",
              context: "Keep the old label.",
            }),
          ),
          act("once only", () =>
            alice
              .service()
              .startWork({ callerThreadId: WINDOW, requestId: "areq_1", context: "again" })
              .pipe(Effect.flip),
          ),
          act("restart after it", alice.restart),
          Story.emit(Provider.turnCompleted(WINDOW)),
          ...Story.turnStarts(WORK, /Rename the export button\.[^]*Keep the old label/),
          Story.runs(WORK, ["running"]),
          Story.emit(Provider.assistantMessage(WORK, "RENAMED")),
          Story.emit(Provider.turnCompleted(WORK)),
          act("let it report", () => Effect.void),
          reported(alice, "done", "RENAMED"),
          // The draft is told what the window gave, and only its owner sends it.
          ...Story.turnStarts(DRAFT, /private context/),
          act("an answer allowed by the rules still waits", () =>
            Effect.gen(function* () {
              alice.setConfig({
                permissions: { ...EMPTY_PERSONAL_AGENT_PERMISSIONS, reply: "auto" },
              });
              const outcome = yield* alice.service().propose({
                callerThreadId: DRAFT,
                requestId: "areq_1",
                proposal: {
                  summary: "done",
                  action: { kind: "answer" },
                  draft: "Renamed.",
                  disclosure: [],
                  suspicious: [],
                },
              });
              assert.equal(outcome.outcome, "awaiting_owner");
            }),
          ),
        );
      },
    );

    it.effect("reminds a silent window once, then starts without it", () => {
      const alice = makeComputer(path);
      return story(
        ...begin(alice),
        ...Story.turnStarts(WINDOW, /fwai_code_agent_work_start/),
        Story.emit(Provider.turnCompleted(WINDOW)),
        act("let it remind", () => Effect.void),
        ...Story.turnStarts(WINDOW, /still waits for you/),
        Story.runs(WORK, []),
        Story.emit(Provider.turnCompleted(WINDOW)),
        act("let it start", () => Effect.void),
        ...Story.turnStarts(WORK, /Rename the export button\./),
        Story.projection(WORK, (p) =>
          assert.notInclude(p.messages[0]?.text ?? "", "Context from your user"),
        ),
        act("its card says so", () =>
          Effect.map(alice.request, (request) =>
            assert.equal(request?.execution?.detail, "Started without context from fwai Bot."),
          ),
        ),
      );
    });

    it.effect("work the owner's rules accepted starts alone, and the window never sees it", () => {
      const alice = makeComputer(path);
      return story(
        Story.when(Thread.create(DESK)),
        Story.when(Thread.create(WINDOW)),
        Story.when(Thread.create(DRAFT)),
        act("start alice's computer", alice.start),
        act("the rules accept it", (ctx) =>
          Effect.gen(function* () {
            const { allProjects } = EMPTY_PERSONAL_AGENT_PERMISSIONS;
            alice.setConfig({
              permissions: {
                ...EMPTY_PERSONAL_AGENT_PERMISSIONS,
                allProjects: { ...allProjects, start: "auto" },
              },
            });
            const {
              decision: _decision,
              execution: _execution,
              ...rest
            } = accepted(ctx.defaultProjectId);
            yield* alice.change({
              ...rest,
              status: "pending",
              proposal: { ...rest.proposal!, summary: "waits" },
              decision: null,
              execution: null,
            });
            yield* alice.pass;
            const outcome = yield* alice.service().propose({
              callerThreadId: DRAFT,
              requestId: "areq_1",
              proposal: {
                summary: "BOB-SUMMARY",
                action: {
                  kind: "start_thread",
                  projectId: ctx.defaultProjectId,
                  task: "BOB-TASK",
                },
                draft: "",
                disclosure: [],
                suspicious: [],
              },
            });
            assert.equal(outcome.outcome, "running");
            // On the channel the relay registers the approval before it runs.
            const request = yield* alice.request;
            yield* alice.change(request!);
            yield* alice.pass;
          }),
        ),
        ...Story.turnStarts(WORK, /BOB-TASK/),
        Story.runs(WINDOW, []),
        Story.projection(WORK, (p) => assert.equal(p.thread.originAgentRequestId, "areq_1")),
      );
    });

    it.effect("starts at once where the agent's window is gone", () => {
      const alice = makeComputer(path);
      return story(
        Story.when(Thread.create(DESK)),
        Story.when(Thread.create(WINDOW)),
        Story.when(Thread.archive(WINDOW)),
        act("start alice's computer", alice.start),
        act("the owner approves", alice.approve),
        ...Story.turnStarts(WORK, /Rename the export button\./),
        act("its card says so", () =>
          Effect.map(alice.request, (request) =>
            assert.include(request?.execution?.detail ?? "", "without context"),
          ),
        ),
      );
    });

    it.effect("asks its owner, goes on with the answer and reports only that run", () => {
      const alice = makeComputer(path);
      return story(
        ...started(alice),
        act("the work asks for an entry, twice", () =>
          Effect.gen(function* () {
            const ask = () => alice.service().askForWork(PLAIN.key, PLAIN.entry, "BOB-REASON");
            assert.equal(yield* ask(), "asked");
            assert.equal(yield* ask(), "asked");
            const [card] = yield* openCards(alice, 1);
            assert.equal(card?.threadId, WORK);
            assert.equal(card?.note, "BOB-REASON");
            assert.equal(card?.agentWorkRequest, true);
            assert.isFalse(yield* alice.service().workGranted(PLAIN.key, ENTRY));
          }),
        ),
        ...told(/the vault entry "npm"/),
        Story.emit(Provider.turnCompleted(WINDOW)),
        Story.emit(Provider.assistantMessage(WORK, "BEFORE THE ANSWER")),
        Story.emit(Provider.turnCompleted(WORK)),
        act("let it end", () => Effect.void),
        reported(alice, "running"),
        act("a restart keeps the ask", alice.restart),
        reported(alice, "running"),
        act("a day later the owner allows it", () =>
          Effect.gen(function* () {
            const [card] = yield* openCards(alice, 1);
            yield* alice.answer(card!, "approve");
            yield* openCards(alice, 0);
            assert.isTrue(yield* alice.service().workGranted(PLAIN.key, ENTRY));
            assert.isFalse(
              yield* alice.service().workGranted(PLAIN.key, VaultEntryId.make("other")),
            );
          }),
        ),
        ...Story.turnStarts(WORK, /"npm": allowed/),
        act("a restart while it runs", alice.restart),
        reported(alice, "running"),
        Story.runs(WORK, ["completed", "running"]),
        Story.emit(Provider.assistantMessage(WORK, "PUBLISHED")),
        Story.emit(Provider.turnCompleted(WORK)),
        act("let it report", () => Effect.void),
        reported(alice, "done", "PUBLISHED"),
        ...Story.turnStarts(DRAFT, /PUBLISHED/),
        act("the grant ends with the request", () =>
          Effect.gen(function* () {
            assert.isTrue(yield* alice.service().workGranted(PLAIN.key, ENTRY));
            const request = yield* alice.request;
            yield* alice.change({ ...request!, status: "replied" });
            yield* alice.pass;
            assert.isFalse(yield* alice.service().workGranted(PLAIN.key, ENTRY));
            assert.lengthOf(alice.config().work, 0);
          }),
        ),
      );
    });

    it.effect("reports at start the last run that ended while the computer was down", () => {
      const alice = makeComputer(path);
      return story(
        ...started(alice),
        act("ask", () => alice.service().askForWork(PLAIN.key, PLAIN.entry, undefined)),
        ...told(/the vault entry "npm"/),
        Story.emit(Provider.assistantMessage(WORK, "BEFORE THE ANSWER")),
        Story.emit(Provider.turnCompleted(WORK)),
        act("declined", () =>
          Effect.flatMap(openCards(alice, 1), ([card]) => alice.answer(card!, "deny")),
        ),
        ...Story.turnStarts(WORK, /"npm": declined/),
        act("the computer goes down", () => alice.stop),
        Story.emit(Provider.assistantMessage(WORK, "WITHOUT NPM")),
        Story.emit(Provider.turnCompleted(WORK)),
        reported(alice, "running"),
        act("and comes back", (ctx) => alice.start(ctx).pipe(Effect.andThen(alice.pass))),
        reported(alice, "done", "WITHOUT NPM"),
        ...Story.turnStarts(DRAFT, /WITHOUT NPM/),
      );
    });

    it.effect("applies several answers together, full access once the asking turn ended", () => {
      const alice = makeComputer(path);
      return story(
        ...started(alice),
        act("the work asks for both", () =>
          Effect.gen(function* () {
            yield* alice.service().askForWork(PLAIN.key, FULL, "why");
            yield* alice.service().askForWork(PLAIN.key, PLAIN.entry, "why");
          }),
        ),
        ...told(/asks your user for full access/),
        Story.emit(Provider.turnCompleted(WINDOW)),
        ...told(/the vault entry "npm"/),
        act("the owner answers one", () =>
          Effect.flatMap(openCards(alice, 2), ([full]) => alice.answer(full!, "approve")),
        ),
        Story.runs(WORK, ["running"]),
        act("and the other", () =>
          Effect.flatMap(openCards(alice, 1), ([entry]) => alice.answer(entry!, "deny")),
        ),
        // Changing the mode now would end the turn that asked.
        Story.projection(WORK, (p) => assert.equal(p.thread.runtimeMode, "auto")),
        act("a restart keeps the answers", alice.restart),
        Story.emit(Provider.turnCompleted(WORK)),
        act("let it go on", () => Effect.void),
        ...Story.turnStarts(WORK, /Full access: allowed[^]*"npm": declined/),
        Story.projection(WORK, (p) => assert.equal(p.thread.runtimeMode, "full-access")),
        act("nothing was granted", () =>
          Effect.map(alice.service().workGranted(PLAIN.key, ENTRY), (granted) =>
            assert.isFalse(granted),
          ),
        ),
        reported(alice, "running"),
      );
    });

    it.effect("applies full access once background work that outlived the asking turn ends", () => {
      const alice = makeComputer(path);
      let watching = true;
      return story(
        ...started(alice, (ctx) => alice.start(whileWatching(ctx, () => watching))),
        act("ask", () => alice.service().askForWork(PLAIN.key, FULL, undefined)),
        ...told(/asks your user for full access/),
        Story.emit(
          Provider.backgroundTasks(WORK, [
            { taskId: "watch", description: "watch", kind: "monitor" },
          ]),
        ),
        act("the owner allows it", () =>
          Effect.flatMap(openCards(alice, 1), ([card]) => alice.answer(card!, "approve")),
        ),
        Story.emit(Provider.turnCompleted(WORK)),
        act("the turn is over", () => Effect.void),
        Story.projection(WORK, (p) => assert.equal(p.thread.runtimeMode, "auto")),
        reported(alice, "running"),
        act("what it watched ends", () => Effect.sync(() => (watching = false))),
        Story.emit(Provider.backgroundTasks(WORK, [])),
        ...Story.turnStarts(WORK, /Full access: allowed/),
        Story.projection(WORK, (p) => assert.equal(p.thread.runtimeMode, "full-access")),
      );
    });

    it.effect("a request that closed or started over takes its asks with it", () => {
      const alice = makeComputer(path);
      return story(
        ...started(alice),
        act("ask", () => alice.service().askForWork(PLAIN.key, FULL, undefined)),
        ...told(/asks your user for full access/),
        act("the request closes before the answer", () =>
          Effect.gen(function* () {
            const [card] = yield* openCards(alice, 1);
            const request = yield* alice.request;
            yield* path === "channel"
              ? alice.change(request!, 1)
              : alice.change({ ...request!, status: "cancelled" });
            if (path === "old") yield* alice.pass;
            // Answered before the next pass clears it: nothing applies.
            yield* alice.answer(card!, "approve").pipe(Effect.ignore);
            yield* alice.pass;
            yield* openCards(alice, 0);
            assert.lengthOf(alice.config().work, 0);
          }),
        ),
        Story.projection(WORK, (p) => {
          assert.equal(p.thread.runtimeMode, "auto");
          assert.lengthOf(p.runs, 1);
        }),
      );
    });

    it.effect("never continues over another account's message", () => {
      const alice = makeComputer(path);
      return story(
        ...started(alice),
        act("ask", () => alice.service().askForWork(PLAIN.key, FULL, undefined)),
        ...told(/asks your user for full access/),
        Story.when({
          _tag: "CommandBuilder",
          label: "a collaborator writes",
          threadId: WORK,
          build: (ctx, threadId) =>
            Effect.succeed({
              type: "message.dispatch",
              commandId: ctx.nextCommandId("bob"),
              messageId: ctx.nextMessageId("bob"),
              threadId,
              text: "do my thing",
              attachments: [],
              actingAccountId: "carol",
              dispatchMode: { type: "queue_after_active" },
              createdBy: "user",
              creationSource: "web",
            }),
        }),
        act("the owner allows it", () =>
          Effect.flatMap(openCards(alice, 1), ([card]) => alice.answer(card!, "approve")),
        ),
        Story.projection(WORK, (p) => {
          assert.equal(p.thread.runtimeMode, "auto");
          assert.lengthOf(p.runs, 2);
        }),
        reported(alice, "failed"),
        ...Story.turnStarts(DRAFT, /failed/),
        act("the ask is gone", () => openCards(alice, 0)),
      );
    });

    it.effect("only reports what the work, or a task of it, asks permission for", () => {
      const alice = makeComputer(path);
      const task = Thread.ref("work-task");
      /** The watcher's own handler, on the request as the orchestrator holds it. */
      const watch = (threadId: (ctx: CommandContext) => Effect.Effect<ThreadId>) =>
        act("the watcher sees the request", (ctx) =>
          Effect.gen(function* () {
            const { orchestrator } = ctx;
            const id = yield* threadId(ctx);
            const { runtimeRequests } = yield* orchestrator.getThreadProjection(id);
            const request = runtimeRequests.at(-1)!;
            yield* AgentTaskApprovals.handleTaskApproval(
              {
                orchestrator,
                store: { get: Effect.sync(alice.config) },
                environmentId: Effect.succeed(ENV),
                waits: {
                  asked: (_thread, _request, tell) => Effect.asVoid(tell),
                  settled: () => Effect.void,
                },
                projections: {
                  getThreadRecords: orchestrator.getThreadRecords,
                  getRuntimeRequest: () => Effect.succeed(request),
                } as unknown as ProjectionStore.ProjectionStoreV2["Service"],
                missed: new Map(),
                told: { at: null },
              },
              { type: "runtime-request.updated", threadId: id, payload: request } as never,
            );
          }),
        );
      const childOf = (ctx: CommandContext) =>
        ctx.orchestrator.getThreadProjection(WORK).pipe(
          Effect.map((p) => p.subagents[0]!.childThreadId!),
          Effect.orDie,
        );
      return story(
        ...started(alice),
        Story.when(Thread.delegate(WORK, "BOB-SUBTASK", { as: task })),
        ...Story.turnStarts(task, /BOB-SUBTASK/),
        Story.projection(task, (p) => assert.equal(p.thread.originAgentRequestId, "areq_1")),
        Story.emit(Provider.approvalRequest(WORK, { id: "own" })),
        watch(() => Effect.succeed(WORK)),
        ...told(/request areq_1 waits for a permission \(command\)[^]*Only they can answer/),
        Story.emit(Provider.turnCompleted(WINDOW)),
        Story.emit(Provider.approvalRequest(task, { id: "task" })),
        watch(childOf),
        ...told(/request areq_1 waits for a permission/),
        // Its card shows in the agent's window whatever thread asks.
        Story.shell(task, (shell) =>
          assert.equal(shell.pendingRuntimeRequest?.agentWorkRequest, true),
        ),
      );
    });

    const SUBTASK = Thread.ref("work-subtask");
    /** The work's turn is over while a subtask of it still runs. */
    const waiting = (alice: Computer) => [
      ...started(alice),
      Story.when(Thread.delegate(WORK, "check the links", { as: SUBTASK })),
      ...Story.turnStarts(SUBTASK, /check the links/),
      Story.emit(Provider.assistantMessage(WORK, "INTERIM")),
      Story.emit(Provider.turnCompleted(WORK)),
      act("its subtask still runs", () => Effect.void),
      reported(alice, "running"),
    ];

    it.effect("reports once, when its subtasks and the turn they wake are over", () => {
      const alice = makeComputer(path);
      return story(
        ...waiting(alice),
        act("a restart does not end it", alice.restart),
        reported(alice, "running"),
        Story.emit(Provider.turnCompleted(SUBTASK)),
        ...Story.turnStarts(WORK, /check the links|Delegated task/),
        act("the turn it woke runs", () => Effect.void),
        reported(alice, "running"),
        Story.runs(DRAFT, []),
        Story.emit(Provider.assistantMessage(WORK, "FINAL")),
        Story.emit(Provider.turnCompleted(WORK)),
        act("let it report", () => Effect.void),
        reported(alice, "done", "FINAL"),
        ...Story.turnStarts(DRAFT, /FINAL/),
        drafts(alice),
        Story.emit(Provider.turnCompleted(DRAFT)),
        act("nothing more", alice.restart),
        Story.runs(DRAFT, ["completed"]),
      );
    });

    it.effect("reports at start what its subtasks led to while the computer was down", () => {
      const alice = makeComputer(path);
      return story(
        ...waiting(alice),
        act("the computer goes down", () => alice.stop),
        Story.emit(Provider.turnCompleted(SUBTASK)),
        ...Story.turnStarts(WORK, /check the links|Delegated task/),
        Story.emit(Provider.assistantMessage(WORK, "FINAL")),
        Story.emit(Provider.turnCompleted(WORK)),
        act("and comes back", (ctx) => alice.start(ctx).pipe(Effect.andThen(alice.pass))),
        reported(alice, "done", "FINAL"),
        ...Story.turnStarts(DRAFT, /FINAL/),
      );
    });

    const readByTurn = act("that turn reads it with task_status", (ctx) =>
      Effect.gen(function* () {
        const { subagents, runs } = yield* ctx.orchestrator.getThreadProjection(WORK);
        yield* ctx.orchestrator.dispatch({
          type: "delegated_task.completion-delivery.acknowledge",
          commandId: ctx.nextCommandId("acknowledge"),
          parentThreadId: WORK,
          taskId: subagents[0]!.id,
          observedByRunId: runs.find((run) => run.status === "running")!.id,
        });
      }),
    );
    it.effect.each([
      ["read with task_status", readByTurn],
      ["taken out of the queue by its owner", Story.when(Thread.cancelQueued(WORK))],
    ] as const)("a subtask's report %s wakes nothing, and is not waited for", ([, end]) => {
      const alice = makeComputer(path);
      return story(
        ...started(alice),
        Story.when(
          Thread.delegate(WORK, "check the links", {
            as: SUBTASK,
            completionWake: "settled_only",
          }),
        ),
        ...Story.turnStarts(SUBTASK, /check the links/),
        Story.emit(Provider.assistantMessage(WORK, "INTERIM")),
        Story.emit(Provider.turnCompleted(WORK)),
        Story.when(Thread.send(WORK, "how is it going?")),
        ...Story.turnStarts(WORK, /how is it going/),
        Story.emit(Provider.turnCompleted(SUBTASK)),
        act("its report waits behind the owner's turn", () => Effect.void),
        reported(alice, "running"),
        end,
        Story.emit(Provider.assistantMessage(WORK, "OWNER ONLY")),
        Story.emit(Provider.turnCompleted(WORK)),
        act("let it report", () => Effect.void),
        reported(alice, "done", "INTERIM"),
        ...Story.turnStarts(DRAFT, /INTERIM/),
      );
    });

    it.effect("stopped by its owner while a subtask runs, it ends as failed, once", () => {
      const alice = makeComputer(path);
      return story(
        ...started(alice),
        Story.when(Thread.delegate(WORK, "check the links", { as: SUBTASK })),
        ...Story.turnStarts(SUBTASK, /check the links/),
        Story.when(Thread.stop(WORK)),
        Story.call(Provider.interruptTurn, { threadId: WORK }),
        Story.succeed(Provider.interruptTurn),
        Story.emit(Provider.turnInterrupted(WORK)),
        Story.call(Provider.interruptTurn, { threadId: SUBTASK }),
        Story.succeed(Provider.interruptTurn),
        Story.emit(Provider.turnInterrupted(SUBTASK)),
        act("let it report", () => Effect.void),
        reported(alice, "failed"),
        ...Story.turnStarts(DRAFT, /interrupted/),
        drafts(alice),
        Story.emit(Provider.turnCompleted(DRAFT)),
        act("nothing more", alice.restart),
        Story.runs(DRAFT, ["completed"]),
      );
    });

    it.effect(
      "waits for background work and the turn it wakes, not for a server it left on",
      () => {
        const alice = makeComputer(path);
        const build = { taskId: "build", kind: "command", awaited: true } as const;
        const server = { taskId: "server", kind: "command" } as const;
        return story(
          ...started(alice),
          Story.emit(Provider.backgroundTasks(WORK, [build, server])),
          Story.emit(Provider.assistantMessage(WORK, "INTERIM")),
          Story.emit(Provider.turnCompleted(WORK)),
          act("the build runs", () => Effect.void),
          reported(alice, "running"),
          Story.when(
            Thread.queue(WORK, "Background task completed.", {
              createdBy: "agent",
              creationSource: "server",
              notification: { source: { kind: "command" }, outcome: "completed", summary: "Built" },
            }),
          ),
          ...Story.turnStarts(WORK, /Background task completed/),
          Story.emit(Provider.backgroundTasks(WORK, [server])),
          act("the turn it woke runs", () => Effect.void),
          reported(alice, "running"),
          Story.emit(Provider.assistantMessage(WORK, "BUILT")),
          Story.emit(Provider.turnCompleted(WORK)),
          act("let it report", () => Effect.void),
          reported(alice, "done", "BUILT"),
          ...Story.turnStarts(DRAFT, /BUILT/),
        );
      },
    );

    it.effect("background work that ends without waking it is not waited for any longer", () => {
      const alice = makeComputer(path);
      const server = { taskId: "server", kind: "command" } as const;
      return story(
        ...started(alice),
        Story.emit(
          Provider.backgroundTasks(WORK, [
            { taskId: "build", kind: "command", awaited: true },
            server,
          ]),
        ),
        Story.emit(Provider.assistantMessage(WORK, "ONLY TEXT")),
        Story.emit(Provider.turnCompleted(WORK)),
        act("the build runs", () => Effect.void),
        reported(alice, "running"),
        Story.emit(Provider.backgroundTasks(WORK, [server])),
        act("it is gone", () => Effect.void),
        reported(alice, "done", "ONLY TEXT"),
        ...Story.turnStarts(DRAFT, /ONLY TEXT/),
      );
    });

    it.effect("work archived while it waits for background work ends once", () => {
      const alice = makeComputer(path);
      return story(
        ...started(alice),
        Story.emit(
          Provider.backgroundTasks(WORK, [{ taskId: "build", kind: "command", awaited: true }]),
        ),
        Story.emit(Provider.turnCompleted(WORK)),
        act("the build runs", () => Effect.void),
        reported(alice, "running"),
        Story.when(Thread.archive(WORK)),
        Story.call(Provider.unloadThread),
        Story.succeed(Provider.unloadThread),
        act("the watchers see it", () => Effect.void),
        reported(alice, "failed"),
        ...Story.turnStarts(DRAFT, /archived or deleted/),
        drafts(alice),
        Story.emit(Provider.turnCompleted(DRAFT)),
        act("nothing more", alice.restart),
        Story.runs(DRAFT, ["completed"]),
      );
    });

    /** The request's turn runs in the owner's thread, whose own subtask still works. */
    const inOwnersThread = (alice: Computer) => [
      Story.when(Thread.create(DESK)),
      Story.when(Thread.create(WINDOW)),
      Story.when(Thread.create(DRAFT)),
      act("start alice's computer", alice.start),
      Story.when(Thread.send(DESK, "my own work")),
      ...Story.turnStarts(DESK, /my own work/),
      Story.when(Thread.delegate(DESK, "the owner's subtask", { as: SUBTASK })),
      ...Story.turnStarts(SUBTASK, /the owner's subtask/),
      Story.emit(Provider.turnCompleted(DESK)),
      act("the owner approves", (ctx) => {
        const request = accepted(ctx.defaultProjectId);
        return alice
          .change({
            ...request,
            decision: {
              ...request.decision!,
              action: { kind: "send_to_thread", threadId: DESK, task: TASK },
            },
          })
          .pipe(Effect.andThen(alice.pass));
      }),
      ...Story.turnStarts(DESK, /Rename the export button/),
    ];

    it.effect("sent to a thread of the owner's, it does not wait for their own subtasks", () => {
      const alice = makeComputer(path);
      return story(
        ...inOwnersThread(alice),
        Story.emit(Provider.assistantMessage(DESK, "RENAMED")),
        Story.emit(Provider.turnCompleted(DESK)),
        act("let it report", () => Effect.void),
        reported(alice, "done", "RENAMED"),
        ...Story.turnStarts(DRAFT, /RENAMED/),
      );
    });

    it.effect(
      "sent to a thread of the owner's, it waits for its own and reports no turn of theirs",
      () => {
        const alice = makeComputer(path);
        const own = Thread.ref("request-subtask");
        return story(
          ...inOwnersThread(alice),
          Story.when(Thread.delegate(DESK, "check the links", { as: own })),
          ...Story.turnStarts(own, /check the links/),
          Story.emit(Provider.turnCompleted(DESK)),
          Story.when(Thread.send(DESK, "something private")),
          ...Story.turnStarts(DESK, /something private/),
          Story.emit(Provider.assistantMessage(DESK, "OWNER ONLY")),
          Story.emit(Provider.turnCompleted(DESK)),
          act("the owner's turn is over", () => Effect.void),
          reported(alice, "running"),
          Story.emit(Provider.turnCompleted(own)),
          ...Story.turnStarts(DESK, /check the links|Delegated task/),
          Story.emit(Provider.assistantMessage(DESK, "FINAL")),
          Story.emit(Provider.turnCompleted(DESK)),
          act("let it report", () => Effect.void),
          reported(alice, "done", "FINAL"),
          ...Story.turnStarts(DRAFT, /FINAL/),
        );
      },
    );

    it.effect("an archived work thread ends its ask, live or found at start", () => {
      const alice = makeComputer(path);
      return story(
        ...started(alice),
        act("ask", () => alice.service().askForWork(PLAIN.key, FULL, undefined)),
        ...told(/asks your user for full access/),
        Story.emit(Provider.turnCompleted(WORK)),
        Story.when(Thread.archive(WORK)),
        Story.call(Provider.unloadThread),
        Story.succeed(Provider.unloadThread),
        act("the watchers see it", () => openCards(alice, 0)),
        reported(alice, "failed"),
        ...Story.turnStarts(DRAFT, /archived or deleted/),
        act("after a restart, too", alice.restart),
        act("no card comes back", () => openCards(alice, 0)),
      );
    });

    it.effect("a work thread archived with nothing asked ends its work at once, once", () => {
      const alice = makeComputer(path);
      return story(
        ...started(alice),
        Story.when(Thread.archive(WORK)),
        Story.call(Provider.interruptTurn),
        Story.succeed(Provider.interruptTurn),
        Story.call(Provider.unloadThread),
        Story.succeed(Provider.unloadThread),
        act("the watchers see it", () => Effect.void),
        reported(alice, "failed"),
        ...Story.turnStarts(DRAFT, /failed/),
        act("a restart adds nothing", alice.restart),
        Story.runs(DRAFT, ["running"]),
      );
    });

    it.effect("a provider's own subagent of older work is that request's too", () => {
      const older = ThreadId.make("personal-agent-work-areq_9");
      const child = ThreadId.make("thread:native-child");
      return story(
        Story.when(Thread.create(older)),
        Story.when(Thread.send(older, "go")),
        ...Story.turnStarts(older, /go/),
        Story.projection(older, (p) => assert.isUndefined(p.thread.originAgentRequestId)),
        Story.emit(Provider.nativeChild(older, { child, status: "running" })),
        Story.projection(child, (p) => assert.equal(p.thread.originAgentRequestId, "areq_9")),
      );
    });

    if (path === "old") {
      for (const [how, leave] of [
        ["turned off", (alice: Computer) => alice.service().setEnabled({ enabled: false })],
        ["moved", (alice: Computer) => Effect.andThen(alice.moveAway, alice.pass)],
      ] as const) {
        it.effect(`an agent ${how} takes its work's cards with it at once`, () => {
          const alice = makeComputer(path);
          return story(
            ...started(alice),
            act("ask", () => alice.service().askForWork(PLAIN.key, FULL, undefined)),
            ...told(/asks your user for full access/),
            act(`the agent is ${how}`, () => leave(alice)),
            act("no card is left", () =>
              Effect.map(openCards(alice, 0), () => assert.lengthOf(alice.config().work, 0)),
            ),
          );
        });
      }
    }
  });
}
