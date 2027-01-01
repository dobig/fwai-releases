// fwai: fwai Bot's jobs over the real orchestrator: the ids a job is written down with before its
// delegation exists are the ones the delegation gets, and its events alone keep the job true.
import { assert, describe, it } from "@effect/vitest";
import { ProjectId, RuntimeRequestId, ThreadId } from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { visibleThreadPullRequests } from "@t3tools/shared/threadPullRequests";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";

import { StepFailed } from "../../../testkit/story/Report.ts";
import { Provider, Story, Thread } from "../../../testkit/story/Story.ts";
import type { CommandBuilder, CommandContext } from "../../../testkit/story/ThreadCommands.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../../orchestration-v2/ProjectStore.ts";
import BotJobs from "../../persistence/fwai/Migrations/030_BotJobs.ts";
import * as PersonalAgentService from "../PersonalAgentService.ts";
import { itemsOf, type JobDetail } from "./jobModel.ts";
import * as JobFolders from "./JobFolders.ts";
import { unlinkWindow } from "./JobLive.ts";
import * as JobOutside from "./JobOutside.ts";
import * as JobReader from "./JobReader.ts";
import * as JobService from "./JobService.ts";
import * as JobStore from "./JobStore.ts";
import * as JobWatcher from "./JobWatcher.ts";
import { jobsGoLive } from "./jobsLive.ts";

const WINDOW = ThreadId.make("personal-agent-00000000-0000-4000-8000-000000001085");
const DESK = ThreadId.make("thread:desk");
const OWNER = Thread.ref("job-owner");

/** What the jobs read, from the story's orchestrator. */
const records = (orchestrator: CommandContext["orchestrator"]) => {
  const projection = (threadId: ThreadId) => orchestrator.getThreadProjection(threadId);
  return {
    getThreadShell: orchestrator.getThreadShell,
    getThreadRecords: orchestrator.getThreadRecords,
    getRuntimeRequest: (threadId: ThreadId, id: string) =>
      Effect.map(projection(threadId), (p) => p.runtimeRequests.find((entry) => entry.id === id)),
    getRun: (threadId: ThreadId, id: string) =>
      Effect.map(projection(threadId), (p) => p.runs.find((run) => run.id === id)),
  } as unknown as ProjectionStore.ProjectionStoreV2["Service"];
};

const makeJobs = () => {
  let jobs: JobService.JobService["Service"] | undefined;
  const start = Effect.fnUntraced(function* ({ orchestrator }: CommandContext) {
    const scope = yield* Scope.make();
    const context = yield* Layer.buildWithScope(
      JobWatcher.layer.pipe(
        Layer.provideMerge(JobService.layer),
        Layer.provide(JobReader.layer),
        Layer.provide(JobStore.layer),
        Layer.provide(Layer.effectDiscard(BotJobs)),
        Layer.provide(
          Layer.mergeAll(
            NodeSqliteClient.layer({ filename: ":memory:" }),
            Layer.succeed(Orchestrator.OrchestratorV2, orchestrator),
            Layer.succeed(ProjectionStore.ProjectionStoreV2, records(orchestrator)),
            // Nothing here closes a job, waits outside or reviews code.
            Layer.succeed(JobOutside.JobOutside, {} as JobOutside.JobOutside["Service"]),
            Layer.succeed(JobFolders.JobFolders, {
              made: () => Effect.succeed([]),
              takesMessages: () => Effect.succeed(true),
            } as unknown as JobFolders.JobFolders["Service"]),
            Layer.succeed(PersonalAgentService.PersonalAgentService, {
              currentWindow: Effect.succeed(WINDOW),
              mayApproveTask: () => Effect.succeed(false),
              openedThread: () => Effect.undefined,
            } as unknown as PersonalAgentService.PersonalAgentService["Service"]),
          ),
        ),
      ),
      scope,
    ).pipe(Effect.orDie);
    jobs = Context.get(context, JobService.JobService);
  });
  return { start, jobs: () => jobs! };
};
type Jobs = ReturnType<typeof makeJobs>;

/** Runs `effect` as a step, then lets the watcher finish what it started. */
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

