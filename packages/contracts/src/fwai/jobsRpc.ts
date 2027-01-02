// fwai: how the user's own clients read and change fwai Bot's jobs (dobig/fwai_code#1095). The jobs
// are on the Bot's computer only; collaborators reach none of this. Times are epoch milliseconds.
import * as Schema from "effect/Schema";
import { Rpc } from "effect/rpc";

import {
  type AuthEnvironmentScope,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  EnvironmentAuthorizationError,
} from "../auth.ts";
import { MessageId, ProjectId, ThreadId, TrimmedNonEmptyString } from "../baseSchemas.ts";
import { ProviderInstanceId } from "../providerInstance.ts";
import { FwaiJobAsks } from "./jobAsks.ts";
import { FWAI_JOB_TEXT_MAX, FwaiJobId, FwaiJobState, FwaiJobStepStatus } from "./jobs.ts";

/** `i12`: one thing a job holds, such as a question or a condition. */
export const FwaiJobItemId = Schema.String.check(Schema.isPattern(/^i[1-9]\d{0,9}$/u));
export type FwaiJobItemId = typeof FwaiJobItemId.Type;

const text = (max: number) => TrimmedNonEmptyString.check(Schema.isMaxLength(max));
const Text = text(FWAI_JOB_TEXT_MAX);
const Flag = Schema.optional(Schema.Literal(true));

const FwaiJobRole = Schema.Literals(["owner", "helper", "review"]);
export type FwaiJobRole = typeof FwaiJobRole.Type;

/**
 * Something fwai itself says of a job, for the client to put in the reader's language. It stands
 * beside the same in English, which a client that does not know the code shows.
 */
export const FwaiJobSaying = Schema.Struct({
  code: Schema.String,
  /** What it names: links, a date, a job's number, a kind of permission. */
  value: Schema.optional(Schema.String),
});
export type FwaiJobSaying = typeof FwaiJobSaying.Type;
const Saying = Schema.optional(FwaiJobSaying);

/**
 * One question of an options block in the Bot's window, so its card there closes with the job's. A
 * block that asks for several jobs is with each of them, and closed once it is with all.
 */
const FwaiJobWindowQuestion = Schema.Struct({
  messageId: MessageId,
  /** The block's `id`. */
  question: Schema.String,
  status: Schema.Literals(["open", "answered", "dropped"]),
  answer: Schema.optional(Schema.String),
});
export type FwaiJobWindowQuestion = typeof FwaiJobWindowQuestion.Type;

/** A job as a list shows it. */
export const FwaiJobSummary = Schema.Struct({
  id: FwaiJobId,
  /** Goes up with every change; of two copies the higher one is newer. */
  version: Schema.Number,
  name: Schema.String,
  /** The first job of the chain it is on. */
  chain: Schema.NullOr(FwaiJobId),
  state: FwaiJobState,
  reason: Schema.NullOr(Schema.String),
  /** The reason in codes, when fwai gives it. */
  reasonAs: Schema.optional(Schema.Array(FwaiJobSaying)),
  stateSince: Schema.Number,
  /** When what runs was last looked at. */
  checkedAt: Schema.Number,
  lastActiveAt: Schema.Number,
  /** Since when the oldest thing waits for the user. */
  waitingSince: Schema.NullOr(Schema.Number),
  openQuestions: Schema.Number,
  /** Agents at work on it now. */
  runningCount: Schema.Number,
  /** What is being done, or what came of it last. */
  progress: Schema.optional(Schema.String),
  unmetConditions: Schema.Number,
  /** Done, and the user has not looked at it since. */
  unread: Flag,
  /** Something runs, and nothing was heard from it for long. */
  maybeStuck: Flag,
  newActivityAfterDone: Flag,
  /** Found outside every job; the Bot will say where it belongs. */
  unfiled: Flag,
  /** The thread that does it; null while nobody was given it. */
  owner: Schema.NullOr(
    Schema.Struct({
      threadId: ThreadId,
      /** Absent when the thread was deleted. */
      providerInstanceId: Schema.optional(ProviderInstanceId),
      projectId: Schema.optional(ProjectId),
      projectName: Schema.optional(Schema.String),
    }),
  ),
  windowQuestions: Schema.optional(Schema.Array(FwaiJobWindowQuestion)),
});
export type FwaiJobSummary = typeof FwaiJobSummary.Type;

