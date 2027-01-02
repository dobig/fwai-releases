// fwai: reads what is true of a job's threads right now, for `jobFacts.ts` to fold in. Nothing here
// is remembered between reads.
import {
  MessageId,
  type OrchestrationV2AppThread,
  type OrchestrationV2Run,
  type OrchestrationV2RuntimeRequest,
  type OrchestrationV2ThreadShell,
  type OrchestrationV2UserInputQuestion,
  RunId,
  type RuntimeRequestId,
  type ThreadId,
} from "@t3tools/contracts";
import { askedSkill } from "@t3tools/shared/fwaiSkillApproval";
import { visibleThreadPullRequests } from "@t3tools/shared/threadPullRequests";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

import * as FwaiConfirmCards from "../../fwai/confirmCards/FwaiConfirmCards.ts";
import { isActiveRun } from "../../orchestration-v2/CommandPolicy.ts";
import { withoutSecrets } from "../../fwai/secretText.ts";
import { taskApprovalWakeId } from "../../orchestration-v2/fwai/taskApprovalWake.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import { windowVerdict } from "../agentWindowTask.ts";
import * as PersonalAgentService from "../PersonalAgentService.ts";
import type { QuestionFacts, RunFacts, ThreadFacts } from "./jobFacts.ts";
import { itemsOf, type JobDetail, runningRuns } from "./jobModel.ts";
import { SAYS, saysPermission } from "./jobSays.ts";
import type { AskedOfUser } from "./jobState.ts";

type StoreError = ProjectionStore.ProjectionStoreV2Error;

/** An agent asked to decide a permission had its chance once this long passed without a wake. */
const WAKE_GRACE_MS = 2 * 60_000;
/** A question is the user's after this long, also while the agent above is still at work on it. */
const ANSWER_WITHIN_MS = 15_000;
/** An agent that does nothing is about to be woken for the question. */
const WAKING_MS = 2_000;
/** When a question that nobody has answered may have become the user's, for whoever looks again. */
export const questionDueAt = (askedAt: number, now: number): number | null =>
  [WAKING_MS, ANSWER_WITHIN_MS].map((wait) => askedAt + wait).find((at) => at > now) ?? null;
const isAtWork = ({ status }: Pick<OrchestrationV2Run, "status">) =>
  status === "preparing" || status === "starting" || status === "running";

/** Clients fold what is long; nobody reads more of a command than this. */
const DETAIL_MAX = 8_000;

const millis = (at: DateTime.Utc) => DateTime.toEpochMillis(at);
const parsed = (at: string | null | undefined) => {
  const time = at == null ? Number.NaN : Date.parse(at);
  return Number.isNaN(time) ? null : time;
};

/** How a question ended, in words: picked options and typed text, without the question's ids. */
const answerText = (request: OrchestrationV2RuntimeRequest): string | null => {
  if (request.status !== "resolved" || request.answers === undefined) return null;
  const words = Object.values(request.answers).flatMap((answer) =>
    typeof answer === "string"
      ? [answer]
      : Array.isArray(answer)
        ? answer.filter((part): part is string => typeof part === "string")
        : [],
  );
  return words.length === 0 ? "answered" : words.join(", ");
};

export class JobReader extends Context.Service<
  JobReader,
  {
    /** The job's threads as they are; only `threads` when given, all of them otherwise. */
    readonly threads: (detail: JobDetail) => Effect.Effect<ReadonlyArray<ThreadFacts>, StoreError>;
    /** Requests under the job that wait for the user: whoever was asked first did not answer. */
    readonly asked: (
      detail: JobDetail,
      windowId: ThreadId | null,
      now: number,
    ) => Effect.Effect<ReadonlyArray<AskedOfUser>, StoreError>;
    /** The same for one thread, whether or not a job knows it. */
    readonly askedIn: (
      threadId: ThreadId,
      windowId: ThreadId | null,
      now: number,
      /** The thread's job, which knows of a question that was left to the user. */
      detail?: JobDetail | null,
    ) => Effect.Effect<ReadonlyArray<AskedOfUser>, StoreError>;
    /** What an open request of a subagent's question tool asks, part by part. */
    readonly questionParts: (
      threadId: ThreadId,
      requestId: string,
    ) => Effect.Effect<ReadonlyArray<OrchestrationV2UserInputQuestion>, StoreError>;
    /** When any of the job's running threads last wrote something; null when nothing runs. */
    readonly lastNews: (detail: JobDetail) => Effect.Effect<number | null>;
  }
