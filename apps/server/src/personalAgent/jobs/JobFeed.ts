// fwai: fwai Bot's jobs for its owner's clients (`fwai.jobs.*`): all that matters at first, then
// only the jobs that changed. Reads this computer's record alone, so opening the list never waits
// for GitHub.
import {
  type AuthSessionId,
  type FwaiJobCounts,
  type FwaiJobId,
  type FwaiJobRecord,
  type FwaiJobsApplyInput,
  FwaiJobsError,
  type FwaiJobsEvent,
  type FwaiJobsOlderInput,
  type FwaiJobsPage,
  type FwaiJobSummary,
  type OrchestrationV2ThreadShell,
  type OrchestrationV2UserInputQuestion,
  type ProjectId,
  type ThreadId,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../../orchestration-v2/ProjectStore.ts";
import * as PersonalAgentService from "../PersonalAgentService.ts";
import { chainMembers } from "./jobChain.ts";
import { type Job, type JobDetail, itemsOf, jobLabel, jobNumber, ownerThread } from "./jobModel.ts";
import * as JobReader from "./JobReader.ts";
import * as JobService from "./JobService.ts";
import * as JobStore from "./JobStore.ts";
import { ENDED_PAGE } from "./JobStore.ts";
import { isJobsError } from "./jobUserActions.ts";
import { jobRecordView, jobSummary, type JobSurroundings, windowQuestions } from "./jobView.ts";

/** Changes this close together go out as one. */
const TOGETHER_MS = 200;

const failed = (cause: unknown) =>
  isJobsError(cause)
    ? Effect.fail(cause)
    : Effect.logWarning("fwai Bot's jobs could not be read", { cause }).pipe(
        Effect.andThen(
          Effect.fail(
            new FwaiJobsError({ reason: "failed", message: "The jobs could not be read." }),
          ),
        ),
      );

export class JobFeed extends Context.Service<
  JobFeed,
  {
    readonly subscribe: Stream.Stream<FwaiJobsEvent, FwaiJobsError>;
    readonly older: (input: FwaiJobsOlderInput) => Effect.Effect<FwaiJobsPage, FwaiJobsError>;
    readonly get: (job: FwaiJobId) => Effect.Effect<FwaiJobRecord, FwaiJobsError>;
    readonly apply: (
      input: FwaiJobsApplyInput,
      client?: AuthSessionId,
    ) => Effect.Effect<{ readonly job: FwaiJobSummary }, FwaiJobsError>;
  }
>()("t3/personalAgent/jobs/JobFeed") {}

const make = Effect.gen(function* () {
  const store = yield* JobStore.JobStore;
  const jobs = yield* JobService.JobService;
  const reader = yield* JobReader.JobReader;
  const agents = yield* PersonalAgentService.PersonalAgentService;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const projects = yield* ProjectStore.ProjectStoreV2;

  const surroundings = Effect.fnUntraced(function* (threadIds: Iterable<ThreadId>) {
    const shells = new Map<ThreadId, OrchestrationV2ThreadShell>();
    for (const threadId of new Set(threadIds)) {
      const shell = yield* projections.getThreadShell(threadId);
      if (shell !== null) shells.set(threadId, shell);
    }
    const names = new Map<ProjectId, string>();
    for (const projectId of new Set([...shells.values()].map((shell) => shell.projectId))) {
      const project = yield* projects.get(projectId);
      if (Option.isSome(project)) names.set(projectId, project.value.title);
    }
    return { shells, projects: names } satisfies JobSurroundings;
  });

  const summaries = Effect.fnUntraced(function* (details: ReadonlyArray<JobDetail>) {
    const around = yield* surroundings(details.flatMap((detail) => ownerThread(detail) ?? []));
    return details.map((detail) => jobSummary(detail, around));
  });

  /** Those jobs and whatever is on a chain with one of them: a chain is shown whole. */
  const withChains = Effect.fnUntraced(function* (jobIds: ReadonlyArray<number>) {
    const own = yield* store.details([...new Set(jobIds)]);
    const chained = yield* store.chainIds([
      ...new Set(own.flatMap(({ job }) => job.chainId ?? [])),
    ]);
    const known = new Set(own.map(({ job }) => job.id));
    const others = yield* store.details(chained.filter((id) => !known.has(id)));
    return [...own, ...others].filter(({ job }) => job.judgment !== "filed");
  });

  const counts = Effect.map(store.counts, (found): FwaiJobCounts => ({
    waiting_for_user: 0,
    error: 0,
    running: 0,
    external: 0,
    done: 0,
    parked: 0,
    dropped: 0,
    unread: 0,
    total: 0,
    ...Object.fromEntries(found),
  }));

  const endedPage = Effect.fnUntraced(function* (
    before: { readonly lastActiveAt: number; readonly id: number } | null,
    state?: FwaiJobsOlderInput["state"],
  ) {
    const rows = yield* store.endedPage({ before, state, limit: ENDED_PAGE + 1 });
    const page: ReadonlyArray<Job> = rows.slice(0, ENDED_PAGE);
    const last = page.at(-1);
    return {
      ids: page.map(({ id }) => id),
      older:
        rows.length <= ENDED_PAGE || last === undefined
          ? null
          : { lastActiveAt: last.lastActiveAt, id: jobLabel(last.id) as FwaiJobId },
    };
  });

  /** Cards whose question went to no job: they are closed, and no job is left to say so. */
  const settled = (details: ReadonlyArray<JobDetail>) => {
    const questions = details
      .filter(({ job }) => job.judgment === "filed" && job.body.filedInto == null)
      .flatMap(windowQuestions);
    return questions.length === 0 ? {} : { settledQuestions: questions };
  };

  const snapshot = Effect.gen(function* () {
    const recent = yield* endedPage(null);
    const details = yield* withChains([
      ...(yield* store.openIds),
      ...(yield* store.parkedIds),
      ...recent.ids,
    ]);
    return {
      type: "snapshot",
      jobs: yield* summaries(details),
      counts: yield* counts,
      older: recent.older,
      ...settled(yield* store.details(yield* store.filedQuestions)),
    } satisfies FwaiJobsEvent;
  }).pipe(Effect.withSpan("JobFeed.snapshot"));

  const changed = Effect.fn("JobFeed.changed")(function* (jobIds: ReadonlyArray<number>) {
    const ids = [...new Set(jobIds)];
    const details = yield* store.details(ids);
    const shown = details.filter(({ job }) => job.judgment !== "filed");
    const there = new Set(shown.map(({ job }) => job.id));
    return {
      type: "changed",
      jobs: yield* summaries(shown),
      removed: ids.filter((id) => !there.has(id)).map((id) => jobLabel(id) as FwaiJobId),
      counts: yield* counts,
      ...settled(details),
    } satisfies FwaiJobsEvent;
  });

  /** The job a number stands for now: one that went into another is that one. */
  const current = Effect.fnUntraced(function* (job: FwaiJobId) {
    const detail = yield* store.detail(jobNumber(job));
    const into = detail?.job.body.filedInto;
    const found = into == null ? detail : yield* store.detail(into);
    return found === null || found.job.judgment === "filed"
      ? yield* new FwaiJobsError({ reason: "not_found", message: `There is no job ${job}.` })
      : found;
  });

  const partsOf = Effect.fnUntraced(function* (detail: JobDetail) {
    const parts = new Map<string, ReadonlyArray<OrchestrationV2UserInputQuestion>>();
    for (const { status, body } of itemsOf(detail, "question")) {
      const { requestId, threadId } = body;
      if (status !== "open" || requestId === undefined || threadId === undefined) continue;
      parts.set(requestId, yield* reader.questionParts(threadId as ThreadId, requestId));
    }
    return parts;
  });

  return JobFeed.of({
    subscribe: Stream.unwrap(
      Effect.gen(function* () {
        // Listening first: a change while the list is read comes after it, not never.
        const changes = yield* store.changes;
        const first = yield* snapshot;
        return Stream.concat(
          Stream.succeed<FwaiJobsEvent>(first),
          changes.pipe(
            Stream.groupedWithin(1_000, TOGETHER_MS),
            Stream.mapEffect((batches) => changed(batches.flat())),
          ),
        );
      }),
    ).pipe(Stream.catch((cause) => Stream.fromEffect(failed(cause)))),
    older: Effect.fn("JobFeed.older")(function* ({ before, state }) {
      const page = yield* endedPage(
        before === null ? null : { ...before, id: jobNumber(before.id) },
        state,
      );
      return { jobs: yield* summaries(yield* withChains(page.ids)), older: page.older };
    }, Effect.catch(failed)),
    get: Effect.fn("JobFeed.get")(function* (job) {
      const detail = yield* current(job);
      const { chainId } = detail.job;
      const chain = yield* store.details(yield* store.chainIds(chainId === null ? [] : [chainId]));
      const members = chainMembers(new Map(chain.map((one) => [one.job.id, one])), detail);
      const asked = yield* reader.asked(
        detail,
        yield* agents.currentWindow,
        yield* Clock.currentTimeMillis,
      );
      const others = [
        ...itemsOf(detail, "wait").flatMap(({ body }) => body.job ?? []),
        ...itemsOf(detail, "related").map(({ body }) => body.job),
      ];
      return jobRecordView({
        detail,
        chain: members,
        others: yield* store.details([...new Set(others)]),
        around: yield* surroundings([
          ...detail.runs.map((run) => run.threadId),
          ...members.flatMap((one) => ownerThread(one) ?? []),
        ]),
        parts: yield* partsOf(detail),
        approvals: asked.filter((one) => !one.question),
      });
    }, Effect.catch(failed)),
    apply: Effect.fn("JobFeed.apply")(function* (input, client) {
      const detail = yield* current(input.job);
      yield* jobs.applyByUser({ ...input, jobId: detail.job.id, client });
      const [job] = yield* summaries(yield* store.details([detail.job.id]));
      return { job: job! };
    }, Effect.catch(failed)),
  });
});

export const layer = Layer.effect(JobFeed, make);
