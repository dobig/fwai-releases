// fwai: what one of fwai Bot's jobs holds, as the server works with it. `JobStore` keeps it;
// every change is a function from one `JobDetail` to the next (`jobFacts.ts`, `jobOperations.ts`).
import { FwaiJobConsent, type FwaiJobState, FwaiJobStepStatus, ThreadId } from "@t3tools/contracts";
import * as Schema from "effect/Schema";

import { isSecretFile } from "../../fwai/secretFiles.ts";

export const JobActor = Schema.Literals(["user", "bot", "owner", "system"]);
export type JobActor = typeof JobActor.Type;

/** Where the record says a job stands. Only `open` jobs have a computed state. */
export type JobJudgment = "open" | "done" | "parked" | "dropped" | "filed";

/** Automation that was called off: an issue's trigger label, a pull request's auto-merge. */
export const HaltedOutside = Schema.Struct({
  url: Schema.String,
  label: Schema.optional(Schema.String),
});
export type HaltedOutside = typeof HaltedOutside.Type;

export const JobBody = Schema.Struct({
  name: Schema.String,
  result: Schema.String,
  aliases: Schema.Array(Schema.String),
  /** The window's run that opened it as one of several the user wants kept together. */
  together: Schema.optional(Schema.String),
  /** One line on how it ended. */
  outcome: Schema.optional(Schema.String),
  /** Since when nobody but the Bot has the next move. */
  turnSince: Schema.optional(Schema.Number),
  /** The last real progress; wakes for a gap are counted from it. */
  progressAt: Schema.Number,
  /** The Bot was woken twice for the same gap and it is still there. */
  stalledAt: Schema.optional(Schema.Number),
  /** Nothing that runs has written anything since then: it may hang. */
  quietSince: Schema.optional(Schema.Number),
  /** Something happened to it after it ended. */
  newActivityAt: Schema.optional(Schema.Number),
  /** The code was changed after its review and nobody said why that needs none. */
  staleReview: Schema.optional(Schema.Literal(true)),
  /** Why a change after the review needs no other, and the code this was said of. */
  reviewOk: Schema.optional(
    Schema.Struct({ text: Schema.String, tree: Schema.String, at: Schema.Number }),
  ),
  /** What dropped or parked it, and what it takes to go on where it was. */
  ending: Schema.optional(
    Schema.Struct({
      at: Schema.Number,
      /** All the user wrote, and what the Bot took it to mean; absent when they clicked. */
      words: Schema.optional(Schema.String),
      why: Schema.optional(Schema.String),
      /** Agents were at work on it. */
      ran: Schema.optional(Schema.Literal(true)),
      /** They were stopped, whether or not the record has heard of their end yet. */
      stopped: Schema.optional(Schema.Literal(true)),
      /** What was called off outside when it was dropped. */
      halted: Schema.optional(Schema.Array(HaltedOutside)),
      /** What was open and ended with it. */
      closed: Schema.Array(
        Schema.Struct({
          kind: Schema.Literals(["step", "question", "wait"]),
          ref: Schema.String,
          status: Schema.String,
        }),
      ),
    }),
  ),
  /** The user had it taken up again after this end: they want the job done. */
  takenUpFrom: Schema.optional(Schema.Literals(["dropped", "parked"])),
  /** What a thread of the job said it would ask next, until the question comes. */
  declared: Schema.optional(
    Schema.Array(Schema.Struct({ threadId: Schema.String, consent: FwaiJobConsent })),
  ),
  /** What they agreed to before this is over: the job was done then, and was taken up again. */
  agreedSince: Schema.optional(Schema.Number),
  /**
   * Each time it was done and then taken up again, in order: whoever judges a yes of then reads it.
   * `at` is unknown for the one a record had before these were kept (`agreedSince`).
   */
  reopened: Schema.optional(
    Schema.Array(Schema.Struct({ doneAt: Schema.Number, at: Schema.optional(Schema.Number) })),
  ),
  /** When its stopped owner was last set to work again: from then on its ends are told from here. */
  resumedAt: Schema.optional(Schema.Number),
  /** When the user last had it go on, in their list. */
  goneOnAt: Schema.optional(Schema.Number),
  /** An unfiled job that went into another one; null when it was no job. */
  filedInto: Schema.optional(Schema.NullOr(Schema.Number)),
  /** What the user set themselves: the Bot may not set it again. */
  setByUser: Schema.optional(Schema.Array(Schema.Literals(["name", "result"]))),
});
export type JobBody = typeof JobBody.Type;