>()("t3/personalAgent/jobs/JobReader") {}

const make = Effect.gen(function* () {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const agents = yield* PersonalAgentService.PersonalAgentService;
  const sql = yield* SqlClient.SqlClient;
  // Optional: only a whole server holds tool calls for its owner.
  const confirmCards = yield* Effect.serviceOption(FwaiConfirmCards.FwaiConfirmCards);
  const cards = Option.isSome(confirmCards) ? confirmCards.value.pending : Effect.succeed([]);

  type Shells = ReadonlyMap<ThreadId, OrchestrationV2ThreadShell | null>;
  const folderOf = (shell: OrchestrationV2ThreadShell | null | undefined) =>
    shell == null ? null : (shell.worktreePath ?? `project:${shell.projectId}`);

  /**
   * Whether files a review's checkpoint holds are its own doing. A checkpoint is what changed in the
   * folder: with others of the job at work there meanwhile, only what the reviewer edited by a tool
   * counts. The rest still shows as changed after the review.
   */
  const changedItself = Effect.fnUntraced(function* (
    detail: JobDetail,
    shells: Shells,
    run: OrchestrationV2Run,
    files: ReadonlyArray<{ readonly path: string }>,
  ) {
    const from = millis(run.startedAt ?? run.requestedAt);
    const to = run.completedAt === null ? Infinity : millis(run.completedAt);
    const folder = folderOf(shells.get(run.threadId));
    const shared = detail.runs.some(
      (other) =>
        other.threadId !== run.threadId &&
        folderOf(shells.get(other.threadId)) === folder &&
        other.startedAt < to &&
        (other.endedAt ?? Infinity) > from,
    );
    if (!shared) return true;
    const { turnItems } = yield* projections.getThreadRecords(run.threadId, ["turnItems"], {
      turnItemRunIds: [run.id],
      turnItemTypes: ["file_change"],
    });
    const edited = turnItems.flatMap((item) =>
      item.type === "file_change"
        ? [item.fileName, ...(item.changes ?? []).map(({ path }) => path)]
        : [],
    );
    return files.some(({ path }) =>
      edited.some((name) => name === path || name.endsWith(`/${path}`)),
    );
  });

  /** The threads a thread is a copy of, nearest first. */
  const copiedFrom = Effect.fnUntraced(function* (shell: OrchestrationV2ThreadShell) {
    const sources = new Set<ThreadId>();
    const sourceOf = ({ lineage }: Pick<OrchestrationV2ThreadShell, "lineage">) =>
      lineage.relationshipToParent === "fork" ? lineage.parentThreadId : null;
    let source = sourceOf(shell);
    while (source !== null && !sources.has(source)) {
      sources.add(source);
      // A copy that was deleted since still says what it was a copy of.
      const next: OrchestrationV2AppThread | null = yield* projections.findThread(source);
      source = next === null ? null : sourceOf(next);
    }
    return [...sources];
  });

  /** What a run wrote with its own tools: all there is to go by where no git keeps checkpoints. */
  const editedBy = Effect.fnUntraced(function* (threadId: ThreadId, run: OrchestrationV2Run) {
    const { turnItems } = yield* projections.getThreadRecords(threadId, ["turnItems"], {
      turnItemRunIds: [run.id],
      turnItemTypes: ["file_change"],
    });
    return turnItems.flatMap((item) =>
      item.type === "file_change"
        ? [item.fileName, ...(item.changes ?? []).map(({ path }) => path)]
        : [],
    );
  });

  const threadsOf = (detail: JobDetail) => [...new Set(detail.runs.map((run) => run.threadId))];

  const runFacts = Effect.fnUntraced(function* (
    detail: JobDetail,
    threadId: ThreadId,
    runs: ReadonlyArray<OrchestrationV2Run>,
    shells: Shells,
  ) {
    const reviews = detail.runs.findLast((run) => run.threadId === threadId)?.role === "review";
    const ended = runs.filter((run) => run.status !== "queued" && !isActiveRun(run));
    const unread = ended.filter((run) => {
      const row = detail.runs.find((known) => known.startKey === run.id);
      return row === undefined || row.status === "running";
    });
    // A finished run whose changed files are not known to the record yet.
    const unwritten = ended.flatMap((run) => {
      const row = detail.runs.find((known) => known.startKey === run.id);
      return row?.wroteCode !== true && run.checkpointId !== null ? [run.checkpointId] : [];
    });
    const { checkpoints } =
      unwritten.length === 0
        ? { checkpoints: [] }
        : yield* projections.getThreadRecords(threadId, ["checkpoints"], {
            checkpointIds: unwritten,
          });
    const filesOf = (run: OrchestrationV2Run) =>
      checkpoints.find(({ id }) => id === run.checkpointId)?.files ?? [];
    // A run ends before its checkpoint is taken, so what it wrote by commands is known later.
    const wrote = reviews ? [] : ended.filter((run) => filesOf(run).length > 0);
    const told = [...new Set([...unread, ...wrote])];
    const { messages } =
      told.length === 0
        ? { messages: [] }
        : yield* projections.getThreadRecords(threadId, ["messages"], {
            messageRoles: ["assistant"],
            messageRunIds: told.map((run) => run.id),
          });
    return yield* Effect.forEach(runs, (run) =>
      Effect.gen(function* () {
        const restarting = unread.includes(run)
          ? yield* orchestrator.restartContinuationPending(run)
          : false;
        const files = filesOf(run);
        const edited = told.includes(run) && !reviews ? yield* editedBy(threadId, run) : [];
        return {
          id: run.id,
          edited,
          files: files.flatMap(({ path, deletions }) => (deletions === 0 ? [path] : [])),
          status: run.status,
          startedAt: millis(run.startedAt ?? run.requestedAt),
          endedAt: run.completedAt === null ? null : millis(run.completedAt),
          restarting,
          result: messages.findLast((message) => message.runId === run.id)?.text ?? null,
          wroteCode:
            files.length > 0 && (!reviews || (yield* changedItself(detail, shells, run, files))),
        } satisfies RunFacts;
      }),
    );
  });

  const questionParts = Effect.fn("JobReader.questionParts")(function* (
    threadId: ThreadId,
    requestId: string,
  ) {
    if ((yield* projections.getThreadShell(threadId)) === null) return [];
    const { turnItems } = yield* projections.getThreadRecords(threadId, ["turnItems"], {
      turnItemRequestIds: [requestId as RuntimeRequestId],
    });
    const item = turnItems.find(
      (entry) => entry.type === "user_input_request" && entry.requestId === requestId,
    );
    return item?.type === "user_input_request" ? item.questions : [];
  });

  const questionFacts = Effect.fnUntraced(function* (
    threadId: ThreadId,
    requests: ReadonlyArray<OrchestrationV2RuntimeRequest>,
  ) {
    if (requests.length === 0) return [];
    const { turnItems } = yield* projections.getThreadRecords(threadId, ["turnItems"], {
      turnItemRequestIds: requests.map((request) => request.id),
    });
    return requests.map((request): QuestionFacts => {
      const item = turnItems.find(
        (entry) => entry.type === "user_input_request" && entry.requestId === request.id,
      );
      const questions = item?.type === "user_input_request" ? item.questions : [];
      return {
        requestId: request.id,
        at: millis(request.createdAt),
        text: questions.map((question) => question.question).join(" / ") || SAYS.question,
        options: questions.length === 1 ? questions[0]!.options.map(({ label }) => label) : [],
        parts: questions.map((question) => ({
          id: question.id ?? question.question,
          text: question.question,
          options: question.options.map(({ label }) => label),
          multiple: question.multiSelect === true,
        })),
      };
    });
  });

  const threads = Effect.fn("JobReader.threads")(function* (detail: JobDetail) {
    const shells: Shells = new Map(
      yield* Effect.forEach(threadsOf(detail), (threadId) =>
        Effect.map(projections.getThreadShell(threadId), (shell) => [threadId, shell] as const),
      ),
    );
    return yield* Effect.forEach(shells, ([threadId, shell]) =>
      Effect.gen(function* () {
        if (shell === null) {
          const open = itemsOf(detail, "question").flatMap(({ status, body }) =>
            status === "open" && body.requestId !== undefined && body.threadId === threadId
              ? [[body.requestId, null] as const]
              : [],
          );
          return {
            threadId,
            exists: false,
            copiedFrom: [],
            runs: [],
            questions: [],
            settled: new Map(open),
            pullRequests: [],
          } satisfies ThreadFacts;
        }
        const { runs, runtimeRequests } = yield* projections.getThreadRecords(
          threadId,
          ["runs", "runtimeRequests"],
          { runtimeRequestStatuses: ["pending"] },
        );
        const pending = runtimeRequests.filter((request) => request.kind === "user_input");
        const settled = new Map<string, string | null>();
        const notTheirs = new Set<string>();
        for (const { status, body } of itemsOf(detail, "question")) {
          const { requestId } = body;
          if (status !== "open" || requestId === undefined || body.threadId !== threadId) continue;
          if (pending.some((request) => request.id === requestId)) continue;
          const request = yield* projections.getRuntimeRequest(
            threadId,
            requestId as RuntimeRequestId,
          );
          if (request?.status === "pending") continue;
          settled.set(requestId, request === undefined ? null : answerText(request));
          if (request?.answeredByAccountId !== undefined) notTheirs.add(requestId);
        }
        return {
          threadId,
          exists: true,
          copiedFrom: yield* copiedFrom(shell),
          runs: yield* runFacts(detail, threadId, runs, shells),
          questions: yield* questionFacts(
            threadId,
            pending.filter(
              (request) =>
                !itemsOf(detail, "question").some(({ body }) => body.requestId === request.id),
            ),
          ),
          settled,
          notTheirs,
          pullRequests: pullRequestFacts(shell),
        } satisfies ThreadFacts;
      }),
    );
  });

  const pullRequestFacts = (shell: OrchestrationV2ThreadShell) =>
    visibleThreadPullRequests(shell.pullRequests ?? []).map((link) => ({
      key: `${link.host}/${link.repository}#${link.number}`.toLowerCase(),
      url: link.url,
      title: link.snapshot?.title ?? null,
      state: link.snapshot?.state ?? null,
      checks: link.snapshot?.checksState ?? null,
      mergedAt: parsed(link.snapshot?.mergedAt),
    }));

  /**
   * Whether the agent that was woken with `messageId` ended that turn; also when none came. For a
   * question it has less time, and none while it only waits itself: then no wake reaches it.
   */
  const hadItsTurn = Effect.fnUntraced(function* (
    threadId: ThreadId,
    messageId: MessageId,
    askedAt: number,
    now: number,
    question: boolean,
  ) {
    // Whoever delegated the work is gone, so the question is the user's.
    if ((yield* projections.getThreadShell(threadId)) === null) return true;
    const { messages } = yield* projections.getThreadRecords(threadId, ["messages"], {
      messageIds: [messageId],
    });
    const runId = messages[0]?.runId ?? null;
    const run = runId === null ? undefined : yield* projections.getRun(threadId, RunId.make(runId));
    if (run !== undefined && run.status !== "queued" && !isActiveRun(run)) return true;
    if (!question) return run === undefined && now - askedAt >= WAKE_GRACE_MS;
    if (now - askedAt >= ANSWER_WITHIN_MS) return true;
    const { runs } = yield* projections.getThreadRecords(threadId, ["runs"]);
    return !runs.some(isAtWork) && now - askedAt >= WAKING_MS;
  });

  const askedIn = Effect.fn("JobReader.askedIn")(function* (
    threadId: ThreadId,
    windowId: ThreadId | null,
    now: number,
    detail: JobDetail | null = null,
  ) {
    const waiting: Array<AskedOfUser> = [];
    // Written down but not sent yet, or gone since: it asks nothing.
    if ((yield* projections.getThreadShell(threadId)) === null) return waiting;
    const { thread, runs, runtimeRequests, turnItems } = yield* projections.getThreadRecords(
      threadId,
      ["runs", "runtimeRequests", "turnItems"],
      {
        runtimeRequestStatuses: ["pending"],
        turnItemTypes: ["secret_request", "approval_request"],
      },
    );
    // What a run asked ends with it, also where nothing recorded that.
    const active = new Set(runs.flatMap((run) => (isActiveRun(run) ? [run.id] : [])));
    if (active.size === 0) return waiting;
    for (const item of turnItems) {
      if (item.type !== "secret_request" || item.secretStatus !== "pending") continue;
      if (item.runId === null || !active.has(item.runId)) continue;
      waiting.push({
        id: item.id,
        kind: "secret",
        since: millis(item.startedAt ?? item.updatedAt),
        what: item.label,
        threadId,
        question: false,
      });
    }
    for (const card of yield* cards) {
      // A colleague's work has cards of its own in the window.
      if (card.threadId !== threadId || card.agentWorkRequest === true) continue;
      waiting.push({
        id: card.cardId,
        kind: "confirm",
        since: parsed(card.createdAt) ?? now,
        what: saysPermission("permission"),
        detail: card.summary,
        threadId,
        question: false,
      });
    }
    for (const request of runtimeRequests) {
      if (request.kind === "dynamic_tool_call" || request.kind === "auth_refresh") continue;
      const since = millis(request.createdAt);
      const parent = thread.lineage.parentThreadId;
      const question =
        detail === null
          ? undefined
          : itemsOf(detail, "question").find(({ body }) => body.requestId === request.id);
      const what =
        request.kind === "user_input"
          ? (question?.body.text ?? SAYS.question)
          : saysPermission(request.kind);
      // It only repeats what a task below asks, and is being closed for that.
      if (question?.body.into !== undefined) continue;
      const verdict =
        windowId === null
          ? null
          : yield* windowVerdict(projections, threadId, windowId, request.id, agents).pipe(
              // A thread above it is gone, so the window cannot decide: the user does.
              Effect.catchTags({
                ProjectionStoreThreadNotFoundError: () => Effect.succeed(null),
              }),
            );
      const wake =
        request.kind === "user_input"
          ? parent === null
            ? null
            : {
                threadId: parent,
                messageId: MessageId.make(
                  `message:delegated-task-question:${parent}:${request.id}`,
                ),
              }
          : verdict?.kind === "decide" && windowId !== null
            ? { threadId: windowId, messageId: taskApprovalWakeId(request) }
            : null;
      if (
        wake === null ||
        question?.body.leftToUser === true ||
        (yield* hadItsTurn(
          wake.threadId,
          wake.messageId,
          since,
          now,
          request.kind === "user_input",
        ))
      ) {
        const question = request.kind === "user_input";
        const asks = turnItems.find(
          (item) => item.type === "approval_request" && item.requestId === request.id,
        );
        const skill = asks?.type === "approval_request" ? askedSkill(asks.reason) : null;
        const prompt =
          skill ?? (asks?.type === "approval_request" ? asks.prompt?.trim() : undefined);
        waiting.push({
          id: request.id,
          kind: question ? "question" : "approval",
          since,
          what: skill === null ? what : saysPermission("skill"),
          ...(prompt === undefined || prompt === ""
            ? {}
            : { detail: withoutSecrets(prompt.slice(0, DETAIL_MAX)) }),
          threadId,
          question,
        });
      }
    }
    return waiting;
  });

  const asked = Effect.fn("JobReader.asked")(function* (
    detail: JobDetail,
    windowId: ThreadId | null,
    now: number,
  ) {
    const threadIds = [...new Set(runningRuns(detail).map((run) => run.threadId))];
    const waiting = yield* Effect.forEach(threadIds, (threadId) =>
      askedIn(threadId, windowId, now, detail),
    );
    return waiting.flat();
  });

  const lastNews = Effect.fn("JobReader.lastNews")(
    function* (detail: JobDetail) {
      const running = runningRuns(detail);
      if (running.length === 0) return null;
      // Each run by itself: ordinals count within a thread, so a long one would hide a new one.
      const news = yield* Effect.forEach(running, ({ startKey, startedAt }) =>
        sql<{ readonly at: string | null }>`
          SELECT MAX(updated_at) AS at FROM (
            SELECT updated_at FROM orchestration_v2_projection_turn_items
            WHERE run_id = ${startKey} ORDER BY ordinal DESC LIMIT 20
          )`.pipe(Effect.map((rows) => parsed(rows[0]?.at) ?? startedAt)),
      );
      return Math.max(...news);
    },
    Effect.orElseSucceed(() => null),
  );

  return JobReader.of({ threads, asked, askedIn, questionParts, lastNews });
});

export const layer = Layer.effect(JobReader, make);