/** `delegate_task` with a job: written down with the command's id, then sent under it. */
const delegate = (world: Jobs, job: string): CommandBuilder => {
  const sent = Thread.delegate(WINDOW, "fix the checkout", { as: OWNER });
  return {
    ...sent,
    build: (ctx: CommandContext, threadId: ThreadId) =>
      sent.build(ctx, threadId, threadId).pipe(
        Effect.tap((command) =>
          world
            .jobs()
            .prepareDelegation({
              callerThreadId: threadId,
              window: true,
              commandId: command.commandId,
              title: job,
              job: { name: job, result: job, covers: [job] },
            })
            .pipe(Effect.mapError((cause) => new StepFailed({ message: String(cause) }))),
        ),
      ),
  } as CommandBuilder;
};

describe("fwai Bot's window", () => {
  const PROJECT = ProjectId.make("project:shop");
  const ROOT = "/work/shop";
  const pull = (number: number) => ({
    projectId: PROJECT,
    repository: "shop/web",
    number,
    url: `https://github.com/shop/web/pull/${number}`,
  });
  const story = Story.make({
    name: "fwai-bot-window-links",
    fwaiProjects: [{ projectId: PROJECT, workspaceRoot: ROOT }],
  });
  const onBranch = (threadId: ThreadId): CommandBuilder => {
    const created = Thread.create(threadId, { branch: "feat/old" });
    return {
      ...created,
      build: (ctx: CommandContext, id: ThreadId) =>
        Effect.map(created.build(ctx, id, id), (command) => ({ ...command, projectId: PROJECT })),
    } as CommandBuilder;
  };
  const unlink = ({ orchestrator }: CommandContext) =>
    unlinkWindow().pipe(
      Effect.provideService(Orchestrator.OrchestratorV2, orchestrator),
      Effect.provideService(ProjectionStore.ProjectionStoreV2, records(orchestrator)),
      Effect.provideService(PersonalAgentService.PersonalAgentService, {
        currentWindow: Effect.succeed(WINDOW),
      } as unknown as PersonalAgentService.PersonalAgentService["Service"]),
      Effect.provideService(ProjectStore.ProjectStoreV2, {
        get: () => Effect.succeedSome({ workspaceRoot: ROOT }),
      } as unknown as ProjectStore.ProjectStoreV2["Service"]),
    );
  const shellOf = ({ orchestrator }: CommandContext, threadId: ThreadId) =>
    Effect.map(orchestrator.getThreadShell(threadId), (shell) => shell!);
  const linked = (threadId: ThreadId) =>
    act("it has a branch, its pull request and another one from before", (ctx) =>
      Effect.gen(function* () {
        const { orchestrator } = ctx;
        yield* orchestrator.dispatch({
          type: "thread.pull-request.sync",
          commandId: ctx.nextCommandId("sync"),
          threadId,
          projectId: PROJECT,
          snapshotSequence: 0,
          expected: {
            workspaceRoot: ROOT,
            branch: "feat/old",
            worktreePath: null,
            linkedPullRequest: null,
            branchPullRequest: null,
          },
          branchPullRequest: pull(7),
        });
        yield* orchestrator.dispatch({
          type: "thread.pull-request.link",
          commandId: ctx.nextCommandId("link"),
          threadId,
          host: "github.com",
          repository: "shop/web",
          number: 8,
          url: pull(8).url,
          source: "agent",
        });
        const shell = yield* shellOf(ctx, threadId);
        assert.equal(shell.branchPullRequest?.number, 7);
        assert.lengthOf(shell.pullRequests ?? [], 1);
      }),
    );

  it.effect("loses the branch and pull requests it had, and only it does", () =>
    story(
      Story.when(onBranch(DESK)),
      Story.when(onBranch(WINDOW)),
      linked(DESK),
      linked(WINDOW),
      act("jobs go live", (ctx) => Effect.andThen(unlink(ctx), unlink(ctx))),
      act("nothing hangs on the window", (ctx) =>
        Effect.gen(function* () {
          const window = yield* shellOf(ctx, WINDOW);
          assert.isNull(window.branch);
          assert.isNull(window.branchPullRequest ?? null);
          assert.isNull(window.linkedPullRequest ?? null);
          assert.isEmpty(visibleThreadPullRequests(window.pullRequests ?? []));
          const desk = yield* shellOf(ctx, DESK);
          assert.equal(desk.branch, "feat/old");
          assert.equal(desk.branchPullRequest?.number, 7);
        }),
      ),
    ),
  );
});