export interface Job {
  readonly id: number;
  readonly judgment: JobJudgment;
  readonly state: FwaiJobState;
  readonly reason: string | null;
  readonly stateSince: number;
  readonly checkedAt: number;
  readonly chainId: number | null;
  readonly lastActiveAt: number;
  readonly waitingSince: number | null;
  readonly closedAt: number | null;
  readonly seenAt: number | null;
  /** Work found outside every job; the Bot says where it belongs. */
  readonly unfiled: boolean;
  readonly version: number;
  readonly body: JobBody;
}

const Evidence = Schema.Struct({ text: Schema.String, by: JobActor, at: Schema.Number });

/** An options block of the window that asks a question, as it was written there. */
export const QuestionCard = Schema.Struct({
  messageId: Schema.String,
  /** The block's `id`. */
  optionsId: Schema.String,
  /** The part of the request it asks; absent when it asks all there is. */
  part: Schema.optional(Schema.String),
  label: Schema.String,
  question: Schema.optional(Schema.String),
  /** The words right over the block that lead up to it. */
  over: Schema.optional(Schema.String),
  options: Schema.Array(Schema.String),
  multiple: Schema.Boolean,
  at: Schema.Number,
  /** How this card words the option that is the user's consent, where the question words it otherwise. */
  yes: Schema.optional(Schema.String),
  /** Its place among the cards of its reply. */
  place: Schema.optional(Schema.Number),
});
export type QuestionCard = typeof QuestionCard.Type;

/** One question of a request; its `id` names its answer. */
export const RequestPart = Schema.Struct({
  id: Schema.String,
  text: Schema.String,
  options: Schema.Array(Schema.String),
  multiple: Schema.Boolean,
});
export type RequestPart = typeof RequestPart.Type;