/**
 * Rows per state over all jobs, and of the done ones those the user has not opened. A chain is one
 * row with one state, that of the job of its that needs the user most.
 */
export const FwaiJobCounts = Schema.Record(
  Schema.Union([FwaiJobState, Schema.Literals(["unread", "total"])]),
  Schema.Number,
);
export type FwaiJobCounts = typeof FwaiJobCounts.Type;

/** Where the next page of ended jobs starts. */
const FwaiJobCursor = Schema.Struct({ lastActiveAt: Schema.Number, id: FwaiJobId });
export type FwaiJobCursor = typeof FwaiJobCursor.Type;

const FwaiJobsSettledFields = {
  /** Questions of the window that belong to no job any more, so that their cards close too. */
  settledQuestions: Schema.optional(Schema.Array(FwaiJobWindowQuestion)),
};

/** Everything at first and after each reconnect, then only what changed. */
export const FwaiJobsEvent = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("snapshot"),
    /** The open and parked jobs, the latest ended ones, and whatever shares a chain with them. */
    jobs: Schema.Array(FwaiJobSummary),
    counts: FwaiJobCounts,
    older: Schema.NullOr(FwaiJobCursor),
    ...FwaiJobsSettledFields,
  }),
  Schema.Struct({
    type: Schema.Literal("changed"),
    jobs: Schema.Array(FwaiJobSummary),
    /** Went into another job, or were none. */
    removed: Schema.Array(FwaiJobId),
    counts: FwaiJobCounts,
    ...FwaiJobsSettledFields,
  }),
]);
export type FwaiJobsEvent = typeof FwaiJobsEvent.Type;

const FwaiJobEndedState = Schema.Literals(["done", "unread", "dropped"]);
export const FwaiJobsOlderInput = Schema.Struct({
  before: Schema.NullOr(FwaiJobCursor),
  state: Schema.optional(FwaiJobEndedState),
});
export type FwaiJobsOlderInput = typeof FwaiJobsOlderInput.Type;
export const FwaiJobsPage = Schema.Struct({
  jobs: Schema.Array(FwaiJobSummary),
  older: Schema.NullOr(FwaiJobCursor),
});
export type FwaiJobsPage = typeof FwaiJobsPage.Type;

/** A question to the user; a subagent's may have several parts, any other has one. */
export const FwaiJobQuestion = Schema.Struct({
  item: FwaiJobItemId,
  status: Schema.Literals(["open", "answered", "dropped"]),
  askedAt: Schema.Number,
  answer: Schema.optional(Schema.String),
  /** The step it holds up, in words. */
  step: Schema.optional(Schema.String),
  /** The thread whose question tool asked; absent for the Bot's own questions. */
  threadId: Schema.optional(ThreadId),
  parts: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      text: Schema.String,
      textAs: Saying,
      multiple: Schema.Boolean,
      /** Empty: only words answer it. */
      options: Schema.Array(
        Schema.Struct({
          label: Schema.String,
          description: Schema.optional(Schema.String),
          recommended: Flag,
        }),
      ),
    }),
  ),
});
export type FwaiJobQuestion = typeof FwaiJobQuestion.Type;

export const FwaiJobTimelineEntry = Schema.Struct({
  id: Schema.String,
  /**
   * `step`: one the owner or fwai wrote down. `run`: a turn of the owner, what is left to show when
   * it reports no steps. The others are moments.
   */
  kind: Schema.Literals(["step", "run", "question", "pull_request", "opened", "closed"]),
  text: Schema.String,
  textAs: Saying,
  /** What came of it. */
  note: Schema.optional(Schema.String),
  noteAs: Saying,
  /** `left_open`: under way when whoever did it ended, and nobody said what came of it. */
  status: Schema.Union([FwaiJobStepStatus, Schema.Literal("left_open")]),
  startedAt: Schema.NullOr(Schema.Number),
  endedAt: Schema.NullOr(Schema.Number),
  attempt: Schema.Number,
  /** Who works on it, when that is not the owner. */
  by: Schema.optional(
    Schema.Struct({ role: FwaiJobRole, threadId: ThreadId, title: Schema.String }),
  ),
  /** The step it is part of. */
  parentId: Schema.optional(Schema.String),
  /** Waits for the user's answer. */
  waiting: Flag,
});
export type FwaiJobTimelineEntry = typeof FwaiJobTimelineEntry.Type;

