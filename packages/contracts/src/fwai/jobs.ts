// fwai: fwai Bot's jobs. A job is one result the user wants, followed to its end; code calls it a
// job because a "task" here is a subagent (dobig/fwai_code#1085).
import * as Schema from "effect/Schema";

import { TrimmedNonEmptyString } from "../baseSchemas.ts";

/** `J12`: what the user, the Bot and the tools call a job. */
export const FwaiJobId = Schema.String.check(Schema.isPattern(/^J[1-9]\d{0,8}$/u));
export type FwaiJobId = typeof FwaiJobId.Type;

/** What a job shows. The first four are open, the one that needs attention most winning. */
export const FwaiJobState = Schema.Literals([
  "waiting_for_user",
  "error",
  "running",
  "external",
  "done",
  "parked",
  "dropped",
]);
export type FwaiJobState = typeof FwaiJobState.Type;

export const FwaiJobStepStatus = Schema.Literals([
  "planned",
  "running",
  "done",
  "failed",
  "cancelled",
]);
export type FwaiJobStepStatus = typeof FwaiJobStepStatus.Type;

const text = (max: number) => TrimmedNonEmptyString.check(Schema.isMaxLength(max));
export const FWAI_JOB_TEXT_MAX = 2_000;
const Name = text(120);
const Text = text(FWAI_JOB_TEXT_MAX);
const Names = Schema.Array(Name).check(Schema.isMaxLength(12));

/**
 * Who ticks a condition: fwai once the job's pull requests are merged with no check failing, the Bot
 * on what it looked at, or the user.
 */
export const FwaiJobConditionProof = Schema.Literals(["merged", "bot", "user"]);
export type FwaiJobConditionProof = typeof FwaiJobConditionProof.Type;

/** A condition in words, or with who ticks it and whether the user set it. */
export const FwaiJobConditionInput = Schema.Union([
  Text,
  Schema.Struct({
    text: Text,
    proof: Schema.optional(FwaiJobConditionProof),
    byUser: Schema.optional(Schema.Boolean),
  }),
]);
export type FwaiJobConditionInput = typeof FwaiJobConditionInput.Type;
const Conditions = Schema.Array(FwaiJobConditionInput).check(Schema.isMaxLength(12));

/** `delegate_task`'s `job`: which job the task works on. */
export const FwaiDelegateJobInput = Schema.Struct({
  id: Schema.optional(FwaiJobId),
  name: Schema.optional(Name),
  result: Schema.optional(Text),
  conditions: Schema.optional(Conditions),
  aliases: Schema.optional(Names),
  covers: Schema.optional(Schema.Array(Text).check(Schema.isMinLength(1), Schema.isMaxLength(12))),
  together: Schema.optional(Schema.Union([Schema.Boolean, Name])),
  step: Schema.optional(Name),
  review: Schema.optional(Schema.Boolean),
});
export type FwaiDelegateJobInput = typeof FwaiDelegateJobInput.Type;

export const FwaiJobStepInput = Schema.Struct({
  key: Name,
  text: Schema.optional(text(200)),
  status: Schema.Literals(["planned", "running", "done", "cancelled"]),
  note: Schema.optional(text(500)),
  under: Schema.optional(Name),
});
export type FwaiJobStepInput = typeof FwaiJobStepInput.Type;

/** Spread into `delegate_task`'s input. Taken out of what agents see while jobs are off. */
export const FwaiDelegateJobFields = {
  job: Schema.optional(FwaiDelegateJobInput).annotate({
    description:
      "fwai Bot's window: `name`, `result`, `conditions`, `aliases` open a job this task will own, with `covers`: what of your user's message it does, one entry for each thing that could be finished and handed over by itself. Each of `conditions` is text, or `{text, proof, byUser}` as fwai_job's `condition` says. A job has one entry; what has more is several jobs, each delegated on its own. Steps, files or places of one result are one entry. `together` true on each of several jobs of this turn your user wants kept together ('这两件放一起', 'keep them together'): they stay separate jobs and fwai links them; with two such sets in one message, a short name for each set instead of true. `id` gives an open job a new owner. A job's owner: `step`, the step this task does; `review` true for an independent review.",
  }),
} as const;

/** Spread into `t3_thread_send`'s result. */
export const FwaiThreadSendResultFields = {
  /** What fwai Bot has to do now, where its message needs the user's word first. */
  next: Schema.optional(Schema.String),
} as const;

/** Which option of a question is the user's consent to something that cannot be taken back. */
export const FwaiJobConsent = Schema.Struct({
  /** Word for word as the option is offered. */
  option: Name,
  action: Schema.Literals(["merge", "push", "deploy", "send", "other"]),
  /** What exactly they agree to. */
  for: text(200),
});
export type FwaiJobConsent = typeof FwaiJobConsent.Type;