/** Each kind of thing a job holds: the statuses it takes and what it says. */
export const JOB_ITEMS = {
  step: {
    status: FwaiJobStepStatus,
    body: Schema.Struct({
      text: Schema.String,
      note: Schema.optional(Schema.String),
      noteBy: Schema.optional(JobActor),
      attempt: Schema.Number,
      /** Only a reviewer's own run ends it. */
      review: Schema.optional(Schema.Literal(true)),
      /** What the reviewer said, in its words. */
      verdict: Schema.optional(Schema.String),
    }),
  },
  condition: {
    status: Schema.Literals(["unmet", "met", "withdrawn", "waived"]),
    body: Schema.Struct({
      text: Schema.String,
      source: Schema.Literals(["user", "bot", "default"]),
      /** Who may tick it: `system` reads it from the pull requests. */
      proof: Schema.Literals(["system", "bot", "user"]),
      evidence: Schema.Array(Evidence),
      /** A merge before this does not count: the condition was opened again. */
      since: Schema.Number,
    }),
  },
  note: {
    status: Schema.Literals(["active", "superseded", "withdrawn"]),
    body: Schema.Struct({
      text: Schema.String,
      by: JobActor,
      at: Schema.Number,
      messageId: Schema.optional(Schema.String),
      threadId: Schema.optional(Schema.String),
      /** What was said before it in the window (`jobContext.ts`). */
      context: Schema.optional(Schema.String),
      /** They wrote more than is kept here. */
      cut: Schema.optional(Schema.Literal(true)),
      /** When the user wrote it, where it went on record later. */
      saidAt: Schema.optional(Schema.Number),
      /** Said while its owner could still act on their yes, whatever it was about: it can only stop it. */
      heard: Schema.optional(Schema.Literal(true)),
      /** fwai Bot had put it on this job by mistake and took it off, for job `to`. */
      withdrawn: Schema.optional(
        Schema.Struct({ why: Schema.String, to: Schema.Number, at: Schema.Number }),
      ),
      seenByOwner: Schema.Boolean,
    }),
  },
  question: {
    status: Schema.Literals(["open", "answered", "dropped"]),
    body: Schema.Struct({
      text: Schema.String,
      label: Schema.optional(Schema.String),
      /** The question in full, where the card has only a short name for it. */
      inFull: Schema.optional(Schema.String),
      options: Schema.Array(Schema.String),
      /** The options the Bot recommends, and what it says of each, by label. */
      recommended: Schema.optional(Schema.Array(Schema.String)),
      descriptions: Schema.optional(Schema.Record(Schema.String, Schema.String)),
      multiple: Schema.optional(Schema.Boolean),
      /** `options`: a reply's options block; `request`: a subagent's question tool; `ask`: words. */
      source: Schema.Literals(["options", "request", "ask"]),
      optionsId: Schema.optional(Schema.String),
      messageId: Schema.optional(Schema.String),
      threadId: Schema.optional(Schema.String),
      requestId: Schema.optional(Schema.String),
      runId: Schema.optional(Schema.String),
      step: Schema.optional(Schema.String),
      answer: Schema.optional(Schema.String),
      /** The user's message that answers it in words; absent for a pick on a card. */
      answeredBy: Schema.optional(Schema.String),
      /** The question as the user had it before them when they answered. */
      answerTo: Schema.optional(Schema.String),
      /** What was said before that message in the window (`jobContext.ts`). */
      context: Schema.optional(Schema.String),
      /** When they wrote the words that answer it, before they had it before them. */
      saidAt: Schema.optional(Schema.Number),
      /** Someone else answered, such as a colleague the thread is shared with. */
      byOther: Schema.optional(Schema.Literal(true)),
      /** The message that takes the answer to the window, until it is sent. */
      tell: Schema.optional(Schema.String),
      /** Every card of the window that asks it: one question, however often it is shown. */
      cards: Schema.optional(Schema.Array(QuestionCard)),
      /** What a request asks, and the parts answered in the window while others are open. */
      parts: Schema.optional(Schema.Array(RequestPart)),
      given: Schema.optional(Schema.Record(Schema.String, Schema.String)),
      givenAt: Schema.optional(Schema.Record(Schema.String, Schema.Number)),
      /** An agent above the one that asks could not answer it and tried to ask the user again. */
      leftToUser: Schema.optional(Schema.Literal(true)),
      /** Asked twice: the item that stands for both. */
      into: Schema.optional(Schema.String),
      /** The answer is the user's own word, and the owner has not been told it. */
      forOwner: Schema.optional(Schema.Literal(true)),
      /** The user gave it, on a card or in words the Bot quoted. */
      byUser: Schema.optional(Schema.Literal(true)),
      /** An agent answered in the user's place, or only told what they said. */
      byAgent: Schema.optional(Schema.Literal(true)),
      /** The option that is the user's consent, and to what. */
      consent: Schema.optional(FwaiJobConsent),
    }),
  },
  wait: {
    status: Schema.Literals(["waiting", "arrived", "cancelled", "still_running"]),
    body: Schema.Struct({
      text: Schema.String,
      on: Schema.Literals(["issue", "pr", "date", "job"]),
      url: Schema.optional(Schema.String),
      until: Schema.optional(Schema.Number),
      job: Schema.optional(Schema.Number),
      labels: Schema.optional(
        Schema.Struct({
          trigger: Schema.optional(Schema.String),
          taken: Schema.optional(Schema.String),
          human: Schema.optional(Schema.String),
        }),
      ),
      stuckAfterHours: Schema.optional(Schema.Number),
      /** Only there because the two jobs share a chain, and goes with it. */
      chained: Schema.optional(Schema.Literal(true)),
      /** What the outside last looked like, in words, and since when. */
      seen: Schema.optional(Schema.String),
      seenAt: Schema.optional(Schema.Number),
      stuckAt: Schema.optional(Schema.Number),
    }),
  },
  output: {
    status: Schema.Literals(["active", "removed"]),
    body: Schema.Struct({
      type: Schema.Literals(["pr", "issue", "file"]),
      url: Schema.String,
      text: Schema.String,
      state: Schema.optional(Schema.String),
      checks: Schema.optional(Schema.String),
      mergedAt: Schema.optional(Schema.Number),
      threadId: Schema.optional(Schema.String),
    }),
  },
  related: {
    status: Schema.Literals(["active", "removed"]),
    body: Schema.Struct({ job: Schema.Number }),
  },
} as const;
export type JobItemKind = keyof typeof JOB_ITEMS;