/** All there is to one job; read when the user opens it. */
export const FwaiJobRecord = Schema.Struct({
  job: FwaiJobSummary,
  /** What the user wants. */
  result: Schema.String,
  resultAs: Saying,
  outcome: Schema.optional(Schema.String),
  /** The jobs on its chain in order, itself among them; only itself when it is on none. */
  chain: Schema.Array(FwaiJobSummary),
  questions: Schema.Array(FwaiJobQuestion),
  /** Permissions and secrets its agents wait for, answered in those threads. */
  approvals: Schema.Array(
    Schema.Struct({
      threadId: ThreadId,
      what: Schema.String,
      whatAs: Saying,
      /** The command, file or call itself, without what looks like a secret. */
      detail: Schema.optional(Schema.String),
      since: Schema.Number,
      /** The `FwaiJobAsk` it is, so that it can be answered here. */
      ask: Schema.optional(Schema.String),
    }),
  ),
  conditions: Schema.Array(
    Schema.Struct({
      item: FwaiJobItemId,
      text: Schema.String,
      status: Schema.Literals(["unmet", "met", "withdrawn", "waived"]),
      source: Schema.Literals(["user", "bot", "default"]),
      /** What shows it. */
      evidence: Schema.optional(Schema.String),
      evidenceAs: Saying,
      /** The job has pull requests, and fwai ticks it from them; nobody else can. */
      automatic: Flag,
    }),
  ),
  /** What the user asked and decided, and the Bot's own decisions. */
  notes: Schema.Array(
    Schema.Struct({
      item: FwaiJobItemId,
      text: Schema.String,
      byUser: Schema.Boolean,
      at: Schema.Number,
      status: Schema.Literals(["active", "superseded", "withdrawn"]),
    }),
  ),
  waits: Schema.Array(
    Schema.Struct({
      item: FwaiJobItemId,
      text: Schema.String,
      textAs: Saying,
      url: Schema.optional(Schema.String),
      until: Schema.optional(Schema.Number),
      seen: Schema.optional(Schema.String),
      seenAs: Saying,
      /** The job was dropped and this goes on outside all the same. */
      stillRunning: Flag,
    }),
  ),
  outputs: Schema.Array(
    Schema.Struct({
      item: FwaiJobItemId,
      type: Schema.Literals(["pr", "issue", "file"]),
      url: Schema.String,
      text: Schema.String,
      state: Schema.optional(Schema.String),
    }),
  ),
  timeline: Schema.Array(FwaiJobTimelineEntry),
  /** Every thread that worked on it, the owner first. */
  people: Schema.Array(
    Schema.Struct({
      threadId: ThreadId,
      role: FwaiJobRole,
      title: Schema.String,
      status: Schema.Literals(["running", "ok", "failed", "stopped", "lost"]),
      /** The thread is gone, so it cannot be opened. */
      deleted: Flag,
    }),
  ),
  /** The code changed after its review. */
  staleReview: Flag,
  /** Why that needs no new one. */
  reviewOkReason: Schema.optional(Schema.String),
});
export type FwaiJobRecord = typeof FwaiJobRecord.Type;

export const FwaiJobAnswer = Schema.Struct({
  item: FwaiJobItemId,
  parts: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      picks: Schema.Array(Schema.String),
      other: Schema.optional(Text),
    }),
  ).check(Schema.isMinLength(1)),
});
export type FwaiJobAnswer = typeof FwaiJobAnswer.Type;

const action = <Type extends string, Fields extends Schema.Struct.Fields>(
  type: Type,
  fields: Fields,
) => Schema.Struct({ type: Schema.Literal(type), ...fields });