describe("fwai Bot's jobs", () => {
  const story = Story.make({ name: "fwai-bot-jobs" });
  const see = (world: Jobs, label: string, check: (job: JobDetail) => void) =>
    act(label, () => Effect.map(world.jobs().get(1), (job) => check(job!)));

  it.effect("follow their owner from the delegation to its report and the next message", () => {
    const world = makeJobs();
    return story(
      Story.when(Thread.create(DESK)),
      Story.when(Thread.create(WINDOW, { title: "fwai Bot" })),
      act("the jobs start", world.start),
      Story.when(Thread.send(WINDOW, "the checkout is slow")),
      Story.turnStarts(WINDOW, /checkout is slow/),
      Story.when(delegate(world, "Faster checkout")),
      Story.turnStarts(OWNER, /fix the checkout/),
      see(world, "it runs", ({ job, runs }) => {
        assert.equal(job.state, "running");
        assert.isFalse(job.unfiled);
        assert.deepEqual(
          runs.map(({ role, status }) => [role, status]),
          [["owner", "running"]],
        );
      }),
      act("no second job was found for the same task", () =>
        Effect.map(world.jobs().get(2), (job) => assert.isNull(job)),
      ),
      Story.emit(Provider.turnCompleted(WINDOW)),
      Story.when(Thread.steer(OWNER, "mind the phone too")),
      Story.call(Provider.steerTurn, { threadId: OWNER }),
      Story.succeed(Provider.steerTurn),
      see(world, "what the user wrote to the owner counts", (detail) => {
        assert.deepEqual(
          itemsOf(detail, "note").map(({ body }) => [body.text, body.by]),
          [["mind the phone too", "user"]],
        );
        assert.lengthOf(detail.runs, 1);
      }),
      Story.emit(Provider.assistantMessage(OWNER, "It was the index.")),
      Story.emit(Provider.turnCompleted(OWNER)),
      Story.turnStarts(WINDOW, /It was the index/),
      see(world, "its end is the Bot's to judge", ({ job, runs }) => {
        assert.equal(runs[0]?.status, "ok");
        assert.equal(runs[0]?.result, "It was the index.");
        assert.isDefined(job.body.turnSince);
      }),
      Story.emit(Provider.turnCompleted(WINDOW)),
      Story.when(
        Thread.send(OWNER, "go on", {
          createdBy: "agent",
          creationSource: "mcp",
          senderThreadId: WINDOW,
        }),
      ),
      Story.turnStarts(OWNER, /go on/),
      see(world, "a follow-up is its next run", ({ job, runs }) => {
        assert.equal(job.state, "running");
        assert.deepEqual(
          runs.map(({ attempt, status }) => [attempt, status]),
          [
            [1, "ok"],
            [2, "running"],
          ],
        );
      }),
    );
  });

  it.effect("show the card of a question the window left out, under its own last words", () => {
    const world = makeJobs();
    const ask = {
      op: "ask" as const,
      text: "标语用哪一句？",
      options: ["随手一拎", "装得下日常"],
    };
    return story(
      Story.when(Thread.create(DESK)),
      Story.when(Thread.create(WINDOW, { title: "fwai Bot" })),
      act("the jobs start", world.start),
      ...["有空再点", null].flatMap((words) => [
        Story.when(Thread.send(WINDOW, "give me two slogans")),
        Story.turnStarts(WINDOW, /two slogans/),
        act("it registers what it asks", ({ orchestrator }) =>
          Effect.flatMap(orchestrator.getThreadProjection(WINDOW), ({ runs }) =>
            world.jobs().apply([ask], { runId: runs.at(-1)!.id, answersUser: true }),
          ),
        ),
        ...(words === null ? [] : [Story.emit(Provider.assistantMessage(WINDOW, words))]),
        Story.emit(Provider.turnCompleted(WINDOW)),
        act("and the card is there", ({ orchestrator }) =>
          Effect.map(orchestrator.getThreadProjection(WINDOW), ({ messages, runs, turnItems }) => {
            const runId = runs.at(-1)!.id;
            const said = turnItems.filter(
              (item) => item.type === "assistant_message" && item.runId === runId,
            );
            assert.lengthOf(said, 1);
            const [item] = said;
            const text = item?.type === "assistant_message" ? item.text : "";
            assert.include(text, "- 随手一拎");
            assert.equal(text.startsWith("有空再点\n\n"), words !== null);
            const message = messages.findLast(({ role }) => role === "assistant");
            assert.equal(message?.text, text);
          }),
        ),
      ]),
    );
  });

  it.effect("give an owner what the user typed on its card with the rule for judging it", () => {
    const world = makeJobs();
    const off = jobsGoLive();
    const asked = (id: string) => [
      Story.emit(Provider.userInputRequest(OWNER, { id })),
      Story.emit(
        Provider.turnItem(OWNER, {
          id: `item:${id}`,
          type: "user_input_request",
          status: "waiting",
          requestId: RuntimeRequestId.make(id),
          questions: [
            {
              id: "merge",
              header: "Merge",
              question: "Merge it?",
              options: [{ label: "Merge", description: "Merge" }],
            },
          ],
        }),
      ),
    ];
    const answers = (id: string, answer: string, createdBy: "user" | "agent" = "user") =>
      Story.when({
        _tag: "CommandBuilder",
        label: `${createdBy} answers ${id}`,
        threadId: OWNER,
        build: (ctx, threadId) =>
          Effect.succeed({
            type: "runtime-request.respond",
            commandId: ctx.nextCommandId(id),
            threadId,
            requestId: RuntimeRequestId.make(id),
            answers: { merge: answer },
            createdBy,
          }),
      } satisfies CommandBuilder);
    const gets = (merge: RegExp) => [
      Story.call(Provider.respondToRuntimeRequest, { answers: { merge } }),
      Story.succeed(Provider.respondToRuntimeRequest),
    ];
    return story(
      Story.when(Thread.create(DESK)),
      Story.when(Thread.create(WINDOW, { title: "fwai Bot" })),
      act("the jobs start", world.start),
      Story.when(Thread.send(WINDOW, "the checkout is slow")),
      Story.turnStarts(WINDOW, /checkout is slow/),
      Story.when(delegate(world, "Faster checkout")),
      Story.turnStarts(OWNER, /fix the checkout/),
      ...asked("typed"),
      answers("typed", "小王说可以合了"),
      ...gets(/^小王说可以合了\n\n\[fwai，[^]*Merge it\?[^]*就是用户同意/),
      Story.projection(OWNER, ({ runtimeRequests }) => {
        // What is on record, and shown, stays what they wrote.
        assert.deepEqual(runtimeRequests.at(-1)?.answers, { merge: "小王说可以合了" });
      }),
      ...asked("picked"),
      answers("picked", "Merge"),
      ...gets(/^Merge$/),
      ...asked("by the Bot"),
      answers("by the Bot", "use the index", "agent"),
      ...gets(/^use the index$/),
    ).pipe(Effect.ensuring(Effect.sync(off)));
  });

  it.effect.each(["thanks", "wait, not yet"])(
    "give an owner what the user adds to their yes while it works on: %s",
    (words) => {
      const world = makeJobs();
      return story(
        Story.when(Thread.create(DESK)),
        Story.when(Thread.create(WINDOW, { title: "fwai Bot" })),
        act("the jobs start", world.start),
        Story.when(Thread.send(WINDOW, "the checkout is slow")),
        Story.turnStarts(WINDOW, /checkout is slow/),
        Story.when(delegate(world, "Faster checkout")),
        Story.turnStarts(OWNER, /fix the checkout/),
        Story.emit(Provider.turnCompleted(WINDOW)),
        Story.advance("5 seconds"),
        Story.when(Thread.send(WINDOW, "Faster checkout: merge it")),
        Story.turnStarts(WINDOW, /merge it/),
        act("the Bot passes the yes on", ({ orchestrator }) =>
          Effect.gen(function* () {
            const { subagents, runs } = yield* orchestrator.getThreadProjection(WINDOW);
            const owner = subagents[0]!.childThreadId!;
            const message = "“Faster checkout: merge it”";
            assert.isTrue(yield* world.jobs().passUserWords(owner, message, runs.at(-1)!.id));
          }),
        ),
        Story.advance("5 seconds"),
        Story.when(Thread.steer(WINDOW, words)),
        Story.call(Provider.steerTurn, { threadId: WINDOW, text: words }),
        Story.succeed(Provider.steerTurn),
        act("the jobs take it in", () => Effect.void),
        Story.call(Provider.steerTurn, {
          threadId: OWNER,
          text: new RegExp(`merge it"[^]*"${words}"`, "u"),
        }),
        Story.succeed(Provider.steerTurn),
        Story.runs(OWNER, ["running"]),
      );
    },
  );
});