export type JobItem = {
  readonly [K in JobItemKind]: {
    /** 0 until it is stored. */
    readonly id: number;
    readonly kind: K;
    /** Unique among the job's items of its kind: a step's key, a message, a link. */
    readonly ref: string;
    /** The step a step is part of. */
    readonly parent: string | null;
    readonly status: (typeof JOB_ITEMS)[K]["status"]["Type"];
    readonly startedAt: number | null;
    readonly endedAt: number | null;
    readonly version: number;
    readonly body: (typeof JOB_ITEMS)[K]["body"]["Type"];
  };
}[JobItemKind];
export type ItemOf<K extends JobItemKind> = Extract<JobItem, { readonly kind: K }>;

export const JobRunBody = Schema.Struct({
  /** The Bot has dealt with how this run failed. */
  handled: Schema.optional(Schema.Literal(true)),
  /** A review's: the code as it was when the review started. */
  tree: Schema.optional(Schema.String),
  /** A review that does not count: its thread wrote code of the job, or is a copy of one that did. */
  void: Schema.optional(Schema.Literals(["wrote", "copy"])),
});

export interface JobRun {
  readonly id: number;
  readonly role: "owner" | "helper" | "review";
  /** The step it works on; null for the owner, which works on all of them. */
  readonly step: string | null;
  readonly attempt: number;
  readonly threadId: ThreadId;
  /** The orchestration run, known before a delegation is sent. */
  readonly startKey: string;
  /** `lost`: the server ended between writing this down and sending the delegation. */
  readonly status: "running" | "ok" | "failed" | "stopped" | "lost";
  readonly startedAt: number;
  readonly endedAt: number | null;
  readonly wroteCode: boolean;
  readonly result: string | null;
  readonly body: typeof JobRunBody.Type;
}

export interface JobDetail {
  readonly job: Job;
  readonly items: ReadonlyArray<JobItem>;
  readonly runs: ReadonlyArray<JobRun>;
}

export const jobLabel = (id: number) => `J${id}`;
export const jobNumber = (label: string) => Number(label.slice(1));

export const itemsOf = <K extends JobItemKind>(
  detail: JobDetail,
  kind: K,
): ReadonlyArray<ItemOf<K>> => detail.items.filter((item): item is ItemOf<K> => item.kind === kind);

/** What the user said, for an agent; what is missing of it may be the "but". */
export const noteText = ({ cut, text }: ItemOf<"note">["body"]) =>
  cut === true ? `${text} (cut short here: read their message in your thread)` : text;

/** The questions of a job; one that turned out to be another is not told twice. */
export const questionsOf = (detail: JobDetail): ReadonlyArray<ItemOf<"question">> =>
  itemsOf(detail, "question").filter(({ body }) => body.into === undefined);

/** What the job produced; a file that holds a secret is none, also when it was registered once. */
export const outputsOf = (detail: JobDetail): ReadonlyArray<ItemOf<"output">> =>
  itemsOf(detail, "output").filter(
    ({ status, body }) => status === "active" && !(body.type === "file" && isSecretFile(body.url)),
  );

