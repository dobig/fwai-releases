// fwai: fwai Bot's jobs. Every change goes through here, one at a time: it is worked out on the
// job's record, stored, and followed by a look at what is really true (`reconcile`), which alone
// decides the state a job shows.
import {
  type AuthSessionId,
  CommandId,
  FWAI_JOB_NOTE_IDS,
  FwaiJobRefusal,
  type FwaiDelegateJobInput,
  type FwaiJobConsent,
  type FwaiJobFind,
  type FwaiJobOperation,
  type FwaiJobResult,
  type FwaiJobsApplyInput,
  FwaiJobsError,
  type FwaiJobStepInput,
  type FwaiJobStepsResult,
  MessageId,
  type OrchestrationV2AppThread,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2Run,
  type OrchestrationV2Subagent,
  RunId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { parseInlineOptionsMessage } from "@t3tools/shared/fwaiInlineOptionsMessage";
import { jobQuestionNumbers } from "@t3tools/shared/fwaiJobCards";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import { isActiveRun } from "../../orchestration-v2/CommandPolicy.ts";
import { narrowedIdentity } from "../../orchestration-v2/fwai/fwaiFields.ts";
import { isTaskApprovalWake } from "../../orchestration-v2/fwai/taskApprovalWake.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import { isUsersOwnMessage } from "../agentWindowReminderCommand.ts";
import { threadMarker } from "../agentWorkMarker.ts";
import * as PersonalAgentService from "../PersonalAgentService.ts";
import { chainJobs, chainMembers, unchainJob } from "./jobChain.ts";
import { languageOf } from "./jobLanguage.ts";
import { foldFacts, foldOutside, type ThreadFacts } from "./jobFacts.ts";
import { cardAsOptions } from "./jobAnswers.ts";
import {
  askedInFull,
  askForConsent,
  clockTime,
  beforeCard,
  consentStatus,
  heardNext,
  mayStillAct,
  onlyTheUser,
  underBrief,
} from "./jobConsent.ts";
import * as JobFolders from "./JobFolders.ts";
import {
  cardsOf,
  changeItem,
  clip,
  isOpen,
  itemsOf,
  type HaltedOutside,
  type JobActor,
  type JobDetail,
  jobLabel,
  jobNumber,
  type JobRun,
  newItem,
  nextAttempt,
  outputsOf,
  ownerThread,
  progressed,
  questionsOf,
  runningRuns,
  withItem,
  withJob,
  withRun,
  noteText,
} from "./jobModel.ts";
import {
  applyOperations,
  askedRef,
  commitsIn,
  hasPullRequest,
  type JobEffect,
  newJob,
  newNote,
  outputOf,
  reportSteps,
  withHeard,
  withNote,
} from "./jobOperations.ts";
import * as JobOutside from "./JobOutside.ts";
import {
  answerFromThread,
  answerFromWindow,
  cardShown,
  fileQuestions,
  isAnnouncement,
  unfiledQuestions,
} from "./jobQuestions.ts";
import * as JobReader from "./JobReader.ts";
import { gapOf, withState } from "./jobState.ts";
import { SAYS, sayingOf } from "./jobSays.ts";
import { type Repeat, repeatsIn, repeatText } from "./jobRepeats.ts";
import { countAgain, togetherWords } from "./jobTogether.ts";
import * as JobStore from "./JobStore.ts";
import { ENDED_PAGE } from "./JobStore.ts";
import {
  JOB_WAKE_SUMMARY,
  jobList,
  jobsFound,
  reviewBrief,
  askedText,
  jobRecord,
  jobWakeText,
  ownerBrief,
  questionNumbers,
} from "./jobText.ts";
import {
  answerText,
  applyUserAction,
  isJobsError,
  JOB_ANSWER_ID_PREFIX,
} from "./jobUserActions.ts";

import {
  NOTHING_AROUND,
  ownWords,
  plain,
  repeats,
  type UserMessage,
  USER_MESSAGES_READ,
  USER_WORDS_MAX,
  type WindowReply,
  type WordsAround,
} from "./jobUserWords.ts";
import { heardOnCard, heardWords, IN_TURN } from "./jobContext.ts";
import { isCardReply, jobThreadsAre, wroteOn } from "./jobWordsSent.ts";
import {
  askedApart,
  askedFactsText,
  askedLastLine,
  contextOf,
  isAtOnce,
  isOnRecord,
  questionsIn,
} from "./jobMeant.ts";

/** The usual notices get this long to bring the Bot to a job before it is woken for one. */
const WAKE_AFTER_MS = 2 * 60_000;
/** Past this a job is no longer held back for a user who goes on talking in the window. */
const WAKE_ANYWAY_MS = 5 * 60_000;
const WAKES_PER_GAP = 2;
/** No news from anything that runs for this long is said in the list; it wakes nobody. */
const QUIET_MS = 30 * 60_000;
/** What the Bot passes on was said lately; older words may have been about something else. */
const WORDS_READ = 20;
const LANGUAGE_READ = 20;
const HEARD_KEPT = 200;
/** Behind them the last one that says something is found. */
const LAST_READ = 5;
/** The replies whose cards those can answer. */
const REPLIES_READ = 60;
/** Jobs that ended since the user wrote, whose names their words may have. */
const ENDED_READ = 500;
/** Those of the last days, whole. */
const LATELY_READ = 60;
const OUTSIDE_EVERY_MS = 15 * 60_000;
const OUTSIDE_RETRY_MAX_MS = 4 * 60 * 60_000;
const DAY_MS = 24 * 60 * 60_000;
/** Older work is searched only when the user points at it: they hardly remember it either. */
const FIND_DAYS = 30;
const FOUND_MAX = 8;
/** Ended jobs the Bot still sees by name. */
const LIST_ENDED_MS = 3 * 24 * 60 * 60_000;

/** An answer to a question's card, stored as a message; the request says what it answered. */
const ANSWER_ID_PREFIX = "async-answer:";

export interface Delegation {
  readonly callerThreadId: ThreadId;
  /** The caller is the agent's window. */
  readonly window: boolean;
  /** Names the child before it exists. */
  readonly commandId: CommandId;
  readonly title: string | undefined;
  readonly job: FwaiDelegateJobInput | undefined;
  /** What it is told to do, which may quote the user. */
  readonly task?: string | undefined;
}

export interface PreparedDelegation {
  /** The brief with what the job adds to it. */
  readonly brief: (task: string) => string;
  /** Takes the record back: the delegation was refused. */
  readonly undo: Effect.Effect<void>;
}

export interface JobListView {
  readonly revision: number;
  readonly text: string;
  /** The same without ages: whether anything is news. */
  readonly content: string;
}

export type JobServiceFailure =
  | FwaiJobRefusal
  | JobStore.JobStoreError
  | ProjectionStore.ProjectionStoreV2Error;
type Failure = JobServiceFailure;

export class JobService extends Context.Service<
  JobService,
  {
    /**
     * Writes down the job and run of a delegation about to be sent; null when the caller's work is
     * no job's.
     */
    readonly prepareDelegation: (
      input: Delegation,
    ) => Effect.Effect<PreparedDelegation | null, Failure>;
    readonly reportSteps: (
      threadId: ThreadId,
      steps: ReadonlyArray<FwaiJobStepInput>,
      /** What an option of the question it asks next means. */
      consent?: FwaiJobConsent,
    ) => Effect.Effect<FwaiJobStepsResult, Failure>;
    readonly apply: (
      ops: ReadonlyArray<FwaiJobOperation>,
      /** The window's run that asks, and whether it answers its user. */
      caller: { readonly runId: RunId; readonly answersUser: boolean },
    ) => Effect.Effect<FwaiJobResult, Failure>;
    /** What the user did in one of their own clients; the same operation again does nothing. */
    readonly applyByUser: (
      input: Pick<FwaiJobsApplyInput, "operationId" | "action"> & {
        readonly jobId: number;
        /** The client they did it in: what runs because of it may use its tools. */
        readonly client?: AuthSessionId | undefined;
      },
    ) => Effect.Effect<void, Failure | FwaiJobsError>;
    /** Sends the window the answers a crash or an error kept from it. */
    readonly sendAnswers: Effect.Effect<void, Failure>;
    readonly read: (ids: ReadonlyArray<string>) => Effect.Effect<string, Failure>;
    /** Ended jobs the Bot may mean, by its own words for them; 30 days back unless told more. */
    readonly find: (input: FwaiJobFind) => Effect.Effect<string, Failure>;
    /** The open jobs for the Bot's next turn. */
    readonly list: Effect.Effect<JobListView, Failure>;
    readonly get: (jobId: number) => Effect.Effect<JobDetail | null, Failure>;
    /** Looks at what is true of one job and stores what changed. */
    readonly reconcile: (jobId: number) => Effect.Effect<void, Failure>;
    readonly reconcileOpen: Effect.Effect<void, Failure>;
    /** The jobs something runs on or the Bot has to move, and dates that came. */
    readonly checkRunning: Effect.Effect<void, Failure>;
    /** Those that wait for the user, in case an event was lost. */
    readonly checkWaiting: Effect.Effect<void, Failure>;
    /** Reads the issues and pull requests jobs wait for; one that cannot be read is tried later. */
    readonly checkOutside: Effect.Effect<void, Failure>;
    /** Gives back the folders of open jobs nobody touched for a week. */
    readonly releaseIdle: Effect.Effect<void, Failure>;
    /** Wakes the Bot, idle for a while, for jobs nobody is on. */
    readonly wakeForGaps: Effect.Effect<void, Failure>;
    readonly threadChanged: (threadId: ThreadId) => Effect.Effect<void, Failure>;
    /** Its jobs are new to every client, also when their records stay as they were. */
    readonly threadGone: (threadId: ThreadId) => Effect.Effect<void, Failure>;
    readonly userWrote: (
      message: OrchestrationV2ConversationMessage,
    ) => Effect.Effect<void, Failure>;
    readonly windowRunEnded: (run: OrchestrationV2Run) => Effect.Effect<void, Failure>;
    /** A task of the window that no job knows becomes an unfiled one. */
    readonly taskSeen: (task: OrchestrationV2Subagent) => Effect.Effect<void, Failure>;
    /** How a card of the window names each part of a request an agent of a job waits on. */
    readonly questionNumbers: (
      threadId: ThreadId,
      requestId: string,
    ) => Effect.Effect<ReadonlyArray<string>, Failure>;
    /**
     * Puts on the job's record, whole, the messages of the user's that one of the Bot's to its agent
     * quotes from; false when none was added.
     */
    readonly passUserWords: (
      threadId: ThreadId,
      message: string,
      /** The window's run that sends it. */
      runId: RunId | undefined,
    ) => Effect.Effect<boolean, Failure>;
    /**
     * For the Bot, once the user's words in its message to the thread's owner are on its record:
     * that they had just been asked about another job, or wrote before it was opened. A fact to
     * see, not a refusal; null when there is none.
     */
    readonly passedApart: (
      threadId: ThreadId,
      message: string,
      runId: RunId | undefined,
    ) => Effect.Effect<string | null, Failure>;
    /**
     * For the window's turn that answers the user: what they had been asked last before they wrote,
     * what else waited, and what was said since. Null when nothing waited for them.
     */
    readonly askedFacts: (runId: RunId) => Effect.Effect<string | null, Failure>;
    /** What goes under a message to the thread, and what its sender should do about it. */
    readonly consentFor: (
      threadId: ThreadId,
    ) => Effect.Effect<{ readonly text: string; readonly next: string | null } | null, Failure>;
    /** The same for a task sent to another computer, under its brief. */
    readonly briefFor: (threadId: ThreadId) => Effect.Effect<string | null, Failure>;
    /**
     * Before an agent answers or closes a question in the user's place, whoever asks it below the
     * window: what it is told when only the user may, else null, with the answer marked as an
     * agent's.
     */
    readonly answersForUser: (
      threadId: ThreadId,
      requestId: string,
    ) => Effect.Effect<string | null, Failure>;
    /** For the Bot's message to a job's owner: what to answer in, in that language. */
    readonly languageRule: (threadId: ThreadId) => Effect.Effect<string | null, Failure>;
    readonly isJobThread: (threadId: string) => boolean;
    /** Whether the thread owns an open job now, for the tool only an owner gets. */
    readonly isOwner: (threadId: string) => boolean;
  }
>()("t3/personalAgent/jobs/JobService") {}

/** The end of a task that its parent has yet to be told. */
const UNTOLD: ReadonlySet<string | undefined> = new Set(["pending", "claimed"]);

/** No model reads the answer to one call and makes the next this fast. */
const SAME_MOMENT_MS = 1_000;

/** A message is kept as written, cut where a record would stop being one: as in the window. */
const clipText = (text: string) =>
  text.length <= USER_WORDS_MAX ? text.trim() : `${text.slice(0, USER_WORDS_MAX - 1).trimEnd()}…`;

/** Written for the user from an answer the jobs hold already. */
const isAnswerId = (id: string) =>
  id.startsWith(ANSWER_ID_PREFIX) || id.startsWith(JOB_ANSWER_ID_PREFIX);

/** Not a colleague's in a shared thread, nor a group's. */
const isOwnersRun = (run: OrchestrationV2Run) =>
  run.actingAccountId === undefined && run.originBotDeliveryId === undefined;

const clientFields = (client: AuthSessionId | undefined) =>
  client === undefined ? {} : { originClientSessionId: client };

const isRefusal = Schema.is(FwaiJobRefusal);
const refusal = (message: string) => Effect.fail(new FwaiJobRefusal({ message }));

/** Why a new job is refused for what it covers; null when it is one thing. */
const severalIn = (covers: ReadonlyArray<string> | undefined): string | null => {
  if (covers === undefined) {
    return "Say in `job.covers` what of your user's message this job does: one entry for each thing that could be finished and handed over by itself. Steps, files or places of one result are one entry.";
  }
  if (covers.length === 1) return null;
  return `These are ${covers.length} things that can each be finished by itself, so each is a job: delegate each on its own, with its one entry in \`covers\`. If your user wants them kept together, pass \`together: true\` on every one of them in this turn; fwai then shows them as one group. Only if none of them makes sense without the others, say the one result they make as a single entry.`;
};

const findRange = Effect.fnUntraced(function* (input: FwaiJobFind, now: number) {
  const at = (text: string | undefined, otherwise: number) => {
    const time = text === undefined ? otherwise : Date.parse(text);
    return Number.isNaN(time)
      ? refusal("`since` and `until` must be ISO dates.")
      : Effect.succeed(time);
  };
  const told = input.all === true || input.since !== undefined || input.until !== undefined;
  return {
    since: yield* at(input.since, told ? 0 : now - FIND_DAYS * DAY_MS),
    until: yield* at(input.until, now),
  };
});

const make = Effect.gen(function* () {
  const store = yield* JobStore.JobStore;
  const reader = yield* JobReader.JobReader;
  const outside = yield* JobOutside.JobOutside;
  const folders = yield* JobFolders.JobFolders;
  const scope = yield* Effect.scope;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const agents = yield* PersonalAgentService.PersonalAgentService;
  const bootAt = yield* Clock.currentTimeMillis;
  /** One change at a time: each is worked out on what the last one stored. */
  const changes = yield* Semaphore.make(1);
  /** When each job's links are read next: longer apart while they cannot be. */
  const outsideReads = new Map<number, { readonly failures: number; readonly nextAt: number }>();
  const jobThreads = new Set(yield* store.threadIds);
  jobThreadsAre((threadId) => jobThreads.has(threadId));
  const owners = new Map<number, string>();
  const remember = (detail: JobDetail) => {
    const owner = isOpen(detail) ? ownerThread(detail) : null;
    if (owner === null) owners.delete(detail.job.id);
    else owners.set(detail.job.id, owner);
    for (const run of detail.runs) jobThreads.add(run.threadId);
  };
  yield* Effect.flatMap(store.openIds, store.details).pipe(
    Effect.map((details) => details.forEach(remember)),
  );

  /** Stores a change and says so in the log once, whatever part of the job it was. */
  const save = Effect.fnUntraced(function* (
    before: JobDetail,
    after: JobDetail,
    kind: string,
    actor: JobActor,
    now: number,
    /** What brought it about, where that is asked for later (`jobBehind`). */
    by = kind,
  ) {
    if (after === before) return;
    const { job } = before;
    // A check that only confirmed the record is no change the Bot needs to hear of.
    const news =
      after.job.state !== job.state ||
      after.job.reason !== job.reason ||
      after.job.judgment !== job.judgment ||
      after.job.body.progressAt !== job.body.progressAt ||
      after.job.body.stalledAt !== job.body.stalledAt ||
      kind !== "facts";
    yield* store.save({
      changes: [{ before, after }],
      ops: news
        ? [
            {
              id: `${by}:${jobLabel(job.id)}:${job.version}`,
              jobId: job.id,
              kind,
              actor,
              at: now,
              before: { judgment: job.judgment, state: job.state },
            },
          ]
        : [],
    });
    remember(after);
    if (isOpen(before) && (!isOpen(after) || ownerThread(before) !== ownerThread(after))) {
      yield* release(after);
    }
  });

  /** On its own: removing a worktree takes a while, and nothing waits for it. */
  const release = (detail: JobDetail) =>
    folders.release(detail).pipe(Effect.forkIn(scope), Effect.asVoid);

  /** Whether the code is still what its last review, or the word on it, was about. */
  const withReview = Effect.fnUntraced(function* (detail: JobDetail) {
    const review = detail.runs.findLast(
      (run) =>
        run.role === "review" &&
        run.status === "ok" &&
        run.body.tree !== undefined &&
        run.body.void === undefined,
    );
    if (review === undefined || !isOpen(detail)) return detail;
    const tree = yield* folders.tree(detail);
    if (tree === null) return detail;
    const { reviewOk, staleReview } = detail.job.body;
    const known =
      reviewOk !== undefined && reviewOk.at >= review.startedAt ? reviewOk.tree : review.body.tree;
    const stale = tree === known ? undefined : (true as const);
    return stale === staleReview ? detail : withJob(detail, {}, { staleReview: stale });
  });

  /**
   * The files its owner and those below it have just made are what the job produced: nobody has to
   * register them. What goes into a pull request is that one's.
   */
  const withFiles = Effect.fnUntraced(function* (
    before: JobDetail,
    folded: JobDetail,
    threads: ReadonlyArray<ThreadFacts>,
    now: number,
  ) {
    if (folded.job.judgment === "dropped" || hasPullRequest(folded)) return folded;
    let detail = folded;
    for (const run of folded.runs) {
      if (run.role === "review" || run.status !== "ok") continue;
      const known = before.runs.find(({ startKey }) => startKey === run.startKey);
      // Looked at when it ends, and once more when its checkpoint says what else it wrote.
      if (known?.status === "ok" && known.wroteCode === run.wroteCode) continue;
      const facts = threads
        .find(({ threadId }) => threadId === run.threadId)
        ?.runs.find(({ id }) => id === run.startKey);
      if (facts === undefined) continue;
      const files = yield* folders.made(run.threadId, {
        edited: facts.edited,
        files: facts.files,
        report: facts.result ?? "",
        startedAt: facts.startedAt,
        threads: [...new Set(folded.runs.map(({ threadId }) => threadId))],
      });
      for (const { path, known } of files) {
        // One the Bot registered keeps its name, one that was taken off stays off, and one that a
        // helper made is the same in the folder of whoever took it over.
        if (itemsOf(detail, "output").some(({ body }) => known.includes(body.url))) continue;
        detail = withItem(detail, outputOf(path, path.split(/[\\/]/u).at(-1), now));
      }
    }
    return detail;
  });

  /** The threads above each that asks something, nearest first, and what those are called. */
  const askersIn = Effect.fnUntraced(function* (detail: JobDetail) {
    const threadIds = new Set(
      questionsOf(detail).flatMap(({ status, body }) =>
        status === "open" && body.source === "request" && body.threadId !== undefined
          ? [body.threadId]
          : [],
      ),
    );
    const above = new Map<string, ReadonlyArray<string>>();
    const titles = new Map<string, string>();
    if (threadIds.size < 2) return { above, titles };
    for (const threadId of threadIds) {
      const parents: Array<ThreadId> = [];
      // Also past one that was deleted since: its record still says what it was a task of.
      let thread = yield* projections.findThread(ThreadId.make(threadId));
      titles.set(threadId, thread?.title ?? "");
      while (thread !== null && thread.lineage.relationshipToParent === "subagent") {
        const parent: ThreadId | null = thread.lineage.parentThreadId;
        if (parent === null || parents.includes(parent)) break;
        parents.push(parent);
        thread = yield* projections.findThread(parent);
      }
      above.set(threadId, parents);
    }
    return { above, titles };
  });

  /**
   * Takes back what an agent asks the user although a task below it asks them the same: that one's
   * card stays, now for the user whether or not the agent has ended its turn. Marked on the record
   * first, so that nobody who hears of the end still counts it as a question.
   */
  const withoutRepeats = Effect.fnUntraced(function* (folded: JobDetail, now: number) {
    const { above, titles } = yield* askersIn(folded);
    const repeats = isOpen(folded)
      ? repeatsIn(folded, above, (threadId) => titles.get(threadId) ?? "")
      : [];
    const detail = repeats.reduce(
      (current, { item, of }) =>
        of.reduce(
          (marked, one) => changeItem(marked, one, { body: { leftToUser: true } }),
          changeItem(current, item, { status: "dropped", endedAt: now, body: { into: of[0].ref } }),
        ),
      folded,
    );
    return { detail, repeats, titles };
  });

  /** One that was answered in the same moment stands, and its agent passes that on. */
  const closeRepeat = Effect.fnUntraced(function* (
    jobId: number,
    { item, of }: Repeat,
    title: string,
  ) {
    const threadId = ThreadId.make(item.body.threadId!);
    const requestId = RuntimeRequestId.make(item.body.requestId!);
    const request = yield* projections.getRuntimeRequest(threadId, requestId);
    if (request?.status !== "pending") return;
    const commandId = CommandId.make(`fwai-job-repeat:${requestId}`);
    yield* orchestrator
      .dispatch(
        // Asked by a message, it takes no text of ours: that would pass for the user's own.
        request.responseCapability?.type === "message"
          ? { type: "thread.user-input.dismiss", commandId, threadId, requestId }
          : {
              type: "runtime-request.respond",
              commandId,
              threadId,
              requestId,
              answers: Object.fromEntries(
                (item.body.parts ?? []).map(({ id }) => [id, repeatText(title)]),
              ),
              createdBy: "agent",
              creationSource: "server",
            },
      )
      .pipe(
        Effect.asVoid,
        Effect.catchCause((cause) =>
          Effect.logWarning("a repeated question could not be closed", {
            jobId,
            requestId,
            of: of[0].body.requestId,
            cause,
          }),
        ),
      );
  });
  /**
   * A task that was stopped before it had a result reports nothing when it is set to work again, so
   * the Bot hears of the owner's end from here, as soon as nothing else is under way.
   */
  const tellResumedEnd: (jobId: number, now: number) => Effect.Effect<void> = Effect.fn(
    "JobService.tellResumedEnd",
  )(
    function* (jobId: number, now: number) {
      const detail = yield* store.detail(jobId);
      const since = detail?.job.body.resumedAt;
      if (detail === null || since === undefined || !isOpen(detail)) return;
      const gap = gapOf(detail);
      const run = detail.runs.findLast(({ role }) => role === "owner");
      if (gap === null || run === undefined || run.status === "running") return;
      if (run.startedAt < since - SAME_MOMENT_MS) return;
      // That one belongs to a task of the window's again, which reports by itself.
      const ended = yield* projections.getRun(run.threadId as ThreadId, RunId.make(run.startKey));
      if (ended?.delegatedTaskId !== undefined) return;
      const key = `${FWAI_JOB_NOTE_IDS.wake}:ended:${run.startKey}`;
      const op = `wake:${key}:${jobLabel(jobId)}`;
      if ((yield* store.op(op)) !== null) return;
      const wrote = run.result === null ? "" : ` It last wrote: “${run.result}”`;
      const waits =
        " Your user had it taken up again and waits to hear of it: say in one sentence what came of it, unless you have told them just that since.";
      yield* tellBot(key, `${gap.text}${wrote}${waits}`, detail);
      yield* store.save({ ops: [{ id: op, jobId, kind: "wake", actor: "system", at: now }] });
    },
    (effect, jobId) =>
      Effect.catchCause(effect, (cause) =>
        // The rounds find it, only later.
        Effect.logWarning("fwai Bot could not be told that a job's owner ended", { jobId, cause }),
      ),
  );

  const reconcileOne = Effect.fnUntraced(function* (jobId: number, threadGone = false) {
    const before = yield* store.detail(jobId);
    if (before === null || before.job.judgment === "filed") return;
    const now = yield* Clock.currentTimeMillis;
    const waitsOn = itemsOf(before, "wait").flatMap(({ status, body }) =>
      status === "waiting" && body.job !== undefined ? [body.job] : [],
    );
    const others = yield* store.details(waitsOn);
    const threads = yield* reader.threads(before);
    const {
      detail: folded,
      repeats,
      titles,
    } = yield* withoutRepeats(
      foldFacts(before, {
        threads,
        jobs: new Map(others.map(({ job }) => [job.id, job.judgment])),
        now,
        bootAt,
      }),
      now,
    );
    const asked = isOpen(folded)
      ? yield* reader.asked(folded, yield* agents.currentWindow, now)
      : [];
    const news = yield* reader.lastNews(folded);
    const quietSince = news !== null && now - news >= QUIET_MS ? news : undefined;
    const made = yield* withFiles(before, folded, threads, now);
    const quieted =
      made.job.body.quietSince === quietSince ? made : withJob(made, {}, { quietSince });
    // Reading a whole folder is not for every round: only when a run or a pull request moved.
    const moved =
      quieted.runs !== before.runs ||
      itemsOf(quieted, "output").some((item) => !before.items.includes(item));
    const reviewed = moved ? yield* withReview(quieted) : quieted;
    const after = withState(reviewed, asked, now);
    // Clients are told where a job's threads are, which its record does not hold: a save with
    // nothing new in it gives them another version to read.
    const told = threadGone && after === before ? { ...before } : after;
    yield* save(before, told, "facts", "system", now);
    for (const repeat of repeats) {
      yield* closeRepeat(jobId, repeat, titles.get(repeat.of[0].body.threadId!) ?? "");
    }
    if (after.runs !== before.runs) yield* tellResumedEnd(jobId, now);
  });

  const reconcileAll = (jobIds: ReadonlyArray<number>) =>
    Effect.forEach(
      jobIds,
      (jobId) =>
        reconcileOne(jobId).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("a job could not be checked", { jobId, cause }),
          ),
          // One job's turn at a time, so a long round never holds up a change.
          changes.withPermits(1),
        ),
      { discard: true },
    );

  const jobOf = Effect.fnUntraced(function* (threadId: ThreadId) {
    if (!jobThreads.has(threadId)) return null;
    const [latest] = yield* store.ofThread(threadId);
    return latest === undefined ? null : yield* store.detail(latest.jobId);
  });

  const nextRun = (
    detail: JobDetail,
    input: Delegation,
    role: JobRun["role"],
    step: string | null,
    now: number,
  ): JobRun => {
    const threadId = IdAllocator.derive.delegatedTaskThread({ commandId: input.commandId });
    return {
      id: 0,
      role,
      step,
      attempt: nextAttempt(detail, role, step),
      threadId,
      startKey: IdAllocator.derive.run({ threadId, ordinal: 1 }),
      status: "running",
      startedAt: now,
      endedAt: null,
      wroteCode: false,
      result: null,
      body: {},
    };
  };

  /** A chain of one, once the other job on it was taken back, is none. */
  const leftAlone = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    for (const before of yield* store.details(yield* store.openIds)) {
      const { chainId } = before.job;
      if (chainId === null || (yield* store.chainIds([chainId])).length > 1) continue;
      const after = unchainJob(new Map([[before.job.id, before]]), before, now).get(before.job.id)!;
      yield* save(before, after, "chain", "system", now);
    }
  });

  const undoWith = (input: {
    readonly jobId: number;
    readonly created: boolean;
    readonly together?: boolean;
    readonly startKey: string;
    readonly step: string | null;
    readonly opId: string;
  }) =>
    store.forget(input).pipe(
      Effect.andThen(store.detail(input.jobId)),
      // The owner before it is the owner again, whether or not the job's state changes with that.
      Effect.tap((detail) =>
        Effect.sync(() => {
          if (detail === null) owners.delete(input.jobId);
          else remember(detail);
        }),
      ),
      Effect.andThen(
        input.created
          ? input.together === true
            ? leftAlone
            : Effect.void
          : reconcileOne(input.jobId),
      ),
      Effect.catchCause((cause) =>
        // The next check finds no such thread and says it was never started.
        Effect.logWarning("a refused delegation stays in its job", { jobId: input.jobId, cause }),
      ),
      changes.withPermits(1),
    );

  const windowRun = Effect.fnUntraced(function* (windowId: ThreadId) {
    const { runs } = yield* projections.getThreadRecords(windowId, ["runs"], { latestRunLimit: 1 });
    return runs.at(-1)?.id ?? null;
  });

  /** The window's turn that opened a single job for things to be kept together, and was told so. */
  let toldToCount: {
    readonly turn: string;
    readonly name: string | undefined;
    readonly at: number;
  } | null = null;
  /** The turn whose words the Bot was shown before it asks the user for a yes they may have given. */
  let toldOfWords: string | null = null;
  /**
   * What the user just wrote may be the yes a card would ask for. Only the Bot can tell, so it is
   * shown their words once; the same call then goes through.
   */
  const refuseAskedAgain = (
    ops: ReadonlyArray<FwaiJobOperation>,
    said: ReadonlyArray<UserMessage>,
    runId: string,
  ) => {
    const asks = ops.filter(({ op, consent }) => op === "ask" && consent !== undefined);
    const words = said.findLast(({ now, own }) => now && own !== "" && !/[?？]/u.test(own));
    if (asks.length === 0 || words === undefined || toldOfWords === runId) return Effect.void;
    toldOfWords = runId;
    return refusal(
      `Your user just wrote ${JSON.stringify(clip(words.own, 500))}. If that says yes to this and you can tell which job they mean, do not ask: put it on record (\`note\` with all of it as \`quote\`, or \`answer\` where a card waits) and send its owner on with it. Never tell your user that what they wrote does not count. If it says nothing of this, or fits several jobs, call this again and it goes through.`,
    );
  };
  /** Once a turn: a model that counted again and still finds one thing is right about it. */
  const refuseOneForSeveral = Effect.fnUntraced(function* (runId: string | null, name?: string) {
    const windowId = yield* agents.currentWindow;
    if (windowId === null || runId === null || toldToCount?.turn === runId) return;
    const { messages } = yield* projections.getThreadRecords(windowId, ["messages"], {
      messageRoles: ["user"],
      messageRunIds: [RunId.make(runId)],
    });
    const cards = yield* cardsShown(windowId);
    const words = messages
      .filter((message) => isUsersOwnMessage(message) && !isAnswerId(message.id))
      .map(({ text }) => togetherWords(ownWords(text, cards)))
      .find((found) => found !== null);
    if (words === undefined) return;
    toldToCount = { turn: runId, name, at: yield* Clock.currentTimeMillis };
    return yield* refusal(countAgain(words));
  });

  /** The jobs one turn opened for things the user wants kept together go on one chain. */
  const chainTogether = Effect.fnUntraced(function* (created: JobDetail, together: string) {
    const open = yield* store.details(yield* store.openIds);
    const other = open.find(
      ({ job }) => job.id !== created.job.id && job.body.together === together,
    );
    if (other === undefined) return;
    const chained = yield* store.chainIds(other.job.chainId === null ? [] : [other.job.chainId]);
    const known = new Map(
      [...open, ...(yield* store.details(chained))].map((detail) => [detail.job.id, detail]),
    );
    const next = chainJobs(known, known.get(created.job.id) ?? created, other, null);
    // A chain that is full takes no more; the job stands on its own then.
    if (isRefusal(next)) return;
    const now = yield* Clock.currentTimeMillis;
    const changes = [...next.values()].flatMap((after) => {
      const before = known.get(after.job.id);
      return before === undefined || before === after ? [] : [{ before, after }];
    });
    yield* store.save({
      changes,
      ops: [
        {
          id: `together:${jobLabel(created.job.id)}`,
          jobId: created.job.id,
          kind: "chain",
          actor: "bot",
          at: now,
        },
      ],
    });
  });

  /** Whatever the brief says of the user, what they really agreed to stands under it. */
  const claimed = (detail: JobDetail, task: string) => `${task}\n\n${underBrief(detail)}`;

  /** The window's delegation opens a job, or gives one a new owner. */
  const prepareOwner = Effect.fnUntraced(function* (input: Delegation) {
    const now = yield* Clock.currentTimeMillis;
    const opId = `delegate:${input.commandId}`;
    const wanted = input.job;
    if (wanted?.id !== undefined) {
      const before = yield* store.detail(jobNumber(wanted.id));
      if (before === null) return yield* refusal(`There is no job ${wanted.id}.`);
      if (!isOpen(before)) {
        return yield* refusal(`${wanted.id} is ${before.job.judgment}; reopen it first.`);
      }
      if (before.runs.some((run) => run.role === "owner" && run.status === "running")) {
        return yield* refusal(
          `${wanted.id}'s owner still runs. Send it a message with t3_thread_send, or stop it first.`,
        );
      }
      const run = nextRun(before, input, "owner", null, now);
      const after = withState(progressed(withRun(before, run), now), [], now);
      yield* store.save({
        changes: [{ before, after }],
        ops: [{ id: opId, jobId: before.job.id, kind: "owner", actor: "bot", at: now }],
      });
      remember(after);
      // The folder of the owner it had, once that is no other than this one.
      yield* release(after);
      const language = yield* languageFor(after);
      return {
        brief: (task: string) =>
          `${claimed(after, task)}\n\n${ownerBrief(
            after,
            before.runs.some((known) => known.role === "owner"),
            language,
          )}`,
        undo: undoWith({
          jobId: before.job.id,
          created: false,
          startKey: run.startKey,
          step: null,
          opId,
        }),
      } satisfies PreparedDelegation;
    }
    if (wanted?.name !== undefined || wanted?.result !== undefined) {
      const refused = severalIn(wanted.covers);
      if (refused !== null) return yield* refusal(refused);
    }
    const turn = yield* windowRun(input.callerThreadId);
    if ((wanted?.together ?? false) === false) yield* refuseOneForSeveral(turn, wanted?.name);
    // Sent beside the one that was refused for that, before its answer could be read: these are the
    // several things, which the user wants kept together.
    const beside =
      toldToCount !== null &&
      toldToCount.turn === turn &&
      toldToCount.name !== wanted?.name &&
      now - toldToCount.at < SAME_MOMENT_MS;
    const kept = wanted?.together ?? beside;
    const together =
      kept === false || turn === null ? null : kept === true ? turn : `${turn}:${kept}`;
    const name = wanted?.name ?? input.title ?? "Untitled work";
    const opened = newJob({
      name: clip(name, 120),
      result: wanted?.result ?? name,
      aliases: wanted?.aliases,
      conditions: wanted?.conditions,
      unfiled: wanted?.name === undefined && wanted?.result === undefined,
      now,
    });
    const fresh = together === null ? opened : withJob(opened, {}, { together });
    const run = nextRun(fresh, input, "owner", null, now);
    const [created] = yield* store.save({
      creates: [
        {
          detail: withRun(fresh, run),
          op: { id: opId, kind: "open", actor: "bot", at: now },
        },
      ],
    });
    remember(created!);
    if (together !== null) yield* chainTogether(created!, together);
    // What they said for good in the very message that opened it, its owner has from the start.
    yield* recordWords((yield* store.detail(created!.job.id))!, input.task ?? "", undefined);
    const known = (yield* store.detail(created!.job.id))!;
    const language = yield* languageFor(known);
    return {
      brief: (task: string) => `${claimed(known, task)}\n\n${ownerBrief(known, false, language)}`,
      undo: undoWith({
        jobId: created!.job.id,
        created: true,
        together: together !== null,
        startKey: run.startKey,
        step: null,
        opId,
      }),
    } satisfies PreparedDelegation;
  });

  /** An owner's or helper's delegation works on a step of its job. */
  const prepareHelper = Effect.fnUntraced(function* (input: Delegation, before: JobDetail) {
    const now = yield* Clock.currentTimeMillis;
    const label = jobLabel(before.job.id);
    // The window may send a review or a step of a job itself.
    const caller = before.runs.findLast((run) => run.threadId === input.callerThreadId) ?? {
      role: "owner" as const,
      step: null,
    };
    if (!input.window && caller.role === "owner" && ownerThread(before) !== input.callerThreadId) {
      return yield* refusal(
        `${label} has another owner now, so this thread no longer works on it. End your turn.`,
      );
    }
    if (input.job?.id !== undefined && input.job.id !== label) {
      return yield* refusal(`This thread works on ${label}. Omit \`job.id\`.`);
    }
    // What a helper starts belongs to the step it was given itself.
    const key = clip(
      caller.role === "owner"
        ? (input.job?.step ?? input.title ?? "Untitled step")
        : (caller.step ?? input.title ?? "Untitled step"),
      120,
    );
    const known = itemsOf(before, "step").find((step) => step.ref === key);
    const review = input.job?.review === true;
    const tree = review ? yield* folders.tree(before) : null;
    const next = nextRun(before, input, review ? "review" : "helper", key, now);
    const run = tree === null ? next : { ...next, body: { tree } };
    const withStep =
      known === undefined
        ? withItem(
            before,
            newItem(
              "step",
              key,
              "running",
              {
                text: clip(input.title ?? key, 200),
                attempt: run.attempt,
                ...(review ? { review: true as const } : {}),
              },
              now,
            ),
          )
        : changeItem(before, known, {
            status: "running",
            startedAt: known.status === "running" ? known.startedAt : now,
            endedAt: null,
            body: {
              attempt: Math.max(known.body.attempt, run.attempt),
              ...(review ? { review: true as const } : {}),
            },
          });
    const after = withState(progressed(withRun(withStep, run), now), [], now);
    const language = review ? yield* languageFor(after) : null;
    const opId = `delegate:${input.commandId}`;
    yield* store.save({
      changes: [{ before, after }],
      ops: [{ id: opId, jobId: before.job.id, kind: run.role, actor: "owner", at: now }],
    });
    remember(after);
    return {
      brief: (task: string) =>
        review
          ? `${claimed(after, task)}\n\n${reviewBrief(after, language)}`
          : claimed(after, task),
      undo: undoWith({
        jobId: before.job.id,
        created: false,
        startKey: run.startKey,
        step: known === undefined ? key : null,
        opId,
      }),
    } satisfies PreparedDelegation;
  });

  /** The options blocks of the thread's latest replies, for telling an answer to one from words. */
  const cardsShown = Effect.fnUntraced(function* (threadId: ThreadId) {
    const { messages } = yield* projections.getThreadRecords(threadId, ["messages"], {
      messageRoles: ["assistant"],
      recentMessageLimit: REPLIES_READ,
    });
    return messages.flatMap(({ text }) => parseInlineOptionsMessage(text)?.questions ?? []);
  });

  /** The window's latest replies that said something. */
  const windowReplies = Effect.fnUntraced(function* () {
    const windowId = yield* agents.currentWindow;
    if (windowId === null) return [];
    const { messages } = yield* projections.getThreadRecords(windowId, ["messages"], {
      messageRoles: ["assistant"],
      recentMessageLimit: REPLIES_READ,
    });
    return messages.flatMap(({ id, runId, text, createdAt }): ReadonlyArray<WindowReply> =>
      text.trim() === ""
        ? []
        : [{ messageId: id, runId, at: DateTime.toEpochMillis(createdAt), text }],
    );
  });

  /** The jobs those messages may be about: all but the ones that ended before any of them. */
  const wordsAround = Effect.fnUntraced(function* (
    said: ReadonlyArray<UserMessage>,
    details: ReadonlyArray<JobDetail>,
    written: ReadonlyArray<UserMessage>,
  ) {
    const since = Math.min(...said.map(({ at }) => at));
    const ended = Number.isFinite(since)
      ? yield* store.recentlyEnded({ since, limit: ENDED_READ })
      : [];
    const jobIds = new Set([
      ...(yield* store.openIds),
      ...(yield* store.parkedIds),
      ...ended.map(({ id }) => id),
    ]);
    const jobs = yield* store.details([...jobIds]);
    const replies = yield* windowReplies();
    const windowId = yield* agents.currentWindow;
    const now = yield* Clock.currentTimeMillis;
    const permissions: Array<{ readonly job: number; readonly at: number }> = [];
    for (const detail of jobs) {
      if (!isOpen(detail)) continue;
      for (const { since: at, what } of yield* reader.asked(detail, windowId, now)) {
        if (sayingOf(what)?.code === "permission") permissions.push({ job: detail.job.id, at });
      }
    }
    return {
      jobs,
      openedAt: yield* store.openedAt([...new Set([...jobs, ...details].map(({ job }) => job.id))]),
      replies,
      users: written.filter(({ turn }) => turn !== undefined),
      permissions,
      lately: yield* store.details(
        (yield* store.recentlyEnded({
          since: (yield* Clock.currentTimeMillis) - LIST_ENDED_MS,
          limit: LATELY_READ,
        })).map(({ id }) => id),
      ),
    } satisfies WordsAround;
  });

  /**
   * What the user writes in, by the latest message they wrote themselves, in the window or to the
   * job's owner; else what the job is in. What they pick on a card is the card's language.
   */
  const languageFor = Effect.fnUntraced(function* (detail: JobDetail) {
    const said: Array<{ readonly text: string; readonly at: number }> = [];
    for (const threadId of new Set([yield* agents.currentWindow, ownerThread(detail)])) {
      if (threadId === null || (yield* projections.getThreadShell(threadId)) === null) continue;
      const { messages } = yield* projections.getThreadRecords(threadId, ["messages"], {
        messageRoles: ["user"],
        recentMessageLimit: LANGUAGE_READ,
      });
      const own = messages.filter(
        (message) => isUsersOwnMessage(message) && !isAnswerId(message.id),
      );
      if (own.length === 0) continue;
      const cards = yield* cardsShown(threadId);
      for (const { text, createdAt } of own) {
        said.push({ text: ownWords(text, cards), at: DateTime.toEpochMillis(createdAt) });
      }
    }
    const { name, result } = detail.job.body;
    return languageOf([
      ...said.toSorted((left, right) => right.at - left.at).map(({ text }) => text),
      ...itemsOf(detail, "note").flatMap(({ body }) => (body.by === "user" ? [body.text] : [])),
      `${name} ${result}`,
    ]);
  });

  /** What the user wrote in the window and the jobs' threads lately, to check quotes against. */
  const usersMessages = Effect.fnUntraced(function* (
    details: ReadonlyArray<JobDetail>,
    caller: { readonly runId: RunId | undefined; readonly answersUser: boolean },
    limit = USER_MESSAGES_READ,
  ) {
    const windowId = yield* agents.currentWindow;
    const threadIds = new Set([
      ...details.flatMap((detail) => detail.runs.map((run) => run.threadId)),
      ...(windowId === null ? [] : [windowId]),
    ]);
    const said: Array<UserMessage> = [];
    for (const threadId of threadIds) {
      if ((yield* projections.getThreadShell(threadId)) === null) continue;
      const { messages } = yield* projections.getThreadRecords(threadId, ["messages"], {
        messageRoles: ["user"],
        recentMessageLimit: limit,
      });
      const own = messages.filter(isUsersOwnMessage);
      if (own.length === 0) continue;
      const { runs } = yield* projections.getThreadRecords(threadId, ["runs"], {
        runIds: [...new Set(own.flatMap(({ runId }) => runId ?? []))],
      });
      const cards =
        threadId === windowId
          ? [
              ...(yield* cardsShown(threadId)),
              ...details.flatMap((detail) =>
                questionsOf(detail).flatMap((item) => cardsOf(item).map(cardAsOptions)),
              ),
            ]
          : [];
      for (const message of own) {
        const run = runs.find(({ id }) => id === message.runId);
        // One of another account, or that no turn has taken yet, is nobody's word here.
        if (run === undefined || !isOwnersRun(run)) continue;
        const at = DateTime.toEpochMillis(message.createdAt);
        const inWindow = threadId === windowId;
        const fromList = isAnswerId(message.id);
        const rest = fromList ? "" : ownWords(message.text, cards);
        const answered =
          inWindow && (rest !== message.text.trim() || message.runId === caller.runId);
        const answers = answered
          ? yield* store.jobsOfOps([
              fromList && message.id.startsWith(JOB_ANSWER_ID_PREFIX)
                ? `user:${message.id.slice(JOB_ANSWER_ID_PREFIX.length)}`
                : `said:${message.id}:`,
            ])
          : [];
        said.push({
          id: message.id,
          threadId,
          text: message.text,
          own: rest,
          at,
          answers,
          now:
            caller.answersUser &&
            message.runId === caller.runId &&
            // Told since that something waits for them, they said nothing to that yet.
            !messages.some(
              (other) =>
                other.runId === message.runId &&
                isTaskApprovalWake(other.id) &&
                DateTime.toEpochMillis(other.createdAt) >= at,
            ),
          ...(inWindow
            ? {
                turn: {
                  from: DateTime.toEpochMillis(run.startedAt ?? run.requestedAt),
                  // One that broke off without an end ended for this when it began.
                  to: isActiveRun(run)
                    ? Infinity
                    : DateTime.toEpochMillis(run.completedAt ?? run.startedAt ?? run.requestedAt),
                },
              }
            : {}),
        });
      }
    }
    return said;
  });

  /** Requests answered with what the user wrote in the window. */
  const passedOn = new Set<string>();

  /** Hands the user's own words to the agent that asked, which goes on at once. */
  const respond = ({
    answers,
    jobId,
    messageId,
    requestId,
    threadId,
  }: Extract<JobEffect, { type: "respond" }>) => {
    passedOn.add(requestId);
    return orchestrator
      .dispatch({
        type: "runtime-request.respond",
        commandId: CommandId.make(`fwai-job-words:${messageId}:${requestId}`),
        threadId: threadId as ThreadId,
        requestId: requestId as RuntimeRequestId,
        answers,
        createdBy: "user",
        creationSource: "web",
      })
      .pipe(
        Effect.asVoid,
        // It was answered elsewhere meanwhile; the words are on record for it all the same.
        Effect.catchCause((cause) =>
          Effect.logInfo("an answer in words was refused", { jobId, cause }),
        ),
      );
  };

  /** The user's messages `message` quotes, the latest where the same words were said again. */
  const quotedIn = Effect.fnUntraced(function* (
    details: ReadonlyArray<JobDetail>,
    message: string,
    runId: RunId | undefined,
  ) {
    const written = yield* usersMessages(details, { runId, answersUser: runId !== undefined });
    const users = written.filter(({ turn }) => turn !== undefined);
    const quoted = users.filter(
      ({ own }) => own !== "" && own.length <= USER_WORDS_MAX && repeats(message, own),
    );
    // Of words said before, only the latest time: the others were about what stood around them.
    return {
      written,
      users,
      said: quoted.some(({ now }) => now) ? quoted.filter(({ now }) => now) : quoted.slice(-1),
    };
  });

  /**
   * Puts on the job's record what `message` quotes of the user's: the Bot sends it to this job's
   * owner, so it is this job's. A card it answers stays open for the Bot to answer (`askForConsent`).
   */
  const recordWords = Effect.fnUntraced(function* (
    before: JobDetail,
    message: string,
    runId: RunId | undefined,
  ) {
    const { written, users, said } = yield* quotedIn([before], message, runId);
    if (said.length === 0) return false;
    const around = yield* wordsAround(said, [before], written);
    const now = yield* Clock.currentTimeMillis;
    const taken = new Set<string>();
    const after = users.reduce((detail, one, index) => {
      const previous = users[index - 1];
      // What they wrote on top of it goes along, whether or not the Bot says so.
      const isMore =
        previous !== undefined && taken.has(previous.id) && isAtOnce(previous, one, around);
      if (!said.includes(one) && !isMore) return detail;
      if (one.own === "" || one.own.length > USER_WORDS_MAX) return detail;
      taken.add(one.id);
      if (isOnRecord(detail, one)) return detail;
      const context = contextOf(detail, one, around);
      if (said.includes(one)) return withNote(detail, one, now, false, context);
      // What follows is not the Bot's to pass on, and maybe of something else.
      const words = heardWords(one.own, "");
      return words === null || itemsOf(detail, "note").some(({ body }) => body.messageId === one.id)
        ? detail
        : withHeard(detail, one, words, now, context);
    }, before);
    if (after === before) return false;
    yield* save(before, progressed(after, now), "said", "bot", now);
    return true;
  });

  /** Ends what runs in those threads of a job; of `parents`, none is told of it as news. */
  const stopThreads = Effect.fnUntraced(function* (
    detail: JobDetail,
    owned: ReadonlySet<ThreadId>,
    parents: ReadonlyArray<ThreadId>,
    key: string,
    reason: string,
  ) {
    const windowId = yield* agents.currentWindow;
    const threadIds = [...new Set([...owned, ...parents])];
    const subagents: Array<OrchestrationV2Subagent> = [];
    for (const parent of new Set([...(windowId === null ? [] : [windowId]), ...parents])) {
      if (threadIds.length === 0 || (yield* projections.getThreadShell(parent)) === null) continue;
      const records = yield* projections.getThreadRecords(parent, ["subagents"], {
        subagentChildThreadIds: threadIds,
      });
      subagents.push(
        ...records.subagents.filter(
          ({ childThreadId, completionDelivery }) =>
            (childThreadId !== null && owned.has(childThreadId)) ||
            (parent !== windowId && UNTOLD.has(completionDelivery?.state)),
        ),
      );
    }
    // One that has just ended by itself would wake its parent too, once that is told.
    for (const task of subagents) {
      if (task.childThreadId === null || owned.has(task.childThreadId)) continue;
      yield* orchestrator
        .dispatch({
          type: "delegated_task.completion-delivery.dispose",
          commandId: CommandId.make(`${key}:${task.childThreadId}:report`),
          parentThreadId: task.threadId,
          taskId: task.id,
        })
        .pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("the end of a job's task may still be told", {
              job: detail.job.id,
              cause,
            }),
          ),
        );
    }
    for (const threadId of owned) {
      const task = subagents.findLast((entry) => entry.childThreadId === threadId);
      yield* Effect.gen(function* () {
        // Its end is no news: the user has just called the work off.
        if (task !== undefined && task.completionDelivery?.state !== "disposed") {
          yield* orchestrator.dispatch({
            type: "delegated_task.completion-delivery.dispose",
            commandId: CommandId.make(`${key}:${threadId}:report`),
            parentThreadId: task.threadId,
            taskId: task.id,
          });
        }
        yield* orchestrator.dispatch({
          type: "thread.stop",
          commandId: CommandId.make(`${key}:${threadId}`),
          threadId,
          reason,
        });
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("a job's thread could not be stopped", {
            job: detail.job.id,
            threadId,
            cause,
          }),
        ),
      );
    }
  });

  const stopStep = (detail: JobDetail, step: string, operationId: string) =>
    stopThreads(
      detail,
      new Set(runningRuns(detail).flatMap((run) => (run.step === step ? [run.threadId] : []))),
      // Its owner has to know that the step is off.
      [],
      `fwai-job-stop:${operationId}`,
      "The user cancelled this step.",
    );

  const stopWork = Effect.fnUntraced(function* (effect: Extract<JobEffect, { type: "stop" }>) {
    const detail = yield* store.detail(effect.jobId);
    if (detail === null) return "";
    const label = jobLabel(detail.job.id);
    yield* stopThreads(
      detail,
      new Set(runningRuns(detail).map((run) => run.threadId)),
      // An owner that is idle would wake to the end of its helper.
      detail.runs.map((run) => run.threadId),
      `fwai-job-stop:${label}:${detail.job.version}`,
      `“${detail.job.body.name}” was ${effect.dropped ? "dropped" : detail.job.judgment === "done" ? "called done" : "stopped"} by the user.`,
    );
    const stopped = (one: JobDetail, more: { halted?: ReadonlyArray<HaltedOutside> } = {}) =>
      one.job.body.ending === undefined
        ? one
        : withJob(one, {}, { ending: { ...one.job.body.ending, stopped: true, ...more } });
    if (!effect.dropped) {
      const at = yield* Clock.currentTimeMillis;
      yield* save(detail, stopped(detail), "stopped", "system", at);
      return "";
    }
    const { going, halted } = yield* outside.stop(detail);
    const now = yield* Clock.currentTimeMillis;
    // What goes on out there is watched until it ends.
    const watched = itemsOf(detail, "wait").reduce(
      (current, wait) =>
        wait.body.url !== undefined && going.includes(wait.body.url)
          ? changeItem(current, wait, { status: "still_running", endedAt: null })
          : current,
      detail,
    );
    const missing = going.filter(
      (url) => !itemsOf(watched, "wait").some(({ body }) => body.url === url),
    );
    const after = missing.reduce(
      (current, url) =>
        withItem(
          current,
          newItem(
            "wait",
            `pr:${url}`,
            "still_running",
            { on: "pr", url, text: SAYS.mayMerge },
            now,
          ),
        ),
      watched,
    );
    const kept = stopped(after, halted.length === 0 ? {} : { halted });
    yield* save(detail, kept, "still-running", "system", now);
    const left = outputsOf(detail)
      .filter(({ body }) => body.state !== "merged")
      .map(({ body }) => body.url);
    return [
      ...(left.length === 0 ? [] : [` Left as they are, tell your user: ${left.join(", ")}.`]),
      ...(going.length === 0
        ? []
        : [` Automation could not be called off and may still run: ${going.join(", ")}.`]),
    ].join("");
  });

  /** Whether the Bot can be woken; `late`: also behind a turn of the user's. */
  const mayWake = Effect.fnUntraced(function* (windowId: ThreadId, now: number, late: boolean) {
    const { runs } = yield* projections.getThreadRecords(windowId, ["runs"], {
      latestRunLimit: 1,
      runStatuses: ["queued", "preparing", "starting", "running", "waiting"],
    });
    const busy = runs.filter((run) => run.status === "queued" || isActiveRun(run));
    if (busy.length > 0) {
      // A wake of its own is under way already: another would only pile up behind it.
      return late && !busy.some((run) => run.userMessageId.startsWith(FWAI_JOB_NOTE_IDS.wake));
    }
    if (late) return true;
    const last = runs.at(-1);
    const ended = last?.completedAt ?? last?.requestedAt;
    return ended === undefined || now - DateTime.toEpochMillis(ended) >= WAKE_AFTER_MS;
  });

  /** Wakes as the runs that delegated the jobs, held together: never as more than any of them. */
  const wakeIdentity = Effect.fnUntraced(function* (
    windowId: ThreadId,
    details: ReadonlyArray<JobDetail>,
  ) {
    const threadIds = details.flatMap((detail) => ownerThread(detail) ?? []);
    if (threadIds.length === 0) return {};
    const { subagents } = yield* projections.getThreadRecords(windowId, ["subagents"], {
      subagentChildThreadIds: threadIds,
    });
    const runIds = [...new Set(subagents.flatMap(({ runId }) => (runId === null ? [] : [runId])))];
    if (runIds.length === 0) return {};
    const { runs } = yield* projections.getThreadRecords(windowId, ["runs"], { runIds });
    return narrowedIdentity(runs);
  });

  const wakeForGaps = Effect.fn("JobService.wakeForGaps")(function* () {
    const windowId = yield* agents.currentWindow;
    if (windowId === null) return;
    const now = yield* Clock.currentTimeMillis;
    const due: Array<{ readonly detail: JobDetail; readonly text: string }> = [];
    const spent: Array<JobDetail> = [];
    let late = false;
    // A dropped job speaks up once more when what ran on outside has ended.
    const jobIds = [...(yield* store.openIds), ...(yield* store.droppedNews)];
    for (const detail of yield* store.details(jobIds)) {
      const { count, lastAt } = yield* store.wakes(
        detail.job.id,
        isOpen(detail) ? detail.job.body.progressAt : (detail.job.closedAt ?? 0),
      );
      // Told once is enough of a dropped job: there is nothing the Bot could do to it.
      const gap = gapOf(detail, lastAt);
      if (gap === null || now - gap.since < WAKE_AFTER_MS) continue;
      if (gap.once === true && (yield* store.wakes(detail.job.id, 0)).count > 0) continue;
      late ||= now - Math.max(gap.since, lastAt ?? 0) >= WAKE_ANYWAY_MS;
      if (!isOpen(detail) || gap.once === true) {
        due.push({ detail, text: gap.text });
        continue;
      }
      if (lastAt !== null && now - lastAt < WAKE_AFTER_MS) continue;
      if (count < WAKES_PER_GAP) due.push({ detail, text: gap.text });
      else if (
        detail.job.body.stalledAt === undefined ||
        detail.job.body.stalledAt < detail.job.body.progressAt
      ) {
        spent.push(detail);
      }
    }
    if (due.length + spent.length === 0) return;
    // A user who keeps talking never leaves the window idle: then the wake waits in line for a turn.
    if (!(yield* mayWake(windowId, now, late))) return;
    for (const detail of spent) {
      const after = withState(withJob(detail, {}, { stalledAt: now }), [], now);
      yield* save(detail, after, "stalled", "system", now);
    }
    if (due.length === 0) return;
    const identity = yield* wakeIdentity(
      windowId,
      due.map(({ detail }) => detail),
    );
    // By the last change: after a crash before it is written down, the same wake again is none.
    const key = `${FWAI_JOB_NOTE_IDS.wake}:${yield* store.revision}`;
    const sent = yield* orchestrator
      .dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(key),
        messageId: MessageId.make(key),
        threadId: windowId,
        text: jobWakeText(due.map(({ text }) => text)),
        attachments: [],
        notification: { source: { kind: "system" }, outcome: "updated", summary: JOB_WAKE_SUMMARY },
        dispatchMode: { type: "queue_after_active" },
        createdBy: "agent",
        creationSource: "server",
        ...identity,
      })
      .pipe(
        Effect.as(true),
        Effect.catchCause((cause) =>
          // The next round tries again.
          Effect.logWarning("fwai Bot could not be woken for its jobs", { cause }).pipe(
            Effect.as(false),
          ),
        ),
      );
    if (!sent) return;
    yield* store.save({
      ops: due.map(({ detail }) => ({
        id: `wake:${key}:${jobLabel(detail.job.id)}`,
        jobId: detail.job.id,
        kind: "wake",
        actor: "system" as const,
        at: now,
      })),
    });
    yield* Effect.logInfo("woke fwai Bot for jobs nobody is on", { jobs: due.length });
  });

  /**
   * The job whose result, question, failure, wake or answer brought the run about; for one that
   * none did, the job the Bot worked on in it.
   */
  const jobBehind = Effect.fnUntraced(function* (run: OrchestrationV2Run) {
    const { messages } = yield* projections.getThreadRecords(run.threadId, ["messages"], {
      messageIds: [run.userMessageId],
    });
    const message = messages[0];
    const source = message?.notification?.source;
    const taskIds = [
      ...(message?.delegatedCompletion?.taskIds ?? []),
      ...(source?.kind === "delegated_task" ? (source.taskIds ?? []) : []),
    ];
    if (taskIds.length === 0) {
      const { userMessageId } = run;
      const operation = /^fwai-job-(?:answer|ask|said):(.+)$/u.exec(userMessageId)?.[1];
      const behind = yield* store.jobsOfOps([
        `wake:${userMessageId}:`,
        `said:${userMessageId}:`,
        ...(operation === undefined ? [] : [`user:${operation}`]),
      ]);
      const jobs = behind.length > 0 ? behind : yield* store.jobsOfOps([`tool:${run.id}:`]);
      return jobs.length === 1 ? jobs[0]! : null;
    }
    const { subagents } = yield* projections.getThreadRecords(run.threadId, ["subagents"], {
      subagentIds: taskIds,
    });
    const jobs = new Set<number>();
    for (const { childThreadId } of subagents) {
      const detail = childThreadId === null ? null : yield* jobOf(childThreadId);
      if (detail !== null) jobs.add(detail.job.id);
    }
    return jobs.size === 1 ? [...jobs][0]! : null;
  });

  /**
   * An unfiled job made only of questions is nothing once they are settled; one whose answer the
   * window has yet to be sent stays until it was.
   */
  const settled = (detail: JobDetail, now: number): JobDetail =>
    detail.job.unfiled &&
    detail.runs.length === 0 &&
    itemsOf(detail, "question").every(
      (item) => item.status !== "open" && item.body.tell === undefined,
    )
      ? withJob(detail, { judgment: "filed", unfiled: false, closedAt: now }, { filedInto: null })
      : detail;

  const told = (detail: JobDetail) =>
    itemsOf(detail, "question").reduce(
      (current, item) =>
        item.body.tell === undefined
          ? current
          : changeItem(current, item, { body: { tell: undefined } }),
      detail,
    );
  /**
   * What is stored of a changed job: put aside, called off or done, it tells nobody an answer any
   * more, not even when it is taken up again.
   */
  const kept = (after: JobDetail, now: number): JobDetail => {
    if (isOpen(after)) return settled(after, now);
    return after.job.judgment === "filed" ? after : told(after);
  };

  /** Jobs with an answer the window has not been sent; those of an earlier start among them. */
  const untold = new Set<number>();
  yield* Effect.flatMap(store.openIds, store.details).pipe(
    Effect.map((details) => {
      for (const detail of details) {
        if (itemsOf(detail, "question").some(({ body }) => body.tell !== undefined)) {
          untold.add(detail.job.id);
        }
      }
    }),
  );

  /** As the user's own message in the window: the cards there and the Bot read the same one. */
  const sendAnswers = Effect.fnUntraced(function* (
    from: { readonly key: string; readonly client: AuthSessionId | undefined } | null,
  ) {
    const windowId = yield* agents.currentWindow;
    if (windowId === null || untold.size === 0) return;
    const now = yield* Clock.currentTimeMillis;
    // One that was filed took its answers along.
    for (const { job } of yield* store.details([...untold])) {
      if (job.body.filedInto != null) untold.add(job.body.filedInto);
    }
    for (const detail of yield* store.details([...untold])) {
      const items = itemsOf(detail, "question").filter(({ body }) => body.tell !== undefined);
      // What was put aside or called off meanwhile keeps the answer and is not stirred by it.
      const keys = isOpen(detail) ? new Set(items.map(({ body }) => body.tell!)) : [];
      for (const key of keys) {
        // The id is the operation's: sent again after a crash, it is the same message.
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(key),
          messageId: MessageId.make(key),
          threadId: windowId,
          text: answerText(items.filter(({ body }) => body.tell === key)),
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          createdBy: "user",
          creationSource: "web",
          // One sent again later comes from no client that is known to be there.
          ...(from?.key === key ? clientFields(from.client) : {}),
        });
      }
      const after = told(detail);
      yield* store.save({
        changes: [{ before: detail, after: isOpen(detail) ? settled(after, now) : after }],
      });
      untold.delete(detail.job.id);
    }
  });
  const trySendAnswers = (from: Parameters<typeof sendAnswers>[0]) =>
    sendAnswers(from).pipe(
      Effect.catchCause((cause) =>
        // The next round tries again.
        Effect.logWarning("an answer from the job list did not reach the window yet", { cause }),
      ),
    );

  /** A note from fwai that starts the Bot's next turn. */
  const tellBot = Effect.fnUntraced(function* (key: string, text: string, detail: JobDetail) {
    const windowId = yield* agents.currentWindow;
    if (windowId === null) return;
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(key),
      messageId: MessageId.make(key),
      threadId: windowId,
      text: jobWakeText([text]),
      attachments: [],
      notification: { source: { kind: "system" }, outcome: "updated", summary: JOB_WAKE_SUMMARY },
      dispatchMode: { type: "queue_after_active" },
      createdBy: "agent",
      creationSource: "server",
      ...(yield* wakeIdentity(windowId, [detail])),
    });
  });

  /**
   * To the owner, as a message of the Bot's would be, so that the Bot hears of its end; false when it
   * takes none. `within`: the run that reads it as it goes on.
   */
  const writeOwner = Effect.fnUntraced(function* (
    detail: JobDetail,
    key: string,
    text: string,
    within?: RunId,
  ) {
    const owner = ownerThread(detail);
    const windowId = yield* agents.currentWindow;
    if (owner === null || windowId === null || !(yield* folders.takesMessages(owner))) return false;
    const language = yield* languageFor(detail);
    return yield* orchestrator
      .dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(key),
        messageId: MessageId.make(key),
        threadId: owner,
        senderThreadId: windowId,
        text: [text, underBrief(detail), ...(language === null ? [] : [language.rule])].join(
          "\n\n",
        ),
        attachments: [],
        dispatchMode:
          within === undefined
            ? { type: "queue_after_active" }
            : { type: "steer_active", targetRunId: within },
        createdBy: "agent",
        creationSource: "server",
        ...(yield* wakeIdentity(windowId, [detail])),
      })
      .pipe(
        Effect.as(true),
        Effect.catchCause((cause) =>
          Effect.logWarning("a job's owner could not be written to", {
            job: detail.job.id,
            cause,
          }).pipe(Effect.as(false)),
        ),
      );
  });

  /** A correction of the Bot's to the owner, in the turn it is at or else its next. */
  const correct = Effect.fnUntraced(function* (
    { jobId, text }: Extract<JobEffect, { type: "correct" }>,
    key: string,
  ) {
    const detail = yield* store.detail(jobId);
    if (detail === null) return;
    const current = yield* ownersRun(detail);
    const told = current !== null && (yield* writeOwner(detail, key, text, current.run.id));
    if (!told) yield* writeOwner(detail, `${key}:next`, text);
  });

  /** Has the stopped owner go on; false when it takes no message. */
  const resume = Effect.fnUntraced(function* (detail: JobDetail, operationId: string) {
    const resumedAt = yield* Clock.currentTimeMillis;
    const resumed = yield* writeOwner(
      detail,
      `${FWAI_JOB_NOTE_IDS.ask}${operationId}:owner`,
      "Your user had stopped this job and now wants it done after all. Go on where you stopped. What you asked them before that is closed, so ask again what you still need.",
    );
    const known = resumed ? yield* store.detail(detail.job.id) : null;
    if (known !== null) {
      yield* save(known, withJob(known, {}, { resumedAt }), "facts", "system", resumedAt);
    }
    return resumed;
  });

  /** The run its owner is at now. */
  const ownersRun = Effect.fnUntraced(function* (detail: JobDetail) {
    const owner = ownerThread(detail);
    if (owner === null || (yield* projections.getThreadShell(owner)) === null) return null;
    const { runs } = yield* projections.getThreadRecords(owner, ["runs"], {
      runStatuses: ["preparing", "starting", "running", "waiting"],
    });
    const run = runs.findLast(isActiveRun);
    return run === undefined ? null : { owner, run };
  });

  /** What the user had been told or asked in the thread right before they wrote. */
  const lastReply = Effect.fnUntraced(function* (threadId: ThreadId, at: number) {
    const { messages } = yield* projections.getThreadRecords(threadId, ["messages"], {
      messageRoles: ["assistant"],
      recentMessageLimit: LAST_READ,
    });
    return (
      messages.findLast(
        ({ createdAt, text }) => text.trim() !== "" && DateTime.toEpochMillis(createdAt) <= at,
      )?.text ?? ""
    );
  });

  const heard = new Set<string>();
  /**
   * Whatever the user says next, in the window, in a thread of a job or on a card, may take back
   * what they agreed to. So each owner that can still act on that reads it before its next action,
   * at once and whether or not the Bot passes it on. It goes on meanwhile: most such words are a
   * "thanks" or of something else, and what they mean is the owner's to judge.
   */
  const hear = Effect.fnUntraced(function* (
    message: OrchestrationV2ConversationMessage,
    {
      before = [],
      isAnswered = false,
    }: {
      /** The jobs as they were until then, where the message has changed them. */
      readonly before?: ReadonlyArray<JobDetail>;
      /** A card's answer, which the agent that asked has got with it. */
      readonly isAnswered?: boolean;
    } = {},
  ) {
    const { id, text, threadId } = message;
    const at = DateTime.toEpochMillis(message.createdAt);
    const inWindow = (yield* agents.currentWindow) === threadId;
    const words = isCardReply(id)
      ? heardOnCard(text)
      : heardWords(text, yield* lastReply(threadId, at));
    // The same message comes again when its turn starts.
    if (words === null || heard.has(id)) return;
    heard.add(id);
    if (heard.size > HEARD_KEPT) heard.delete([...heard][0]!);
    const open = yield* store.details(yield* store.openIds);
    const openedAt = yield* store.openedAt(open.map(({ job }) => job.id));
    const running = new Map<number, OrchestrationV2Run>();
    const keyFor = ({ job }: JobDetail) => `${FWAI_JOB_NOTE_IDS.ask}more:${id}:J${job.id}`;
    // First: a call an owner makes while the message is on its way waits for it.
    for (const detail of open) {
      const until = before.find(({ job }) => job.id === detail.job.id) ?? detail;
      if (!mayStillAct(until, openedAt.get(detail.job.id) ?? 0)) continue;
      const current = yield* ownersRun(detail);
      if (current === null) continue;
      const { owner, run } = current;
      if (threadId === owner && (isAnswered || run.userMessageId === id)) continue;
      // It is on its way into the turn by itself.
      if (threadId === owner && message.runId === run.id) {
        wroteOn(owner, id, words);
        continue;
      }
      wroteOn(owner, keyFor(detail), words);
      running.set(detail.job.id, run);
    }
    const written = inWindow
      ? yield* usersMessages(
          [],
          { runId: message.runId ?? undefined, answersUser: true },
          WORDS_READ,
        )
      : [];
    const index = written.findIndex((one) => one.id === id);
    const [previous, one] = [written[index - 1], written[index]];
    // Written right after words that a job has on record, they are its own too.
    const goesOn = (detail: JobDetail) =>
      one !== undefined &&
      previous !== undefined &&
      isOnRecord(detail, previous) &&
      !isOnRecord(detail, one);
    if (running.size === 0 && !open.some(goesOn)) return;
    const around = one === undefined ? NOTHING_AROUND : yield* wordsAround([one], open, written);
    for (const detail of open) {
      const isMore = goesOn(detail) && words === one!.own && isAtOnce(previous!, one!, around);
      const context = one === undefined ? "" : (askedLastLine(detail, one, around) ?? "");
      const run = running.get(detail.job.id);
      if (!isMore && run === undefined) continue;
      const now = yield* Clock.currentTimeMillis;
      const isKnown =
        (one !== undefined && isOnRecord(detail, one)) ||
        itemsOf(detail, "note").some(({ body }) => body.messageId === id);
      // Whether it is about this job too is for whoever reads it, as for all they say meanwhile.
      const heardNow = isKnown
        ? detail
        : withHeard(
            detail,
            { id, threadId, at },
            words,
            now,
            isMore ? contextOf(detail, one!, around) : context,
          );
      const after = isMore && heardNow !== detail ? progressed(heardNow, now) : heardNow;
      yield* save(detail, after, isMore ? "said" : "facts", isMore ? "user" : "system", now);
      const news = `你的用户 ${clockTime(at)} 又说了一句，在下面的记录里。不一定是说你这件：不是反悔就接着做，不用为它停下，也不用回应；反悔了、要等，就不要做还没做的，已经做了的说清楚做到哪里。你问过的事，答案会另外给你。${IN_TURN} Your user has just written again, in the record below, maybe about something else. Unless it takes back or puts off what they agreed to, go on without a word about it.`;
      const told = run !== undefined && (yield* writeOwner(after, keyFor(detail), news, run.id));
      // Its next action still waits for the words; the message itself comes with its next turn.
      if (!told) yield* writeOwner(after, `${keyFor(detail)}:next`, news);
    }
  });

  /**
   * The nearest thread of a job from this one upwards, or the window; null for the user's own
   * conversations. A task below can be on no record.
   */
  const jobThreadAbove = Effect.fnUntraced(function* (threadId: ThreadId) {
    const windowId = yield* agents.currentWindow;
    const seen = new Set<ThreadId>();
    let above: ThreadId | null = threadId;
    while (above !== null && above !== windowId && !jobThreads.has(above)) {
      if (seen.has(above)) return null;
      seen.add(above);
      const thread: OrchestrationV2AppThread | null = yield* projections.findThread(above);
      above =
        thread?.lineage.relationshipToParent === "subagent" ? thread.lineage.parentThreadId : null;
    }
    return above;
  });

  /** What they answered a card or a permission with, in the words the agent that asked got. */
  const cardReply = Effect.fnUntraced(function* (message: OrchestrationV2ConversationMessage) {
    const { id, threadId } = message;
    const requestId = id.slice(id.indexOf(":") + 1);
    // Theirs from the window, which was heard there.
    if (passedOn.delete(requestId)) return;
    // One of the user's own conversations is no business of the jobs'.
    if ((yield* jobThreadAbove(threadId)) === null) return;
    const request = yield* projections.getRuntimeRequest(threadId, requestId as RuntimeRequestId);
    if (request?.answeredByAccountId !== undefined) return;
    yield* hear(message, { isAnswered: request?.responseCapability?.type !== "message" });
  });

  /** Brings a job that was taken up again under way; what is left for the Bot to do, if anything. */
  const goOn = Effect.fnUntraced(function* (
    effect: Extract<JobEffect, { type: "go_on" }>,
    operationId: string,
  ) {
    const detail = yield* store.detail(effect.jobId);
    if (detail === null) return { resumed: false, left: "" };
    const lost = effect.halted.length === 0 ? [] : yield* outside.restore(detail, effect.halted);
    const resumed = effect.next === "owner" && (yield* resume(detail, operationId));
    return {
      resumed,
      left: [
        ...(effect.next === "nobody" || resumed
          ? []
          : effect.next === "owner"
            ? [" Its owner cannot go on: give it a new one now."]
            : [" Nobody is at it: read it, then have its owner go on or give it a new one now."]),
        ...(lost.length === 0
          ? []
          : [
              ` What runs by itself for it was called off and could not be put back: ${lost.join(", ")}. Tell your user, and see to it.`,
            ]),
      ].join(""),
    };
  });

  /** To the owner in its own thread; when that takes no message, the Bot has to see to it. */
  const passOn = Effect.fnUntraced(function* (
    detail: JobDetail,
    said: { readonly messageId: string; readonly text: string },
    client: AuthSessionId | undefined,
  ) {
    const owner = ownerThread(detail);
    if (owner === null || !(yield* folders.takesMessages(owner))) {
      return yield* tellBot(
        said.messageId,
        `Your user added to ${jobLabel(detail.job.id)} ${detail.job.body.name}: “${clip(said.text, 500)}”. It is recorded, but nobody can be told: give the job a new owner.`,
        detail,
      );
    }
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(said.messageId),
      messageId: MessageId.make(said.messageId),
      threadId: owner,
      text: said.text,
      attachments: [],
      dispatchMode: { type: "queue_after_active" },
      createdBy: "user",
      creationSource: "web",
      ...clientFields(client),
    });
  });

  /** Files what one reply of the window's asks. */
  const fileReply = Effect.fnUntraced(function* (
    run: OrchestrationV2Run,
    reply: Pick<OrchestrationV2ConversationMessage, "id" | "text">,
    /** Only those cards of it, which fwai added. */
    added?: ReadonlySet<string>,
  ) {
    const opId = `questions:${reply.id}${added === undefined ? "" : ":added"}`;
    if ((yield* store.op(opId)) !== null) return;
    const now = yield* Clock.currentTimeMillis;
    const questions = parseInlineOptionsMessage(reply.text)!.questions.filter(
      ({ id }) => added === undefined || added.has(id),
    );
    const named = yield* store.jobsOfItems(
      questions.flatMap(({ id }) => jobQuestionNumbers(id).map(({ item }) => jobNumber(item))),
    );
    const before = yield* store.details([...new Set([...(yield* store.openIds), ...named])]);
    const { jobs, left } = fileQuestions({
      jobs: before,
      questions,
      reply: reply.text,
      messageId: reply.id,
      runId: run.id,
      startedAt: DateTime.toEpochMillis(run.startedAt ?? run.requestedAt),
      byDefault: yield* jobBehind(run),
      now,
    });
    const changed = jobs.flatMap((after, index) =>
      after === before[index] ? [] : [{ before: before[index]!, after }],
    );
    const fresh =
      left.length === 0 ? [] : [unfiledQuestions(left, reply.text, reply.id, run.id, now)];
    // One of the ops carries the reply's own id, so a repeated event files nothing twice.
    const created = yield* store.save({
      creates: fresh.map((detail) => ({
        detail,
        op: { id: opId, kind: "questions", actor: "system" as const, at: now },
      })),
      changes: changed,
      ops: changed.map(({ after }, index) => ({
        id: fresh.length === 0 && index === 0 ? opId : `${opId}:${jobLabel(after.job.id)}`,
        jobId: after.job.id,
        kind: "questions",
        actor: "system" as const,
        at: now,
      })),
    });
    for (const { job } of [...created, ...changed.map(({ after }) => after)]) {
      yield* reconcileOne(job.id);
    }
  });

  /**
   * What the Bot registered to ask in a turn that is over, and its user cannot see: words written
   * before a tool call can reach them as a summary without the options. fwai puts the card under
   * the turn's last words, where the Bot would have.
   */
  const showUnseen = Effect.fnUntraced(function* (
    run: OrchestrationV2Run,
    replies: ReadonlyArray<OrchestrationV2ConversationMessage>,
  ) {
    const unseen = (yield* store.details(yield* store.openIds)).flatMap((detail) =>
      questionsOf(detail)
        .filter((item) => isAnnouncement(item, run.id) && cardsOf(item).length === 0)
        .map((item) => ({ detail, item })),
    );
    if (unseen.length === 0) return;
    const said = replies.map(({ text }) => text).join("\n\n");
    const parts: Array<string> = [];
    const cards = new Set<string>();
    for (const { detail, item } of unseen) {
      const card = cardShown(item, yield* languageFor(detail));
      if (card !== null) {
        cards.add(`i${item.id}`);
        parts.push(card);
        // Without options it was put in words, in the Bot's own where the reply asks anything.
      } else if (questionsIn(said).length === 0 && !plain(said).includes(plain(item.body.text))) {
        parts.push(item.body.text);
      }
    }
    if (parts.length === 0) return;
    const last = replies.findLast(({ text }) => text.trim() !== "");
    const reply = {
      id: last?.id ?? MessageId.make(`fwai-job-card:${run.id}`),
      text: [...(last === undefined ? [] : [last.text.trimEnd()]), ...parts].join("\n\n"),
    };
    const shown = yield* orchestrator
      .dispatch({
        type: "agent_window.reply-completed",
        commandId: CommandId.make(`fwai-job-card:${run.id}`),
        threadId: run.threadId,
        runId: run.id,
        messageId: reply.id,
        text: reply.text.trim(),
      })
      .pipe(
        Effect.as(true),
        // The list of jobs has the question all the same.
        Effect.catchCause((cause) =>
          Effect.logWarning("a question fwai Bot left out could not be shown", { cause }).pipe(
            Effect.as(false),
          ),
        ),
      );
    if (shown && cards.size > 0) yield* fileReply(run, reply, cards);
  });

  const lock = changes.withPermits(1);

  return JobService.of({
    prepareDelegation: Effect.fn("JobService.prepareDelegation")(function* (input) {
      if ((yield* store.op(`delegate:${input.commandId}`)) !== null) return null;
      const wanted = input.job;
      const onStep =
        wanted?.id !== undefined && (wanted.step !== undefined || wanted.review === true);
      if (input.window && !onStep) return yield* prepareOwner(input);
      if (input.window) {
        const detail = yield* store.detail(jobNumber(wanted!.id!));
        if (detail === null || !isOpen(detail)) {
          return yield* refusal(`${wanted!.id} is no open job.`);
        }
        return yield* prepareHelper(input, detail);
      }
      const before = yield* jobOf(input.callerThreadId);
      return before === null ? null : yield* prepareHelper(input, before);
    }, lock),
    reportSteps: Effect.fn("JobService.reportSteps")(function* (threadId, steps, consent) {
      const before = yield* jobOf(threadId);
      if (before === null || !isOpen(before)) {
        return yield* refusal("This thread owns no open job, so there are no steps to record.");
      }
      if (ownerThread(before) !== threadId) {
        return yield* refusal(
          `${jobLabel(before.job.id)} has another owner now. Stop working on it and end your turn.`,
        );
      }
      const now = yield* Clock.currentTimeMillis;
      const reported = yield* Effect.try({
        try: () => reportSteps(before, steps, "owner", now),
        catch: (error) =>
          isRefusal(error)
            ? error
            : new FwaiJobRefusal({ message: "The steps could not be read." }),
      });
      const unseen = itemsOf(reported, "note").filter(
        ({ status, body }) => status === "active" && body.by === "user" && !body.seenByOwner,
      );
      const decided = questionsOf(reported).filter(
        ({ status, body }) => status === "answered" && body.forOwner === true,
      );
      const read = unseen.reduce(
        (detail, note) => changeItem(detail, note, { body: { seenByOwner: true } }),
        reported,
      );
      const told = decided.reduce(
        (detail, item) => changeItem(detail, item, { body: { forOwner: undefined } }),
        read,
      );
      const after =
        consent === undefined
          ? told
          : withJob(
              told,
              {},
              {
                declared: [
                  ...(told.job.body.declared ?? []).filter((one) => one.threadId !== threadId),
                  { threadId, consent },
                ],
              },
            );
      yield* save(before, after, "steps", "owner", now);
      yield* reconcileOne(before.job.id);
      // What it reads is what the job has by now: a merge may have come in with it.
      const latest = (yield* store.detail(before.job.id)) ?? after;
      const language = yield* languageFor(before);
      return {
        job: before.job.body.name,
        ...(language === null ? {} : { language: language.name }),
        open: itemsOf(after, "step").flatMap(({ ref, status, body }) =>
          status === "done" || status === "cancelled"
            ? []
            : [{ key: ref, text: body.text, status }],
        ),
        consent: consentStatus(latest),
        newFromUser: [
          ...unseen.map(({ body }) => noteText(body)),
          ...decided.map((item) => {
            const before = beforeCard(item.body);
            return `${askedInFull(item.body)} → ${item.body.answer}${before === null ? "" : `（${before}）`}`;
          }),
        ],
      };
    }, lock),
    apply: Effect.fn("JobService.apply")(function* (ops, caller) {
      const now = yield* Clock.currentTimeMillis;
      const opens = ops.filter(({ op }) => op === "open").length;
      if (opens === 1 && caller.answersUser && !ops.some(({ op }) => op === "chain")) {
        yield* refuseOneForSeveral(caller.runId);
      }
      const named = ops
        .flatMap((op) => [op.job, op.to])
        .flatMap((id) => (id ? [jobNumber(id)] : []));
      const namedJobs = yield* store.details([...new Set(named)]);
      const chained = yield* store.chainIds(
        namedJobs.flatMap(({ job }) => (job.chainId === null ? [] : [job.chainId])),
      );
      const jobIds = [...new Set([...named, ...chained, ...(yield* store.openIds)])];
      const stored = yield* store.details(jobIds);
      const judged = new Set(
        ops.flatMap((op) =>
          op.job !== undefined && (op.op === "close" || op.op === "review_ok")
            ? [jobNumber(op.job)]
            : [],
        ),
      );
      const trees = new Map<number, string | null>();
      const details: Array<JobDetail> = [];
      for (const detail of stored) {
        const looked = judged.has(detail.job.id) ? yield* withReview(detail) : detail;
        if (looked !== detail) yield* save(detail, looked, "facts", "system", now);
        const current = looked === detail ? detail : (yield* store.detail(detail.job.id))!;
        details.push(current);
        if (ops.some((op) => op.op === "review_ok" && op.job === jobLabel(detail.job.id))) {
          trees.set(detail.job.id, yield* folders.tree(current));
        }
      }
      const before = new Map(details.map((detail) => [detail.job.id, detail]));
      const quotes = ops.flatMap(({ quote }) => (quote === undefined ? [] : [plain(quote)]));
      const about = details.filter(({ job }) => named.includes(job.id));
      const asksConsent = ops.some(({ op, consent }) => op === "ask" && consent !== undefined);
      const written =
        quotes.length === 0 && !asksConsent ? [] : yield* usersMessages(about, caller);
      yield* refuseAskedAgain(ops, written, caller.runId);
      const said = written.filter(({ text }) =>
        quotes.some((quote) => plain(text).includes(quote)),
      );
      const merges = new Map<number, JobFolders.MergedCommits>();
      for (const detail of about) {
        const proofs = ops.filter(
          (op) =>
            op.op === "condition" &&
            op.as === "met" &&
            op.job === jobLabel(detail.job.id) &&
            itemsOf(detail, "condition").some(
              ({ id, body }) => `i${id}` === op.item && body.proof === "system",
            ),
        );
        if (proofs.length === 0 || hasPullRequest(detail)) continue;
        const commits = commitsIn(proofs.map(({ text }) => text ?? "").join("\n"));
        merges.set(detail.job.id, yield* folders.merged(detail, commits));
      }
      const outcome = applyOperations(ops, {
        jobs: before,
        said,
        merges,
        around: quotes.length === 0 ? NOTHING_AROUND : yield* wordsAround(said, about, written),
        runId: caller.runId,
        now,
        separations: yield* store.separations,
        trees,
        windowId: yield* agents.currentWindow,
      });
      if (isRefusal(outcome)) return yield* outcome;
      const key = `${caller.runId}:${yield* store.revision}`;
      const changed = [...outcome.jobs.values()].flatMap((after) => {
        const start = before.get(after.job.id);
        return start === undefined || start === after
          ? []
          : [{ before: start, after: kept(after, now) }];
      });
      const created = yield* store.save({
        creates: outcome.created.map((detail, index) => ({
          detail,
          op: { id: `tool:${key}:new${index}`, kind: "open", actor: "bot", at: now },
        })),
        changes: changed,
        ops: [
          ...outcome.separated.map(({ job, from }) => ({
            id: `apart:${key}:${jobLabel(job)}`,
            jobId: job,
            kind: "apart",
            actor: "user" as const,
            at: now,
            before: { from },
          })),
          ...changed.map(({ after }) => ({
            id: `tool:${key}:${jobLabel(after.job.id)}`,
            jobId: after.job.id,
            // A job changed along with a named one shares its chain.
            kind:
              ops
                .filter((op) => [op.job, op.to].includes(jobLabel(after.job.id)))
                .map((op) => op.op)
                .join(",") || "chain",
            actor: "bot" as const,
            at: now,
          })),
        ],
      });
      for (const { before: start, after } of changed) {
        remember(after);
        if (isOpen(start) && !isOpen(after)) yield* release(after);
      }
      const cameOfIt = new Map<number, string>();
      for (const effect of outcome.effects) {
        if (effect.type === "stop") {
          cameOfIt.set(effect.jobId, yield* stopWork(effect));
          continue;
        }
        if (effect.type === "respond") {
          yield* respond(effect);
          continue;
        }
        if (effect.type === "correct") {
          yield* correct(
            effect,
            `${FWAI_JOB_NOTE_IDS.ask}${key}:J${effect.jobId}:i${effect.item}:correct`,
          );
          continue;
        }
        const { resumed, left } = yield* goOn(effect, `${caller.runId}:J${effect.jobId}:${now}`);
        const goes = resumed ? " Its owner goes on already: send it nothing." : "";
        cameOfIt.set(effect.jobId, `${goes}${left}`);
      }
      for (const { job } of [...changed.map(({ after }) => after), ...created]) {
        yield* reconcileOne(job.id);
      }
      const asked = yield* store.details([
        ...new Set(ops.flatMap((op) => (op.op === "ask" && op.job ? [jobNumber(op.job)] : []))),
        ...created.map(({ job }) => job.id),
      ]);
      return {
        results: outcome.lines.map((line, index) => {
          const { op, job: on, text } = ops[index]!;
          const label = line.startsWith("#")
            ? jobLabel(created[Number(line.slice(1))]!.job.id)
            : on;
          const about = asked.find(({ job }) => jobLabel(job.id) === label);
          if (op === "ask" && about !== undefined) {
            return askedText(about, askedRef(caller.runId, text!));
          }
          if (line.startsWith("#")) {
            const { job } = created[Number(line.slice(1))]!;
            return `${jobLabel(job.id)} is open: ${job.body.name}. Give it an owner with delegate_task and \`job.id\`.`;
          }
          const id = ops[index]!.job;
          return `${line}${id !== undefined && (op === "close" || op === "reopen") ? (cameOfIt.get(jobNumber(id)) ?? "") : ""}`;
        }),
      };
    }, lock),
    applyByUser: Effect.fn("JobService.applyByUser")(function* ({
      operationId,
      jobId,
      action,
      client,
    }) {
      const opId = `user:${operationId}`;
      if ((yield* store.op(opId)) !== null) return;
      const start = yield* store.detail(jobId);
      if (start === null) {
        return yield* new FwaiJobsError({ reason: "not_found", message: "There is no such job." });
      }
      const now = yield* Clock.currentTimeMillis;
      const named = [jobId, ...(action.type === "chain" ? [jobNumber(action.to)] : [])];
      const chained = yield* store.chainIds(
        (yield* store.details(named)).flatMap(({ job }) => job.chainId ?? []),
      );
      const before = new Map(
        (yield* store.details([...new Set([...named, ...chained])])).map((detail) => [
          detail.job.id,
          detail,
        ]),
      );
      const outcome = applyUserAction(action, start, {
        jobs: before,
        now,
        operationId,
      });
      if (isJobsError(outcome)) return yield* outcome;
      // First: one that was settled elsewhere meanwhile refuses, and nothing is written down.
      for (const { threadId, requestId, answers } of outcome.requests) {
        const request = {
          commandId: CommandId.make(`fwai-job-request:${operationId}:${requestId}`),
          threadId: threadId as ThreadId,
          requestId: requestId as RuntimeRequestId,
        };
        yield* orchestrator
          .dispatch(
            answers === null
              ? { type: "thread.user-input.dismiss", ...request }
              : {
                  type: "runtime-request.respond",
                  ...request,
                  answers,
                  createdBy: "user",
                  creationSource: "web",
                },
          )
          .pipe(
            Effect.tapError((cause) =>
              Effect.logInfo("an answer from the job list was refused", { jobId, cause }),
            ),
            Effect.mapError(
              () =>
                new FwaiJobsError({
                  reason: "answered",
                  message: "That question takes no answer any more.",
                }),
            ),
          );
      }
      const changed = [...outcome.jobs.values()].flatMap((after) => {
        const known = before.get(after.job.id);
        return known === undefined || known === after
          ? []
          : [{ before: known, after: kept(after, now) }];
      });
      yield* store.save({
        changes: changed,
        ops: [
          { id: opId, jobId, kind: action.type, actor: "user", at: now },
          ...outcome.separated.map(({ job, from }) => ({
            id: `apart:${opId}`,
            jobId: job,
            kind: "apart",
            actor: "user" as const,
            at: now,
            before: { from },
          })),
        ],
      });
      for (const { before: known, after } of changed) {
        remember(after);
        if (isOpen(known) && !isOpen(after)) yield* release(after);
        if (itemsOf(after, "question").some(({ body }) => body.tell !== undefined)) {
          untold.add(after.job.id);
        }
      }
      const aftermath = Effect.gen(function* () {
        let ask = outcome.ask;
        for (const effect of outcome.effects) {
          if (effect.type === "stop") {
            yield* stopWork(effect);
            continue;
          }
          if (effect.type === "respond") {
            yield* respond(effect);
            continue;
          }
          // Only the Bot withdraws its own words.
          if (effect.type === "correct") continue;
          const { left } = yield* goOn(effect, operationId);
          if (left !== "" && outcome.askIfNeeded !== undefined) {
            ask = `${outcome.askIfNeeded}${left}`;
          }
        }
        if (outcome.stopStep !== undefined) yield* stopStep(start, outcome.stopStep, operationId);
        const after = outcome.jobs.get(jobId)!;
        if (outcome.said !== undefined) yield* passOn(after, outcome.said, client);
        if (ask !== undefined) yield* tellBot(`${FWAI_JOB_NOTE_IDS.ask}${operationId}`, ask, after);
      });
      yield* aftermath.pipe(
        // What the user decided is stored; the rounds and the Bot's list bring the rest about.
        Effect.catchCause((cause) =>
          Effect.logWarning("a change from the job list was not passed on", { jobId, cause }),
        ),
      );
      yield* trySendAnswers({ key: `${JOB_ANSWER_ID_PREFIX}${operationId}`, client });
      for (const { after } of changed) yield* reconcileOne(after.job.id);
      // An answered request changes nothing here by itself: the job is read again from its thread.
      if (outcome.requests.length > 0) yield* reconcileOne(jobId);
    }, lock),
    sendAnswers: lock(trySendAnswers(null)),
    read: Effect.fn("JobService.read")(function* (ids) {
      const now = yield* Clock.currentTimeMillis;
      const records: Array<string> = [];
      for (const id of ids) {
        let detail = yield* store.detail(jobNumber(id));
        // An old number opens the job its work went into.
        const into = detail?.job.body.filedInto;
        if (into != null) detail = yield* store.detail(into);
        if (detail === null) {
          records.push(`There is no job ${id}.`);
          continue;
        }
        const { chainId } = detail.job;
        const chain = yield* store.details(
          yield* store.chainIds(chainId === null ? [] : [chainId]),
        );
        const members = chainMembers(new Map(chain.map((one) => [one.job.id, one])), detail);
        records.push(jobRecord(detail, now, members));
      }
      return records.join("\n\n");
    }),
    find: Effect.fn("JobService.find")(function* (input) {
      const now = yield* Clock.currentTimeMillis;
      const range = yield* findRange(input, now);
      const found = yield* store.search({ ...range, terms: input.terms, limit: FOUND_MAX });
      const recent = yield* store.recentlyEnded({ since: now - FIND_DAYS * DAY_MS });
      return jobsFound({ found, recent, range, all: input.all === true, now });
    }),
    list: Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      const revision = yield* store.revision;
      const jobs = yield* store.details([...(yield* store.openIds), ...(yield* store.parkedIds)]);
      const ended = yield* store.recentlyEnded({ limit: 8, since: now - LIST_ENDED_MS });
      return {
        revision,
        text: jobList(jobs, ended, revision, now),
        content: jobList(jobs, ended, 0, null),
      };
    }).pipe(Effect.withSpan("JobService.list")),
    get: store.detail,
    reconcile: Effect.fn("JobService.reconcile")((jobId) => lock(reconcileOne(jobId))),
    reconcileOpen: Effect.flatMap(store.openIds, reconcileAll).pipe(
      Effect.withSpan("JobService.reconcileOpen"),
    ),
    checkRunning: Clock.currentTimeMillis.pipe(
      Effect.flatMap(store.minuteIds),
      Effect.flatMap(reconcileAll),
      Effect.withSpan("JobService.checkRunning"),
    ),
    checkWaiting: Effect.flatMap(store.openIds, store.details).pipe(
      Effect.map((details) =>
        details.flatMap(({ job }) => (job.state === "waiting_for_user" ? [job.id] : [])),
      ),
      Effect.flatMap(reconcileAll),
      Effect.withSpan("JobService.checkWaiting"),
    ),
    checkOutside: Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      for (const jobId of yield* store.outsideIds) {
        const last = outsideReads.get(jobId);
        if (last !== undefined && now < last.nextAt) continue;
        const detail = yield* store.detail(jobId);
        if (detail === null) continue;
        // Read before the change waits its turn: GitHub can take its time.
        const { facts, failed } = yield* outside.read(detail);
        const failures = failed ? (last?.failures ?? 0) + 1 : 0;
        const wait = Math.min(OUTSIDE_EVERY_MS * 2 ** failures, OUTSIDE_RETRY_MAX_MS);
        // A round comes every fifteen minutes; a little early is still the same round.
        outsideReads.set(jobId, { failures, nextAt: now + wait - 60_000 });
        yield* lock(
          Effect.gen(function* () {
            const before = yield* store.detail(jobId);
            if (before === null) return;
            const at = yield* Clock.currentTimeMillis;
            yield* save(before, foldOutside(before, facts, at), "outside", "system", at);
            yield* reconcileOne(jobId);
          }),
        );
      }
    }).pipe(Effect.withSpan("JobService.checkOutside")),
    releaseIdle: Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      for (const detail of yield* store.details(yield* store.openIds)) {
        const owner = ownerThread(detail);
        if (owner !== null && !JobFolders.keepsFolder(detail, owner, now)) {
          yield* folders.release(detail);
        }
      }
      // Those kept a while longer because the user may want to go on after all.
      const ended = yield* store.recentlyEnded({ since: now - 2 * DAY_MS, limit: LATELY_READ });
      const over = [...ended.map(({ id }) => id), ...(yield* store.parkedIds)];
      for (const detail of yield* store.details(over)) {
        if (detail.job.body.ending !== undefined) yield* folders.release(detail);
      }
    }).pipe(Effect.withSpan("JobService.releaseIdle")),
    wakeForGaps: lock(wakeForGaps()),
    // Runs for every event of a job's threads; the check it leads to is what is worth tracing.
    threadChanged: Effect.fnUntraced(function* (threadId) {
      if (!jobThreads.has(threadId)) return;
      for (const { jobId } of yield* store.ofThread(threadId)) yield* lock(reconcileOne(jobId));
    }),
    threadGone: Effect.fn("JobService.threadGone")(function* (threadId) {
      if (!jobThreads.has(threadId)) return;
      const jobIds = new Set((yield* store.ofThread(threadId)).map(({ jobId }) => jobId));
      for (const jobId of jobIds) yield* lock(reconcileOne(jobId, true));
    }),
    userWrote: Effect.fn("JobService.userWrote")(function* (message) {
      if (message.role !== "user" || !isUsersOwnMessage(message)) return;
      const isReply = isCardReply(message.id);
      if (isReply) yield* cardReply(message);
      const run =
        message.runId === null
          ? undefined
          : yield* projections.getRun(message.threadId, RunId.make(message.runId));
      if (run !== undefined && !isOwnersRun(run)) return;
      if (isAnswerId(message.id)) return isReply ? undefined : yield* hear(message);
      const now = yield* Clock.currentTimeMillis;
      if ((yield* agents.currentWindow) === message.threadId) {
        // One put aside keeps the answer too, and stays where it is.
        const before = yield* store.details([
          ...(yield* store.openIds),
          ...(yield* store.parkedIds),
        ]);
        // Clients name a card by its job, counting those of ended jobs they were sent.
        const over = before.some((detail) =>
          questionsOf(detail).some(({ status }) => status === "open"),
        )
          ? yield* store.details(
              (yield* store.endedPage({ before: null, limit: ENDED_PAGE })).map(({ id }) => id),
            )
          : [];
        const { jobs: after, requests } = answerFromWindow(before, message.text, now, over);
        const refused = new Set<string>();
        for (const { jobId, threadId, requestId, answers } of requests) {
          // Whoever asked goes on at once; the Bot need not pass it on.
          passedOn.add(requestId);
          const sent = yield* orchestrator
            .dispatch({
              type: "runtime-request.respond",
              commandId: CommandId.make(`fwai-job-card:${message.id}:${requestId}`),
              threadId: threadId as ThreadId,
              requestId: requestId as RuntimeRequestId,
              answers: answers!,
              createdBy: "user",
              creationSource: "web",
            })
            .pipe(
              Effect.as(true),
              // Then the Bot, which reads the same message, answers it or says what happened.
              Effect.catchCause((cause) =>
                Effect.logInfo("an answer from a card was refused", { jobId, cause }).pipe(
                  Effect.as(false),
                ),
              ),
            );
          if (!sent) refused.add(requestId);
        }
        for (const [index, detail] of after.entries()) {
          const start = before[index]!;
          if (detail === start) continue;
          // Only what was refused is as if it had not been answered.
          const taken = itemsOf(start, "question").reduce(
            (current, item) =>
              item.body.requestId !== undefined && refused.has(item.body.requestId)
                ? withItem(current, item)
                : current,
            detail,
          );
          if (taken.items.some((item, at) => item !== start.items[at])) {
            yield* save(start, settled(taken, now), "answer", "user", now, `said:${message.id}`);
          }
          yield* reconcileOne(detail.job.id);
        }
        yield* hear(message, { before });
        return;
      }
      const before = yield* jobOf(message.threadId);
      if (before === null || message.text.trim() === "") return;
      if (itemsOf(before, "note").some(({ body }) => body.messageId === message.id)) return;
      const text = clipText(message.text);
      const source = { id: message.id, threadId: message.threadId, text: message.text };
      const noted = withItem(
        before,
        newNote(
          source,
          text,
          now,
          ownerThread(before) === message.threadId,
          message.text.length > USER_WORDS_MAX ? { cut: true } : {},
        ),
      );
      const after = progressed(answerFromThread(noted, message.text, now, message.id), now);
      yield* save(before, after, "said", "user", now);
      if (!isReply) yield* hear(message, { before: [before] });
      yield* reconcileOne(before.job.id);
    }, lock),
    windowRunEnded: Effect.fn("JobService.windowRunEnded")(function* (run) {
      if (run.status !== "completed" || (yield* agents.currentWindow) !== run.threadId) return;
      const { messages } = yield* projections.getThreadRecords(run.threadId, ["messages"], {
        messageRoles: ["assistant"],
        messageRunIds: [run.id],
      });
      const written = messages.filter((message) => !message.streaming);
      for (const reply of written) {
        if (parseInlineOptionsMessage(reply.text) !== null) yield* fileReply(run, reply);
      }
      yield* showUnseen(run, written);
    }, lock),
    questionNumbers: Effect.fn("JobService.questionNumbers")(function* (threadId, requestId) {
      const known = yield* jobOf(threadId);
      if (known === null) return [];
      // The question can be younger than the last look at its thread.
      yield* reconcileOne(known.job.id);
      const detail = yield* store.detail(known.job.id);
      const item =
        detail === null
          ? undefined
          : questionsOf(detail).find(({ body }) => body.requestId === requestId);
      return item === undefined ? [] : questionNumbers(item);
    }, lock),
    passUserWords: Effect.fn("JobService.passUserWords")(function* (threadId, message, runId) {
      const before = yield* jobOf(threadId);
      return before !== null && isOpen(before) && (yield* recordWords(before, message, runId));
    }, lock),
    passedApart: Effect.fn("JobService.passedApart")(function* (threadId, message, runId) {
      const detail = yield* jobOf(threadId);
      if (detail === null || runId === undefined || !isOpen(detail)) return null;
      const { written, said } = yield* quotedIn([detail], message, runId);
      const one = said.at(-1);
      if (one === undefined) return null;
      const around = yield* wordsAround([one], [detail], written);
      return askedApart(detail, one, around).trim() || null;
    }),
    askedFacts: Effect.fn("JobService.askedFacts")(function* (runId) {
      const written = yield* usersMessages([], { runId, answersUser: true }, WORDS_READ);
      const now = written.filter(({ now, turn }) => now && turn !== undefined);
      const first = now[0];
      if (first === undefined) return null;
      const last = now.at(-1)!;
      return askedFactsText(yield* wordsAround([first, last], [], written), first, last);
    }),
    consentFor: Effect.fn("JobService.consentFor")(function* (threadId) {
      const detail = yield* jobOf(threadId);
      return detail === null
        ? null
        : {
            text: consentStatus(detail),
            next: askForConsent(detail, jobLabel(detail.job.id)) ?? heardNext(detail),
          };
    }),
    briefFor: Effect.fn("JobService.briefFor")(function* (threadId) {
      const detail = yield* jobOf(threadId);
      return detail === null ? null : underBrief(detail);
    }),
    answersForUser: Effect.fn("JobService.answersForUser")(function* (threadId, requestId) {
      const above = yield* jobThreadAbove(threadId);
      // What the Bot asks in its own window has the rules of its own questions.
      if (above === null || (yield* agents.currentWindow) === threadId) return null;
      const request = yield* projections.getRuntimeRequest(threadId, requestId as RuntimeRequestId);
      // The tool itself says that there is no such question, or no more.
      if (request?.status !== "pending") return null;
      const known = yield* jobOf(above);
      // The question can be younger than the last look at its thread.
      if (known !== null) yield* reconcileOne(known.job.id);
      const detail = known === null ? null : yield* store.detail(known.job.id);
      const item =
        detail === null
          ? undefined
          : itemsOf(detail, "question").find(({ body }) => body.requestId === requestId);
      // Marked as needing their yes: the Bot answers it only with their words, by fwai_job.
      if (detail !== null && item?.status === "open" && item.body.consent !== undefined) {
        return onlyTheUser(jobLabel(detail.job.id));
      }
      if (detail === null || item?.status !== "open") return null;
      const now = yield* Clock.currentTimeMillis;
      yield* save(
        detail,
        changeItem(detail, item, { body: { byAgent: true } }),
        "facts",
        "bot",
        now,
      );
      return null;
    }, lock),
    taskSeen: Effect.fn("JobService.taskSeen")(function* (task) {
      const { childThreadId } = task;
      if (task.origin !== "app_owned" || childThreadId === null) return;
      if (jobThreads.has(childThreadId) || (yield* agents.currentWindow) !== task.threadId) return;
      const child = yield* projections.getThreadShell(childThreadId);
      // A colleague's approved work has its own record.
      if (child === null || threadMarker(child) !== undefined) return;
      const { runs } = yield* projections.getThreadRecords(childThreadId, ["runs"]);
      const first = runs.findLast((run) => isActiveRun(run));
      if (first === undefined) return;
      const now = yield* Clock.currentTimeMillis;
      const name = clip(task.title ?? child.title, 120);
      const [created] = yield* store.save({
        creates: [
          {
            detail: withRun(newJob({ name, result: name, unfiled: true, now }), {
              id: 0,
              role: "owner",
              step: null,
              attempt: 1,
              threadId: childThreadId,
              startKey: first.id,
              status: "running",
              startedAt: DateTime.toEpochMillis(first.startedAt ?? first.requestedAt),
              endedAt: null,
              wroteCode: false,
              result: null,
              body: {},
            }),
            op: { id: `found:${childThreadId}`, kind: "found", actor: "system", at: now },
          },
        ],
      });
      remember(created!);
    }, lock),
    languageRule: Effect.fn("JobService.languageRule")(function* (threadId) {
      const detail = yield* jobOf(threadId);
      if (detail === null || ownerThread(detail) !== threadId) return null;
      return (yield* languageFor(detail))?.rule ?? null;
    }),
    isJobThread: (threadId) => jobThreads.has(threadId),
    isOwner: (threadId) => [...owners.values()].includes(threadId),
  });
});

export const layer = Layer.effect(JobService, make);
