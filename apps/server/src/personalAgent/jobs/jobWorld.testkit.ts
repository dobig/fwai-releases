// fwai: a small computer for the job tests: the real tables, store, reader and service over threads
// that the test moves by hand. Time is the test clock's.
import {
  AuthSessionId,
  CommandId,
  type FwaiConfirmCard,
  type FwaiDelegateJobInput,
  type FwaiJobAction,
  type FwaiJobOperation,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
  type OrchestrationV2ServerCommand,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as FwaiConfirmCards from "../../fwai/confirmCards/FwaiConfirmCards.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../../orchestration-v2/ProjectStore.ts";
import BotJobs from "../../persistence/fwai/Migrations/030_BotJobs.ts";
import * as PersonalAgentService from "../PersonalAgentService.ts";
import { type HaltedOutside, type JobDetail, jobNumber } from "./jobModel.ts";
import * as JobAsks from "./JobAsks.ts";
import * as JobFeed from "./JobFeed.ts";
import * as JobFolders from "./JobFolders.ts";
import type { OutsideFacts } from "./jobFacts.ts";
import * as JobOutside from "./JobOutside.ts";
import * as JobReader from "./JobReader.ts";
import * as JobService from "./JobService.ts";
import * as JobStore from "./JobStore.ts";
import { handleJobEvent, minuteRound } from "./JobWatcher.ts";

/** Where the user acts on the list. */
export const CLIENT = AuthSessionId.make("session-1095");
export const WINDOW = ThreadId.make("personal-agent-00000000-0000-4000-8000-000000001085");

interface FakeThread {
  readonly id: ThreadId;
  readonly parent: ThreadId | null;
  title?: string;
  /** Its own worktree; null for the project's folder, which all of them share. */
  worktree: string | null;
  /** The thread it is a copy of. */
  copyOf: ThreadId | null;
  /** Deleted by the user: its record is still there. */
  deleted: boolean;
  /** What else its record says, such as who it is shared with. */
  about: Record<string, unknown>;
  readonly runs: Array<OrchestrationV2Run>;
  readonly messages: Array<Record<string, unknown>>;
  readonly requests: Array<Record<string, unknown>>;
  readonly items: Array<Record<string, unknown>>;
  readonly subagents: Array<Record<string, unknown>>;
  readonly checkpoints: Array<Record<string, unknown>>;
  /** What was merged into it from elsewhere. */
  readonly transfers: Array<Record<string, unknown>>;
  pullRequests: Array<Record<string, unknown>>;
}

const only = <A>(
  values: ReadonlyArray<A>,
  wanted: ReadonlyArray<unknown> | undefined,
  of: (a: A) => unknown,
) => (wanted === undefined ? values : values.filter((value) => wanted.includes(of(value))));

interface RealStore {
  readonly database: SqlClient.SqlClient;
  readonly projections: ProjectionStore.ProjectionStoreV2["Service"];
}

/** With `real`, the jobs read the server's own store, which the test fills with events. */
export const makeJobWorldOn = Effect.fnUntraced(function* (real?: RealStore) {
  const threads = new Map<string, FakeThread>();
  /** The threads whose records were read, in turn. */
  const reads: Array<string> = [];
  const sent: Array<OrchestrationV2ServerCommand> = [];
  const cards: Array<FwaiConfirmCard> = [];
  const cardEnds = new Map<string, FwaiConfirmCards.ConfirmCardEnd>();
  let sequence = 0;
  const thread = (id: ThreadId, parent: ThreadId | null = null) => {
    const known = threads.get(id);
    if (known !== undefined) return known;
    const added: FakeThread = {
      id,
      parent,
      worktree: null,
      copyOf: null,
      deleted: false,
      about: {},
      runs: [],
      messages: [],
      requests: [],
      items: [],
      subagents: [],
      checkpoints: [],
      transfers: [],
      pullRequests: [],
    };
    threads.set(id, added);
    return added;
  };
  thread(WINDOW);

  const shell = (entry: FakeThread) => ({
    ...entry.about,
    pendingRuntimeRequest:
      [...entry.requests, ...entry.items].find(
        (asks) => asks.status === "pending" || asks.secretStatus === "pending",
      ) ?? null,
    id: entry.id,
    title: entry.title ?? String(entry.id),
    projectId: "project",
    providerInstanceId: "claudeAgent",
    worktreePath: entry.worktree,
    deletedAt: null,
    pullRequests: entry.pullRequests,
    lineage: {
      parentThreadId: entry.copyOf ?? entry.parent,
      relationshipToParent:
        entry.copyOf !== null ? "fork" : entry.parent === null ? null : "subagent",
    },
    runtimeMode: "auto",
  });
  const fakeStore = {
    getShellSnapshot: () =>
      Effect.sync(() => ({
        threads: [...threads.values()].filter((entry) => !entry.deleted).map(shell),
      })),
    findThread: (id: string) =>
      Effect.sync(() => {
        const entry = threads.get(id);
        return entry === undefined ? null : shell(entry);
      }),
    getThreadShell: (id: string) =>
      Effect.sync(() => {
        const entry = threads.get(id);
        return entry === undefined || entry.deleted ? null : shell(entry);
      }),
    getThreadRecords: (
      id: string,
      _fields: ReadonlyArray<string>,
      filter: ProjectionStore.ProjectionRecordFilter = {},
    ) =>
      Effect.gen(function* () {
        reads.push(id);
        const entry = threads.get(id);
        if (entry === undefined) {
          return yield* new ProjectionStore.ProjectionStoreThreadNotFoundError({
            threadId: ThreadId.make(id),
          });
        }
        const runs = only(
          only(entry.runs, filter.runIds, (run) => run.id),
          filter.runStatuses,
          (run) => run.status,
        );
        const latest = entry.runs.at(-1);
        return {
          thread: shell(entry),
          runs:
            filter.latestRunLimit !== undefined && latest !== undefined && !runs.includes(latest)
              ? [...runs, latest]
              : runs,
          messages: only(
            only(
              only(entry.messages, filter.messageRoles, (message) => message.role),
              filter.messageRunIds,
              (message) => message.runId,
            ),
            filter.messageIds,
            (message) => message.id,
          ).slice(-(filter.recentMessageLimit ?? 0)),
          runtimeRequests: only(
            entry.requests,
            filter.runtimeRequestStatuses,
            (request) => request.status,
          ),
          turnItems: only(
            only(
              only(entry.items, filter.turnItemTypes, (item) => item.type),
              filter.turnItemRunIds,
              (item) => item.runId,
            ),
            filter.turnItemRequestIds,
            (item) => item.requestId,
          ),
          subagents: only(
            only(entry.subagents, filter.subagentIds, (task) => task.id),
            filter.subagentChildThreadIds,
            (task) => task.childThreadId,
          ),
          checkpoints: only(entry.checkpoints, filter.checkpointIds, (point) => point.id),
          nodes: [],
          contextTransfers: entry.transfers,
        };
      }),
    getRun: (id: string, runId: string) =>
      Effect.sync(() => threads.get(id)?.runs.find((run) => run.id === runId)),
    getRuntimeRequest: (id: string, requestId: string) =>
      Effect.sync(() => threads.get(id)?.requests.find((request) => request.id === requestId)),
  } as unknown as ProjectionStore.ProjectionStoreV2["Service"];

  const projections = real?.projections ?? fakeStore;

  const outside = {
    stopped: [] as Array<number>,
    fails: [] as Array<string>,
    /** What a stop calls off, what was put back, and what cannot be. */
    halted: [] as Array<HaltedOutside>,
    restored: [] as Array<HaltedOutside>,
    lost: [] as Array<string>,
    facts: [] as Array<OutsideFacts>,
    reads: 0,
    offline: false,
  };
  /** What is in the owner's folder, and the jobs whose folders were given back. */
  const folder = {
    there: true,
    tree: "tree-1",
    released: [] as Array<number>,
    /** What is on its main branch; null when it is in no repository. */
    merged: [] as ReadonlyArray<string> | null,
  };
  /** Set to stand for a run the server will carry on after a restart. */
  const restarting = new Set<string>();

  const database =
    real?.database ??
    Context.get(
      yield* Layer.build(NodeSqliteClient.layer({ filename: ":memory:" })),
      SqlClient.SqlClient,
    );
  yield* BotJobs.pipe(Effect.provideService(SqlClient.SqlClient, database));

  const now = Clock.currentTimeMillis.pipe(Effect.map((millis) => DateTime.makeUnsafe(millis)));
  const event = (type: string, threadId: ThreadId, payload: unknown) =>
    ({ type, threadId, payload }) as unknown as OrchestrationV2DomainEvent;

  let jobs: JobService.JobService["Service"];
  let store: JobStore.JobStore["Service"];
  let feed: JobFeed.JobFeed["Service"];
  let asks: JobAsks.JobAsks["Service"];
  let server: Scope.Closeable | undefined;
  /** Off, events are lost: only the rounds can find out. */
  let listening = true;
  /** Events of a command the service itself sent come once it is through, as on the real stream. */
  let holding = false;
  const held: Array<OrchestrationV2DomainEvent> = [];
  const handled = (what: OrchestrationV2DomainEvent) =>
    Effect.andThen(handleJobEvent(jobs, what), Effect.orDie(asks.handle(what)));
  const tell = (what: OrchestrationV2DomainEvent): Effect.Effect<void> =>
    Effect.suspend(() => {
      if (!listening) return Effect.void;
      if (!holding) return handled(what);
      held.push(what);
      return Effect.void;
    });
  const flush = Effect.suspend(() => Effect.forEach(held.splice(0), handled, { discard: true }));

  const startRun = Effect.fnUntraced(function* (
    threadId: ThreadId,
    message: { readonly text: string } & Record<string, unknown>,
    waitsForTurn = false,
  ) {
    const entry = thread(threadId);
    const at = yield* now;
    const waits = waitsForTurn && entry.runs.some((run) => run.status === "running");
    const ordinal = entry.runs.length + 1;
    const id = IdAllocator.derive.run({ threadId, ordinal });
    const messageId = message.id ?? `message:${(sequence += 1)}`;
    const run = {
      id,
      threadId,
      ordinal,
      status: waits ? "queued" : "running",
      userMessageId: messageId,
      requestedAt: at,
      startedAt: waits ? null : at,
      completedAt: null,
      checkpointId: null,
      ...(world.runsFor === undefined ? {} : { actingAccountId: world.runsFor }),
    } as unknown as OrchestrationV2Run;
    const stored = {
      role: "user",
      createdBy: "user",
      createdAt: at,
      threadId,
      runId: id,
      ...message,
      id: messageId,
    };
    entry.runs.push(run);
    entry.messages.push(stored);
    yield* tell(event("message.updated", threadId, stored));
    yield* tell(event("run.created", threadId, run));
    return id;
  });

  const settle = Effect.fnUntraced(function* (threadId: ThreadId, id: string, answers: unknown) {
    const entry = thread(threadId);
    const index = entry.requests.findIndex((request) => request.id === id);
    const request = { ...entry.requests[index]!, status: "resolved", answers };
    entry.requests[index] = request;
    yield* tell(event("runtime-request.updated", threadId, request));
  });

  const world = {
    sent,
    outside,
    folder,
    restarting,
    threads,
    reads,
    startRun,
    jobs: () => jobs,
    store: () => store,
    feed: () => feed,
    asks: () => asks,
    projections,
    /** Tool calls held for the owner. */
    cards,
    cardEnds,
    /** An event of the server's own, once its threads were moved by hand. */
    tell: (type: string, threadId: ThreadId, payload: unknown = {}) =>
      tell(event(type, threadId, payload)),
    /** Set, an answer the service sends settles its request, as the orchestrator does. */
    settlesRequests: false,
    /** Set, every command the service sends fails, as when the server ends right before it. */
    refuses: false,
    /** The account a new run acts for, when it is not the user's. */
    runsFor: undefined as string | undefined,
    /** What the user does in the list; every call is an operation of its own unless it is named. */
    act: (job: string, action: FwaiJobAction, operationId = `op-${(sequence += 1)}`) =>
      Effect.suspend(() => feed.apply({ operationId, job, action }, CLIENT)),
    listen: (on: boolean) => {
      listening = on;
    },
    /** The server ends, and another starts on the same tables. */
    restart: Effect.gen(function* () {
      if (server !== undefined)
        yield* Scope.close(server, { _tag: "Success", value: undefined } as never);
      server = yield* Scope.make();
      const built = yield* Layer.buildWithScope(
        Layer.merge(JobFeed.layer, JobAsks.layer).pipe(
          Layer.provideMerge(JobService.layer),
          Layer.provideMerge(JobReader.layer),
          Layer.provideMerge(JobStore.layer),
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(SqlClient.SqlClient, database),
              Layer.succeed(ProjectionStore.ProjectionStoreV2, projections),
              Layer.succeed(ProjectStore.ProjectStoreV2, {
                get: () => Effect.succeedSome({ title: "店铺网站" }),
              } as unknown as ProjectStore.ProjectStoreV2["Service"]),
              Layer.succeed(Orchestrator.OrchestratorV2, {
                dispatch: (command: OrchestrationV2ServerCommand) =>
                  Effect.gen(function* () {
                    if (world.refuses) return yield* Effect.die("refused");
                    sent.push(command);
                    holding = true;
                    if (command.type === "runtime-request.respond" && world.settlesRequests) {
                      yield* settle(command.threadId, command.requestId, command.answers);
                    }
                    if (command.type === "message.dispatch") {
                      const { messageId, text, notification, createdBy } = command;
                      yield* startRun(
                        command.threadId,
                        { id: messageId, text, notification, createdBy },
                        command.threadId !== WINDOW,
                      );
                    }
                    holding = false;
                  }),
                restartContinuationPending: (run: OrchestrationV2Run) =>
                  Effect.sync(() => restarting.has(run.id)),
              } as unknown as Orchestrator.OrchestratorV2["Service"]),
              Layer.succeed(PersonalAgentService.PersonalAgentService, {
                currentWindow: Effect.succeed(WINDOW),
                mayApproveTask: () => Effect.succeed(false),
                openedThread: () => Effect.undefined,
              } as unknown as PersonalAgentService.PersonalAgentService["Service"]),
              Layer.succeed(FwaiConfirmCards.FwaiConfirmCards, {
                pending: Effect.sync(() => [...cards]),
                endOf: (cardId: string) => Effect.sync(() => cardEnds.get(cardId) ?? null),
              } as unknown as FwaiConfirmCards.FwaiConfirmCards["Service"]),
              Layer.succeed(JobOutside.JobOutside, {
                stop: (detail: JobDetail) =>
                  Effect.sync(() => {
                    outside.stopped.push(detail.job.id);
                    return { going: outside.fails, halted: outside.halted };
                  }),
                restore: (_detail: JobDetail, halted: ReadonlyArray<HaltedOutside>) =>
                  Effect.sync(() => {
                    outside.restored.push(...halted);
                    return outside.lost;
                  }),
                read: () =>
                  Effect.sync(() => {
                    outside.reads += 1;
                    return {
                      facts: outside.offline ? [] : outside.facts,
                      failed: outside.offline,
                    };
                  }),
              }),
              Layer.succeed(JobFolders.JobFolders, {
                made: (_threadId, { edited, files }) =>
                  Effect.succeed(
                    [...new Set([...edited, ...files])].map((file) => {
                      const path = file.startsWith("/work/") ? file : `/work/${file}`;
                      return { path, known: [path] };
                    }),
                  ),
                keeps: () => Effect.succeed(true),
                merged: (_detail: JobDetail, commits: ReadonlyArray<string>) =>
                  Effect.sync((): JobFolders.MergedCommits =>
                    folder.merged === null
                      ? { kind: "none" }
                      : {
                          kind: "read",
                          branch: "main",
                          commits: commits.filter((commit) => folder.merged!.includes(commit)),
                        },
                  ),
                tree: () => Effect.sync(() => folder.tree),
                takesMessages: () => Effect.sync(() => folder.there),
                release: (detail: JobDetail) =>
                  Effect.sync(() => void folder.released.push(detail.job.id)),
              }),
            ),
          ),
        ),
        server,
      );
      jobs = Context.get(built, JobService.JobService);
      store = Context.get(built, JobStore.JobStore);
      feed = Context.get(built, JobFeed.JobFeed);
      asks = Context.get(built, JobAsks.JobAsks);
      yield* jobs.reconcileOpen;
      yield* asks.start;
    }),
    /** `delegate_task` of the window or a job's thread; `sent: false` ends the server before it. */
    delegate: Effect.fnUntraced(function* (
      from: ThreadId,
      title: string,
      job?: FwaiDelegateJobInput,
      options: { readonly sent?: boolean; readonly task?: string } = {},
    ) {
      const commandId = CommandId.make(`delegate-${(sequence += 1)}`);
      const prepared = yield* jobs.prepareDelegation({
        callerThreadId: from,
        window: from === WINDOW,
        commandId,
        title,
        job:
          job?.name === undefined || job.covers !== undefined
            ? job
            : { ...job, covers: [job.name] },
        task: options.task,
      });
      const child = IdAllocator.derive.delegatedTaskThread({ commandId });
      if (options.sent === false) return { child, prepared, commandId };
      thread(child, from);
      const at = yield* now;
      thread(from).subagents.push({
        id: IdAllocator.derive.delegatedTaskNode({ commandId }),
        threadId: from,
        runId: thread(from).runs.at(-1)?.id ?? null,
        origin: "app_owned",
        childThreadId: child,
        title,
        status: "running",
        startedAt: at,
      });
      yield* startRun(child, {
        text: prepared?.brief(title) ?? title,
        createdBy: "agent",
        senderThreadId: from,
      });
      return { child, prepared, commandId };
    }),
    /** The running run of the thread edits a file with its own tool. */
    edits: (threadId: ThreadId, path: string) =>
      Effect.sync(() => {
        const entry = thread(threadId);
        entry.items.push({
          type: "file_change",
          runId: entry.runs.at(-1)!.id,
          fileName: `/work/${path}`,
        });
      }),
    /** Ends the thread's running run, with what it last wrote. */
    end: Effect.fnUntraced(function* (
      threadId: ThreadId,
      status: "completed" | "failed" | "interrupted" = "completed",
      reply = "done",
      wrote: ReadonlyArray<string> = [],
    ) {
      const entry = thread(threadId);
      const index = entry.runs.findLastIndex((run) => run.status === "running");
      const checkpointId = `checkpoint:${(sequence += 1)}`;
      entry.checkpoints.push({
        id: checkpointId,
        files: wrote.map((path) => ({ path, deletions: 0 })),
      });
      const run = {
        ...entry.runs[index]!,
        status,
        completedAt: yield* now,
        checkpointId,
      } as unknown as OrchestrationV2Run;
      entry.runs[index] = run;
      entry.messages.push({
        id: `reply:${(sequence += 1)}`,
        role: "assistant",
        createdAt: run.completedAt,
        runId: run.id,
        threadId,
        text: reply,
        streaming: false,
      });
      yield* tell(event("run.updated", threadId, run));
      const next = entry.runs.findIndex((one) => one.status === "queued");
      if (next !== -1) {
        const started = { ...entry.runs[next]!, status: "running", startedAt: yield* now };
        entry.runs[next] = started as unknown as OrchestrationV2Run;
        yield* tell(event("run.updated", threadId, entry.runs[next]));
      }
      return run;
    }),
    /** The checkpoint of the thread's last run, taken after that ended. */
    captured: Effect.fnUntraced(function* (threadId: ThreadId, wrote: ReadonlyArray<string>) {
      const { runs, checkpoints } = thread(threadId);
      const checkpointId = `checkpoint:${(sequence += 1)}`;
      checkpoints.push({
        id: checkpointId,
        files: wrote.map((path) => ({ path, deletions: 0 })),
      });
      const run = { ...runs.at(-1)!, checkpointId } as unknown as OrchestrationV2Run;
      runs[runs.length - 1] = run;
      yield* tell(event("run.updated", threadId, run));
    }),
    /** A report of a finished task wakes the window, as the orchestrator's does. */
    report: (task: ThreadId) =>
      startRun(WINDOW, {
        text: "a task ended",
        createdBy: "agent",
        delegatedCompletion: {
          taskIds: thread(WINDOW)
            .subagents.filter((entry) => entry.childThreadId === task)
            .map((entry) => entry.id),
        },
      }),
    /** The user deletes the thread. */
    remove: (threadId: ThreadId) =>
      Effect.suspend(() => {
        thread(threadId).deleted = true;
        return tell(event("thread.deleted", threadId, {}));
      }),
    ask: Effect.fnUntraced(function* (
      threadId: ThreadId,
      id: string,
      question: string | ReadonlyArray<string>,
      options: ReadonlyArray<string> = ["A", "B"],
    ) {
      const at = yield* now;
      const entry = thread(threadId);
      const request = { id, kind: "user_input", status: "pending", createdAt: at, nodeId: id };
      entry.items.push({
        type: "user_input_request",
        requestId: id,
        questions: [question].flat().map((text) => ({
          question: text,
          options: options.map((label) => ({ label })),
        })),
      });
      entry.requests.push(request);
      yield* tell(event("runtime-request.updated", threadId, request));
    }),
    answer: (threadId: ThreadId, id: string, answer: string) => settle(threadId, id, { q: answer }),
    pullRequest: Effect.fnUntraced(function* (
      threadId: ThreadId,
      number: number,
      state: "open" | "merged" | "closed",
      checksState: "passing" | "failing" = "passing",
    ) {
      const at = DateTime.formatIso(yield* now);
      const entry = thread(threadId);
      entry.pullRequests = [
        ...entry.pullRequests.filter((link) => link.number !== number),
        {
          host: "github.com",
          repository: "shop/web",
          number,
          url: `https://github.com/shop/web/pull/${number}`,
          source: "created",
          snapshot: {
            title: `PR ${number}`,
            state,
            checksState,
            mergedAt: state === "merged" ? at : null,
          },
        },
      ];
      yield* tell(event("thread.pull-request-synced", threadId, {}));
    }),
    /** `fwai_job` in a run of the window that answers `said`, or none of the user's. */
    apply: Effect.fnUntraced(function* (
      ops: ReadonlyArray<FwaiJobOperation>,
      options: { readonly answers?: boolean } = {},
    ) {
      const run = thread(WINDOW).runs.at(-1);
      return yield* jobs.apply(ops, {
        runId: run?.id ?? RunId.make("run:none"),
        answersUser: options.answers ?? true,
      });
    }),
    says: (text: string, threadId: ThreadId = WINDOW) => startRun(threadId, { text }),
    job: (id: string) =>
      Effect.map(jobs_(), (service) => service.get(jobNumber(id))).pipe(
        Effect.flatten,
        Effect.map((detail) => detail!),
      ),
    /** The rounds, a minute apart. */
    pass: Effect.fnUntraced(function* (minutes: number) {
      for (let minute = 0; minute < minutes; minute++) {
        yield* TestClock.adjust(Duration.minutes(1));
        yield* minuteRound(jobs).pipe(Effect.orDie);
        yield* flush;
        if ((minute + 1) % 15 === 0) yield* jobs.checkOutside;
        if ((minute + 1) % 60 === 0) {
          yield* jobs.checkWaiting;
          yield* jobs.releaseIdle;
        }
      }
    }),
    /** The jobs the next round will look at. */
    minuteIds: Effect.flatMap(Clock.currentTimeMillis, (at) => store.minuteIds(at)),
    wakes: () => sent.filter((command) => command.type === "message.dispatch").length,
  };
  function jobs_() {
    return Effect.sync(() => jobs);
  }
  yield* world.restart;
  return world;
});

export const makeJobWorld = makeJobWorldOn();