/** Where the window asks it. */
export const cardsOf = ({ body, startedAt }: ItemOf<"question">): ReadonlyArray<QuestionCard> => {
  if (body.cards !== undefined) return body.cards;
  if (body.messageId === undefined || body.optionsId === undefined) return [];
  const label = body.label ?? body.text;
  return [
    {
      messageId: body.messageId,
      optionsId: body.optionsId,
      label,
      ...(body.text === label ? {} : { question: body.text }),
      options: body.options,
      multiple: body.multiple === true,
      at: startedAt ?? 0,
    },
  ];
};

/** The owner is whoever last owned a run: an earlier one may no longer write. */
export const ownerThread = (detail: JobDetail): ThreadId | null =>
  detail.runs.findLast((run) => run.role === "owner")?.threadId ?? null;

export const runningRuns = (detail: JobDetail) =>
  detail.runs.filter((run) => run.status === "running");

/** Why the last review of a step does not count, in words; null when it does or there was none. */
export const voidReview = (detail: JobDetail, step: string): string | null => {
  const last = detail.runs.findLast((run) => run.role === "review" && run.step === step);
  if (last?.body.void === undefined) return null;
  return last.body.void === "wrote"
    ? "the reviewer changed code itself, so its review does not count; have a new thread review it"
    : "the reviewer is a copy of a thread that wrote the code, so its review does not count; have a new thread review it";
};

export const isOpen = (detail: JobDetail) => detail.job.judgment === "open";

export const newItem = <K extends JobItemKind>(
  kind: K,
  ref: string,
  status: ItemOf<K>["status"],
  body: ItemOf<K>["body"],
  at: number,
  parent: string | null = null,
): ItemOf<K> =>
  ({
    id: 0,
    kind,
    ref,
    parent,
    status,
    startedAt: at,
    endedAt: null,
    version: 0,
    body,
  }) as unknown as ItemOf<K>;

/** The detail with `next` in place of the item it has the kind and ref of, or added. */
export const withItem = (detail: JobDetail, next: JobItem): JobDetail => {
  const same = (item: JobItem) => item.kind === next.kind && item.ref === next.ref;
  return {
    ...detail,
    items: detail.items.some(same)
      ? detail.items.map((item) => (same(item) ? next : item))
      : [...detail.items, next],
  };
};

export const changeItem = <K extends JobItemKind>(
  detail: JobDetail,
  item: ItemOf<K>,
  change: {
    readonly status?: ItemOf<K>["status"];
    readonly endedAt?: number | null;
    readonly startedAt?: number | null;
    readonly parent?: string | null;
    readonly body?: Partial<ItemOf<K>["body"]>;
  },
): JobDetail =>
  withItem(detail, {
    ...item,
    ...change,
    body: { ...item.body, ...change.body },
  } as unknown as JobItem);

export const withRun = (detail: JobDetail, next: JobRun): JobDetail => ({
  ...detail,
  runs: detail.runs.some((run) => run.startKey === next.startKey)
    ? detail.runs.map((run) => (run.startKey === next.startKey ? next : run))
    : [...detail.runs, next],
});

export const withJob = (
  detail: JobDetail,
  change: Partial<Omit<Job, "body">>,
  body: Partial<JobBody> = {},
): JobDetail => ({
  ...detail,
  job: { ...detail.job, ...change, body: { ...detail.job.body, ...body } },
});

/** Something really happened: it moves the job up the list and restarts the count of wakes. */
export const progressed = (detail: JobDetail, at: number): JobDetail =>
  withJob(
    detail,
    { lastActiveAt: Math.max(detail.job.lastActiveAt, at) },
    { progressAt: Math.max(detail.job.body.progressAt, at) },
  );

export const nextAttempt = (detail: JobDetail, role: JobRun["role"], step: string | null) =>
  1 +
  Math.max(
    0,
    ...detail.runs
      .filter((run) => run.role === role && run.step === step)
      .map((run) => run.attempt),
  );

export const clip = (text: string, max: number) => {
  const line = text.replaceAll(/\s+/gu, " ").trim();
  const chars = [...line];
  return chars.length <= max
    ? line
    : `${chars
        .slice(0, max - 1)
        .join("")
        .trimEnd()}…`;
};