/** `fwai_job_steps`: the owner's plan and what came of each step. */
export const FwaiJobStepsInput = Schema.Struct({
  consent: Schema.optional(FwaiJobConsent).annotate({
    description:
      "Right before you ask your user, with the question tool, whether to merge, push to a shared branch, deploy, send or do anything else that cannot be taken back: the one option that means yes, word for word, and what exactly it allows. Ask that question alone, and say in it what exactly it allows. That pick counts, and so do the user's own words if they write instead.",
  }),
  steps: Schema.Array(FwaiJobStepInput).check(Schema.isMaxLength(30)).annotate({
    description:
      "`key` is a short name you make up; the same key again updates that step. `text` names the step for the user and `note` says in one line what came of it, both in the user's language and as plain text; give `text` with every new key. `under`: the key of the step it is part of.",
  }),
});
export type FwaiJobStepsInput = typeof FwaiJobStepsInput.Type;

export const FwaiJobStepsResult = Schema.Struct({
  /** By name: what its owner writes is read by the user, who knows no numbers. */
  job: Schema.String,
  open: Schema.Array(
    Schema.Struct({ key: Schema.String, text: Schema.String, status: FwaiJobStepStatus }),
  ),
  /** What to write steps, questions and reports in, as told from the user's own messages. */
  language: Schema.optional(Schema.String),
  /** What the user has agreed to that cannot be taken back, or that they have not. */
  consent: Schema.String,
  /** What the user asked and decided since the owner was last told, in their words. */
  newFromUser: Schema.Array(Schema.String),
});
export type FwaiJobStepsResult = typeof FwaiJobStepsResult.Type;

const FwaiJobOpName = Schema.Literals([
  "open",
  "edit",
  "check",
  "ask",
  "answer",
  "wait",
  "note",
  "condition",
  "output",
  "link",
  "chain",
  "unchain",
  "review_ok",
  "file",
  "close",
  "reopen",
]);

/**
 * One change to a job. One flat shape for every `op`, since a union of twenty structs would cost
 * the window several times the context; `jobOperations.ts` checks what each op needs.
 */
export const FwaiJobOperation = Schema.Struct({
  op: FwaiJobOpName,
  job: Schema.optional(FwaiJobId),
  name: Schema.optional(Name),
  result: Schema.optional(Text),
  conditions: Schema.optional(Conditions),
  aliases: Schema.optional(Names),
  proof: Schema.optional(FwaiJobConditionProof),
  item: Schema.optional(Schema.String.check(Schema.isPattern(/^i[1-9]\d{0,9}$/u))),
  text: Schema.optional(Text),
  quote: Schema.optional(Text),
  why: Schema.optional(text(300)),
  consent: Schema.optional(FwaiJobConsent),
  options: Schema.optional(Schema.Array(Name).check(Schema.isMinLength(2), Schema.isMaxLength(8))),
  as: Schema.optional(
    Schema.Literals([
      "done",
      "parked",
      "dropped",
      "met",
      "withdrawn",
      "waived",
      "cancelled",
      "job",
      "none",
    ]),
  ),
  step: Schema.optional(Name),
  steps: Schema.optional(FwaiJobStepsInput.fields.steps),
  to: Schema.optional(FwaiJobId),
  url: Schema.optional(text(500)),
  until: Schema.optional(text(40)),
  labels: Schema.optional(
    Schema.Struct({
      trigger: Schema.optional(Name),
      taken: Schema.optional(Name),
      human: Schema.optional(Name),
    }),
  ),
  hours: Schema.optional(Schema.Finite),
});
export type FwaiJobOperation = typeof FwaiJobOperation.Type;

export const FwaiJobInput = Schema.Struct({
  ops: Schema.Array(FwaiJobOperation).check(Schema.isMinLength(1), Schema.isMaxLength(20)),
});
export type FwaiJobInput = typeof FwaiJobInput.Type;

export const FwaiJobResult = Schema.Struct({
  /** One line per operation, in order. */
  results: Schema.Array(Schema.String),
});
export type FwaiJobResult = typeof FwaiJobResult.Type;

/** `fwai_job_read`: jobs in full, or older ones by words. */
export const FwaiJobFind = Schema.Struct({
  terms: Schema.Array(Name).check(Schema.isMinLength(1), Schema.isMaxLength(12)),
  since: Schema.optional(text(40)),
  until: Schema.optional(text(40)),
  all: Schema.optional(Schema.Boolean),
});
export type FwaiJobFind = typeof FwaiJobFind.Type;

export const FwaiJobReadInput = Schema.Struct({
  ids: Schema.optional(Schema.Array(FwaiJobId).check(Schema.isMaxLength(5))),
  find: Schema.optional(FwaiJobFind).annotate({
    description:
      "Ended jobs by words of your own: any of them counts. The last 30 days, or `since` to `until`, or `all`.",
  }),
});

export class FwaiJobRefusal extends Schema.TaggedError<FwaiJobRefusal>()("FwaiJobRefusal", {
  message: Schema.String,
}) {}