export const FwaiJobAction = Schema.Union([
  /** `was` is what the user saw: if it has changed since, nothing is written. */
  action("rename", { name: text(120), was: Schema.String }),
  action("set_result", { result: Text, was: Schema.String }),
  action("add_condition", { text: Text }),
  action("set_condition", {
    item: FwaiJobItemId,
    as: Schema.Literals(["met", "withdrawn", "waived"]),
  }),
  /** Several at once are one message to the Bot. */
  action("answer", {
    answers: Schema.Array(FwaiJobAnswer).check(Schema.isMinLength(1), Schema.isMaxLength(20)),
  }),
  action("dismiss_question", { item: FwaiJobItemId }),
  /** One more thing the user wants, for whoever does the job. */
  action("say", { text: Text }),
  /** `done` waives what is missing. */
  action("close", { as: Schema.Literals(["done", "parked", "dropped"]) }),
  /** Also takes up a parked or dropped job again, and tries a failed one again. */
  action("go_on", {}),
  /** Ends what runs now and parks the job, so that the Bot does not start it again. */
  action("stop", {}),
  action("cancel_step", { step: Schema.String }),
  action("chain", { to: FwaiJobId }),
  action("unchain", {}),
  action("seen", {}),
]);
export type FwaiJobAction = typeof FwaiJobAction.Type;

export const FwaiJobsApplyInput = Schema.Struct({
  /** Made up by the client: the same one again changes nothing. */
  operationId: text(100),
  job: FwaiJobId,
  action: FwaiJobAction,
});
export type FwaiJobsApplyInput = typeof FwaiJobsApplyInput.Type;

export class FwaiJobsError extends Schema.TaggedError<FwaiJobsError>()("FwaiJobsError", {
  /**
   * `changed`: it is no longer what the user saw. `ended`: the job is not open. `answered`: the
   * question is settled already. `refused`: the message says why, in English.
   */
  reason: Schema.Literals(["not_found", "changed", "ended", "answered", "refused", "failed"]),
  message: Schema.String,
}) {}

/**
 * How the ids of fwai's own notes to the Bot in its window begin. They start a turn, and are for
 * the Bot alone: no client shows one.
 */
export const FWAI_JOB_NOTE_IDS = {
  wake: "fwai-agent-jobs",
  ask: "fwai-job-ask:",
  said: "fwai-job-said:",
} as const;

/** Begins the id of the user's message in the window that fwai writes from an answer in the list. */
export const FWAI_JOB_ANSWER_ID = "fwai-job-answer:";

export const FWAI_JOBS_WS_METHODS = {
  jobsSubscribe: "fwai.jobs.subscribe",
  jobsOlder: "fwai.jobs.older",
  jobsGet: "fwai.jobs.get",
  jobsApply: "fwai.jobs.apply",
  jobsAsks: "fwai.jobs.asks",
} as const;

const M = FWAI_JOBS_WS_METHODS;
const error = Schema.Union([FwaiJobsError, EnvironmentAuthorizationError]);

export const FWAI_JOBS_RPCS = [
  Rpc.make(M.jobsSubscribe, {
    payload: Schema.Struct({}),
    success: FwaiJobsEvent,
    error,
    stream: true,
  }),
  Rpc.make(M.jobsOlder, { payload: FwaiJobsOlderInput, success: FwaiJobsPage, error }),
  /** An old number answers with the job its work went into. */
  Rpc.make(M.jobsGet, {
    payload: Schema.Struct({ job: FwaiJobId }),
    success: FwaiJobRecord,
    error,
  }),
  Rpc.make(M.jobsApply, {
    payload: FwaiJobsApplyInput,
    success: Schema.Struct({ job: FwaiJobSummary }),
    error,
  }),
  Rpc.make(M.jobsAsks, {
    payload: Schema.Struct({}),
    success: FwaiJobAsks,
    error,
    stream: true,
  }),
] as const;

/** The owner's sessions only: no method is in `ThreadAccessPolicy`'s collaborator allowlist. */
export const FWAI_JOBS_RPC_SCOPES = {
  [M.jobsSubscribe]: AuthOrchestrationReadScope,
  [M.jobsOlder]: AuthOrchestrationReadScope,
  [M.jobsGet]: AuthOrchestrationReadScope,
  [M.jobsApply]: AuthOrchestrationOperateScope,
  [M.jobsAsks]: AuthOrchestrationReadScope,
} as const satisfies Record<(typeof M)[keyof typeof M], AuthEnvironmentScope>;
