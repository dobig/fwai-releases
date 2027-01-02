// fwai: what `fwai_job` may change and what it may not. Pure: all operations of a call are worked
// out over the jobs' records first, so one that is refused leaves nothing behind.
import {
  type FwaiJobConditionInput,
  FwaiJobRefusal,
  type FwaiJobOperation,
  type FwaiJobStepInput,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";

import { isSecretFile } from "../../fwai/secretFiles.ts";
import {
  changeItem,
  clip,
  type HaltedOutside,
  isOpen,
  type ItemOf,
  itemsOf,
  type Job,
  type JobActor,
  type JobDetail,
  jobLabel,
  jobNumber,
  newItem,
  nextAttempt,
  ownerThread,
  progressed,
  runningRuns,
  withItem,
  withJob,
  withRun,
} from "./jobModel.ts";
import { answerIn, isOption } from "./jobAnswers.ts";
import { askedInFull, beforeCard, onlyTheUser, pickedBefore, stamp } from "./jobConsent.ts";
import type { MergedCommits } from "./JobFolders.ts";
import { withContext } from "./jobContext.ts";
import { askedApart, contextOf, isOnRecord, shownBy } from "./jobMeant.ts";
import {
  cannotEnd,
  type Ending,
  pickedFor,
  plain,
  USER_MESSAGES_READ,
  USER_WORDS_MAX,
  type UserMessage,
  type WordsAround,
} from "./jobUserWords.ts";
import { chainJobs, chainMembers, type Separation, unchainJob } from "./jobChain.ts";
import { SAY_PLAINLY, SAYS, saysJob, saysUntil } from "./jobSays.ts";
import { closeBlockers } from "./jobState.ts";
import { questionNumbers } from "./jobText.ts";

export interface OperationInput {
  readonly jobs: ReadonlyMap<number, JobDetail>;
  readonly said: ReadonlyArray<UserMessage>;
  readonly runId: string;
  readonly now: number;
  readonly separations: ReadonlyArray<Separation>;
  /** What is in the job's folder now, for the jobs a review is spoken of. */
  readonly trees: ReadonlyMap<number, string | null>;
  /** What git says of the commits named as merged, by job. */
  readonly merges: ReadonlyMap<number, MergedCommits>;
  /** For telling whose job the user's words are about; also jobs that ended since they wrote. */
  readonly around: WordsAround;
  /** By job: the user's words this call takes off another job to put on it. */
  readonly refiled?: ReadonlyMap<number, ReadonlyArray<UserMessage>>;
  /** The Bot's window, where the user's words may be of any job. */
  readonly windowId?: string | null;
}

/** What must happen outside the record once the change is stored. */
export type JobEffect =
  | {
      /** The user answered in words what an agent waits for: that goes on at once. */
      readonly type: "respond";
      readonly jobId: number;
      readonly messageId: string;
      readonly threadId: string;
      readonly requestId: string;
      readonly answers: Readonly<Record<string, string>>;
    }
  | { readonly type: "stop"; readonly jobId: number; readonly dropped: boolean }
  | {
      /** A question the Bot closed as the same as `of`, one of them an agent's request. */
      readonly type: "repeat";
      readonly jobId: number;
      readonly item: ItemOf<"question">;
      readonly of: ItemOf<"question">;
    }
  | {
      /** Words of the user's the Bot had put on this job by mistake: its owner is told. */
      readonly type: "correct";
      readonly jobId: number;
      /** What they were on record as. */
      readonly item: number;
      readonly text: string;
    }
  | {
      /** A dropped or parked job was taken up again. */
      readonly type: "go_on";
      readonly jobId: number;
      /** What was called off outside and comes back with the job. */
      readonly halted: ReadonlyArray<HaltedOutside>;
      /** Who has to do something for it to go on: the owner that was stopped goes on by itself. */
      readonly next: "owner" | "bot" | "nobody";
    };

export interface OperationOutcome {
  readonly jobs: ReadonlyMap<number, JobDetail>;
  readonly created: ReadonlyArray<JobDetail>;
  readonly lines: ReadonlyArray<string>;
  readonly effects: ReadonlyArray<JobEffect>;
  /** Jobs the user took off a chain in this call. */
  readonly separated: ReadonlyArray<Separation>;
}

const isRefusal = Schema.is(FwaiJobRefusal);
const refuse = (message: string): never => {
  throw new FwaiJobRefusal({ message });
};

/** The message a quote is part of: the Bot may not put words in the user's mouth. */
const quoted = (input: OperationInput, quote: string): UserMessage =>
  input.said.findLast(({ text }) => plain(text).includes(plain(quote))) ??
  refuse(
    "`quote` must be your user's exact words, from this window or a thread of the job. For a decision of your own pass `text` instead.",
  );
const askThem = (detail: JobDetail) =>
  `ask your user now: call \`ask\` for ${jobLabel(detail.job.id)}, then end your reply with an options block whose \`id\` is the number it gives you. What they pick there, or write in answer, counts.`;
/**
 * Whether a message can be the user's word on this job at all: written whole, in the window or a
 * thread of the job, or clicked for it. Which job the words are about is the Bot's to judge.
 */
const mayBeFor = (detail: JobDetail, message: UserMessage) =>
  message.decides !== undefined
    ? message.decides === detail.job.id
    : message.own !== "" &&
      message.own.length <= USER_WORDS_MAX &&
      (message.turn !== undefined ||
        detail.runs.some(({ threadId }) => threadId === message.threadId));
/** The words this call takes off another job for this one, when the quote is of them. */
const refiledAs = (input: OperationInput, detail: JobDetail, quote: string) =>
  input.refiled
    ?.get(detail.job.id)
    ?.findLast((message) => plain(message.own).includes(plain(quote)));
/** The message a quote of the user's is from; the same words said before were said then. */
const wroteIt = (
  input: OperationInput,
  detail: JobDetail,
  quote: string,
): UserMessage | undefined => {
  const refiled = refiledAs(input, detail, quote);
  if (refiled !== undefined) return refiled;
  const all = input.said.filter(
    (message) => mayBeFor(detail, message) && plain(message.own).includes(plain(quote)),
  );
  return (all.some(({ now }) => now) ? all.filter(({ now }) => now) : all).at(-1);
};
/** The message whose words go on the job's record as the user's, or change it in their name. */
const wordOn = (input: OperationInput, detail: JobDetail, quote: string): UserMessage =>
  wroteIt(input, detail, quote) ??
  refuse(
    `fwai finds no message of your user's with these exact words, among the last ${USER_MESSAGES_READ} they wrote in this window and what they wrote in a thread of ${jobLabel(detail.job.id)}. \`quote\` must be their words as written. What they did not write you can keep as \`text\`, which is not taken for theirs.`,
  );
/** The answer to a card of the job, which fwai put on record when it came. */
const onRecord = (input: OperationInput, detail: JobDetail, quote: string) =>
  input.said.findLast(
    (message) => !plain(message.own).includes(plain(quote)) && pickedFor(detail, message, quote),
  );
const userSaid = (input: OperationInput, detail: JobDetail, quote: string): UserMessage =>
  onRecord(input, detail, quote) ?? wordOn(input, detail, quote);
/**
 * What an answer quotes of the user's: words this job has on record already, or else their pick on
 * another card of it, which are not read again; or words of now, which are.
 */
const answeredWith = (
  input: OperationInput,
  detail: JobDetail,
  item: ItemOf<"question">,
  quote: string,
): { readonly message: UserMessage } | { readonly card: ItemOf<"question"> } => {
  const recorded =
    refiledAs(input, detail, quote) ??
    input.said.findLast(
      (message) => plain(message.own).includes(plain(quote)) && isOnRecord(detail, message),
    );
  if (recorded !== undefined) return { message: recorded };
  const wroteNow = input.said.some(
    (message) => message.now && plain(message.own).includes(plain(quote)),
  );
  const card = wroteNow ? undefined : pickedBefore(detail, item, quote);
  return card === undefined ? { message: wordOn(input, detail, quote) } : { card };
};
const decidedNow = (
  input: OperationInput,
  detail: JobDetail,
  quote: string | undefined,
  what: string,
): UserMessage =>
  quote === undefined
    ? refuse(
        `Only your user ${what}. Pass \`quote\` with their words from the message you answer. If they said none, ${askThem(detail)}`,
      )
    : (input.said.findLast(
        (message) =>
          message.now &&
          (pickedFor(detail, message, quote) ||
            (mayBeFor(detail, message) && plain(message.own).includes(plain(quote)))),
      ) ??
      refuse(
        `Only your user decides this, in the message you are answering: \`quote\` must be their words from it, as written. If they said nothing of it there, ${askThem(detail)}`,
      ));

/** The user's message that drops, parks or takes up a job, and what the Bot takes it to mean. */
const endedBy = (
  input: OperationInput,
  detail: JobDetail,
  op: FwaiJobOperation,
  ending: Ending,
): { readonly message: UserMessage; readonly why: string } => {
  const { quote, why } = op;
  const label = jobLabel(detail.job.id);
  if (quote === undefined) {
    return refuse(
      `Only your user has ${label} ${ending}. Pass as \`quote\` all they wrote in the message you answer. If they said nothing of it, ${askThem(detail)}`,
    );
  }
  const found = input.said
    .filter(({ text }) => plain(text).includes(plain(quote)))
    .map((message) => ({
      message,
      not: cannotEnd(detail, message, quote),
    }));
  const message = found.findLast(({ not }) => not === null)?.message;
  if (message === undefined) {
    return refuse(
      `${found.at(-1)?.not ?? "Your user did not write that."} \`quote\` must be all they wrote in the message you answer, word for word. If that is not their word on ${label}, ${askThem(detail)}`,
    );
  }
  // A pick on the job's card says both; words may mean another job, or something else.
  const picked = !plain(message.own).includes(plain(quote));
  if (why === undefined && message.decides === undefined && !picked) {
    return refuse(
      `Say in \`why\` how you know that they mean ${label} and want it ${ending}. If you do not, ${askThem(detail)}`,
    );
  }
  return { message, why: why ?? "" };
};

/** Before `detail` is dropped or parked: what it takes to go on where it was. */
const endingOf = (
  detail: JobDetail,
  dropped: boolean,
  { message, why }: ReturnType<typeof endedBy>,
  now: number,
): NonNullable<Job["body"]["ending"]> => {
  // One put aside before it was dropped still has what stopped then.
  const { ran, halted } = isOpen(detail) ? {} : (detail.job.body.ending ?? {});
  return {
    at: now,
    ...(message.decides !== undefined
      ? {}
      : { words: message.own === "" ? message.text : message.own, why }),
    ...(ran === true || runningRuns(detail).length > 0 ? { ran: true as const } : {}),
    ...(halted === undefined ? {} : { halted }),
    closed: dropped
      ? detail.items.flatMap(({ kind, ref, status }) =>
          (kind === "step" && status !== "done" && status !== "cancelled") ||
          (kind === "question" && status === "open") ||
          (kind === "wait" && status === "waiting")
            ? [{ kind, ref, status }]
            : [],
        )
      : [],
  };
};

/** A dropped or parked job as it was before, and who has to go on with it. */
const takenUp = (
  start: JobDetail,
  now: number,
): { readonly detail: JobDetail; readonly effect: JobEffect } => {
  const { closed, at, ran, stopped, halted } = start.job.body.ending ?? {
    closed: [],
    at: start.job.closedAt ?? now,
  };
  let detail = start;
  for (const item of start.items) {
    const before = closed.find(({ kind, ref }) => kind === item.kind && ref === item.ref);
    // What came to its end by itself meanwhile stays ended.
    if (before !== undefined && ENDED_WITH_JOB.has(item.status)) {
      detail = withItem(detail, { ...item, status: before.status, endedAt: null } as typeof item);
    } else if (item.kind === "wait" && item.status === "still_running" && item.startedAt! >= at) {
      detail = changeItem(detail, item, { status: "cancelled", endedAt: now });
    }
  }
  const dropped = start.job.judgment === "dropped";
  const runs = runningRuns(start).some(
    (run) => (!dropped && stopped !== true) || run.startedAt > at,
  );
  // The Bot often stops the owner a moment before it closes the job, so none runs at the close.
  const wasStopped = start.runs.findLast(({ role }) => role === "owner")?.status === "stopped";
  // What a stopped agent asked ended with it; only the Bot's own question still waits.
  const waits =
    itemsOf(detail, "wait").some(({ status }) => status === "waiting") ||
    itemsOf(detail, "question").some(
      ({ status, body }) => status === "open" && body.source !== "request",
    );
  return {
    detail: withJob(detail, {}, { ending: undefined, outcome: undefined }),
    effect: {
      type: "go_on",
      jobId: start.job.id,
      halted: halted ?? [],
      next: runs
        ? "nobody"
        : ran === true || (wasStopped && !waits)
          ? "owner"
          : waits
            ? "nobody"
            : "bot",
    },
  };
};
/** As `endAll` leaves what was open, or the watch of what could not be called off. */
const ENDED_WITH_JOB: ReadonlySet<string> = new Set(["cancelled", "dropped", "still_running"]);

/** `merged` is ticked from the pull requests and git, never by hand. */
const PROOF = { merged: "system", bot: "bot", user: "user" } as const;
type Proof = (typeof PROOF)[keyof typeof PROOF];

const COMMIT = /(?<![0-9A-Za-z])[0-9a-f]{7,64}(?![0-9A-Za-z])/giu;
const COMMITS_MAX = 10;
/** What can be commits in `text`; git alone knows which are. */
export const commitsIn = (text: string): ReadonlyArray<string> =>
  [...new Set(text.toLowerCase().match(COMMIT))].slice(0, COMMITS_MAX);
/** One that was closed proves nothing and stands in no one's way. */
export const hasPullRequest = (detail: JobDetail) =>
  itemsOf(detail, "output").some(
    ({ status, body }) => status === "active" && body.type === "pr" && body.state !== "closed",
  );

const conditionRef = (text: string) => plain(text).toLowerCase();
export const newCondition = (
  text: string,
  source: "user" | "bot" | "default",
  now: number,
  proof: Proof = "bot",
) =>
  newItem(
    "condition",
    conditionRef(text),
    "unmet",
    { text, source, proof, evidence: [], since: now },
    now,
  );
const conditionOf = (condition: FwaiJobConditionInput, now: number) => {
  const {
    text,
    proof = "bot",
    byUser,
  } = typeof condition === "string" ? { text: condition } : condition;
  return newCondition(text, byUser === true ? "user" : "bot", now, PROOF[proof]);
};

/** What the Bot is about to ask, before a card of it has been shown. */
const askedNow = (op: FwaiJobOperation, { now, runId }: Pick<OperationInput, "now" | "runId">) => {
  if (op.text === undefined) {
    return refuse("`ask` needs `text`: the question as you will ask it.");
  }
  const { consent, options = [], step, text } = op;
  if (
    consent !== undefined &&
    options.length > 0 &&
    options.filter((option) => isOption(consent, option)).length !== 1
  ) {
    return refuse("One of `options` must read exactly as `consent.option` does.");
  }
  const body = {
    text,
    options,
    source: "ask" as const,
    runId,
    ...(consent === undefined ? {} : { consent }),
    ...(step === undefined ? {} : { step }),
  };
  return newItem("question", askedRef(runId, text), "open", body, now);
};

/** A job as it is opened, before it has a number. */
export const newJob = (input: {
  readonly name: string;
  readonly result: string;
  readonly aliases?: ReadonlyArray<string> | undefined;
  readonly conditions?: ReadonlyArray<FwaiJobConditionInput> | undefined;
  readonly unfiled?: boolean;
  readonly now: number;
}): JobDetail => {
  const { now } = input;
  const job: Job = {
    id: 0,
    judgment: "open",
    state: "running",
    reason: null,
    stateSince: now,
    checkedAt: now,
    chainId: null,
    lastActiveAt: now,
    waitingSince: null,
    closedAt: null,
    seenAt: null,
    unfiled: input.unfiled === true,
    version: 1,
    body: {
      name: input.name,
      result: input.result,
      aliases: input.aliases ?? [],
      progressAt: now,
    },
  };
  return (input.conditions ?? []).reduce<JobDetail>(
    (detail, condition) => withItem(detail, conditionOf(condition, now)),
    { job, items: [], runs: [] },
  );
};

export const newNote = (
  message: Pick<UserMessage, "id" | "threadId">,
  text: string,
  now: number,
  seen: boolean,
  more: { readonly saidAt?: number; readonly context?: string; readonly cut?: true } = {},
) =>
  newItem(
    "note",
    `${message.id}:${plain(text)}`,
    "active",
    {
      text,
      by: "user",
      at: now,
      messageId: message.id,
      threadId: message.threadId,
      ...more,
      seenByOwner: seen,
    },
    now,
  );

/** The job with the user's words from `message`; as it was when it has them. */
export const withNote = (
  detail: JobDetail,
  message: UserMessage,
  now: number,
  seen: boolean,
  context: string,
): JobDetail => {
  const notes = itemsOf(detail, "note");
  if (
    notes.some(
      ({ status, body }) =>
        status === "active" && body.messageId === message.id && body.heard !== true,
    )
  ) {
    return detail;
  }
  const note = newNote(message, message.own, now, seen, {
    saidAt: message.at,
    ...(context === "" ? {} : { context }),
  });
  // Taken off this job before, it keeps that ref in its history.
  let ref = note.ref;
  for (let again = 1; notes.some((one) => one.ref === ref); again += 1) {
    ref = `${note.ref}:${again}`;
  }
  return withItem(detail, { ...note, ref });
};

/** What the user said while the owner could still act on their yes: only a stop is read from it. */
export const withHeard = (
  detail: JobDetail,
  message: { readonly id: string; readonly threadId: string; readonly at: number },
  words: string,
  now: number,
  context: string,
): JobDetail => {
  const note = newNote(message, words, now, true, {
    saidAt: message.at,
    ...(context === "" ? {} : { context }),
  });
  return withItem(detail, {
    ...note,
    ref: `heard:${message.id}`,
    body: { ...note.body, heard: true },
  });
};

/** The question as the user's own message answers it, all of it and whatever it says. */
const answeredInWords = (
  start: JobDetail,
  item: ItemOf<"question">,
  message: UserMessage,
  answerTo: string,
  now: number,
  context: string,
  saidAt?: number,
): { readonly detail: JobDetail; readonly effect?: JobEffect } => {
  // A pick is what the option says; for consent it is they who read all of it.
  const answer = item.body.consent === undefined ? answerIn(item, message.own) : message.own;
  const detail = changeItem(start, item, {
    status: "answered",
    endedAt: now,
    body: {
      answer,
      forOwner: true as const,
      byUser: true as const,
      // Theirs now, whoever answered it before.
      byAgent: undefined,
      byOther: undefined,
      answeredBy: message.id,
      answerTo,
      ...(context === "" ? {} : { context }),
      ...(saidAt === undefined ? {} : { saidAt }),
    },
  });
  return withRespond(start, detail, item, message.id, message.own);
};

/** The question answered with what the user picked on another card of the job, as that was. */
const answeredFromCard = (
  start: JobDetail,
  item: ItemOf<"question">,
  card: ItemOf<"question">,
  now: number,
): { readonly detail: JobDetail; readonly effect?: JobEffect } => {
  const picked = card.body.answer!;
  const saidAt = card.endedAt ?? now;
  const detail = changeItem(start, item, {
    status: "answered",
    endedAt: now,
    body: {
      answer: item.body.consent === undefined ? answerIn(item, picked) : picked,
      forOwner: true as const,
      byUser: true as const,
      byAgent: undefined,
      byOther: undefined,
      answeredBy: undefined,
      answerTo: item.body.inFull ?? item.body.text,
      context: `用户 ${stamp(saidAt)} 在卡片 ${JSON.stringify(askedInFull(card.body))} 上答了 ${JSON.stringify(picked)}。`,
      saidAt,
    },
  });
  return withRespond(start, detail, item, `i${card.id}`, picked);
};

/** The answer goes on at once to an agent that waits for it with its question tool. */
const withRespond = (
  start: JobDetail,
  detail: JobDetail,
  item: ItemOf<"question">,
  messageId: string,
  words: string,
): { readonly detail: JobDetail; readonly effect?: JobEffect } => {
  const { parts = [], requestId, threadId } = item.body;
  const answered = itemsOf(detail, "question").find(({ id }) => id === item.id)!.body;
  const context = [beforeCard(answered) ?? "", answered.context ?? ""]
    .filter((one) => one !== "")
    .join("\n");
  return item.status !== "open" ||
    item.body.source !== "request" ||
    parts.length !== 1 ||
    requestId === undefined ||
    threadId === undefined
    ? { detail }
    : {
        detail,
        effect: {
          type: "respond",
          jobId: start.job.id,
          messageId,
          threadId,
          requestId,
          answers: { [parts[0]!.id]: withContext(words, context) },
        },
      };
};

/** The steps an owner or the Bot reports. A step that starts again is its next attempt. */
export const reportSteps = (
  start: JobDetail,
  steps: ReadonlyArray<FwaiJobStepInput>,
  by: JobActor,
  now: number,
): JobDetail => {
  let detail = start;
  for (const input of steps) {
    const known = itemsOf(detail, "step").find((step) => step.ref === input.key);
    if (input.under !== undefined) {
      const parent = itemsOf(detail, "step").find((step) => step.ref === input.under);
      if (parent === undefined)
        refuse(`There is no step ${input.under} to put ${input.key} under.`);
      if (parent!.parent !== null || input.under === input.key) {
        refuse(`Steps go two levels deep: put ${input.key} under a step that is under none.`);
      }
    }
    if (known === undefined) {
      const added = newItem(
        "step",
        input.key,
        input.status,
        {
          text: input.text ?? input.key,
          attempt: 1,
          ...(input.note === undefined ? {} : { note: input.note, noteBy: by }),
        },
        now,
        input.under ?? null,
      );
      const ended = input.status === "done" || input.status === "cancelled";
      detail = withItem(detail, {
        ...added,
        startedAt: input.status === "planned" ? null : now,
        endedAt: ended ? now : null,
      });
      continue;
    }
    if (known.body.review === true && input.status === "done" && known.status !== "done") {
      refuse(
        `${input.key} is a review: it is done when its reviewer has ended, never by your word.`,
      );
    }
    const again =
      input.status === "running" && (known.status === "done" || known.status === "failed");
    detail = changeItem(detail, known, {
      status: input.status,
      parent: input.under ?? known.parent,
      startedAt: again ? now : (known.startedAt ?? (input.status === "planned" ? null : now)),
      endedAt: input.status === "done" || input.status === "cancelled" ? now : null,
      body: {
        ...(input.text === undefined ? {} : { text: input.text }),
        ...(input.note === undefined ? {} : { note: input.note, noteBy: by }),
        ...(again ? { attempt: known.body.attempt + 1 } : {}),
      },
    });
  }
  return detail === start ? detail : progressed(detail, now);
};

const withoutQuestions = (start: JobDetail, now: number): JobDetail =>
  itemsOf(start, "question").reduce(
    (detail, question) =>
      question.status === "open"
        ? changeItem(detail, question, { status: "dropped", endedAt: now })
        : detail,
    start,
  );

/** What an `ask` is kept under, to tell the Bot its number once it is stored. */
export const askedRef = (runId: string, text: string) => `ask:${runId}:${plain(text)}`;

const endAll = (start: JobDetail, now: number): JobDetail => {
  let detail = withoutQuestions(start, now);
  for (const step of itemsOf(detail, "step")) {
    if (step.status === "done" || step.status === "cancelled") continue;
    detail = changeItem(detail, step, { status: "cancelled", endedAt: now });
  }
  for (const wait of itemsOf(detail, "wait")) {
    if (wait.status !== "waiting") continue;
    detail = changeItem(detail, wait, { status: "cancelled", endedAt: now });
  }
  return detail;
};

const waitBody = (op: FwaiJobOperation, input: OperationInput, detail: JobDetail) => {
  if (op.url !== undefined) {
    const on = /\/issues\/\d+/u.test(op.url)
      ? ("issue" as const)
      : /\/(?:pull|merge_requests)\/\d+/u.test(op.url)
        ? ("pr" as const)
        : refuse("`url` must be an issue's or a pull request's link.");
    return {
      ref: `${on}:${op.url}`,
      body: {
        on,
        url: op.url,
        text: op.text ?? (on === "pr" ? SAYS.aPullRequest : SAYS.anIssue),
        ...(op.labels === undefined ? {} : { labels: op.labels }),
        ...(op.hours === undefined ? {} : { stuckAfterHours: op.hours }),
      },
    };
  }
  if (op.until !== undefined) {
    const until = Date.parse(op.until);
    if (Number.isNaN(until)) refuse("`until` must be an ISO date or time.");
    return {
      ref: `date:${until}`,
      body: { on: "date" as const, until, text: op.text ?? saysUntil(op.until) },
    };
  }
  if (op.to === undefined) return refuse("`wait` needs `url`, `until`, or `to` for another job.");
  const other = jobNumber(op.to);
  // Two jobs that wait for each other would both wait forever.
  const waitsFor = (from: number, seen: ReadonlySet<number>): boolean => {
    if (from === detail.job.id) return true;
    const target = input.jobs.get(from);
    if (target === undefined || seen.has(from)) return false;
    return itemsOf(target, "wait").some(
      ({ status, body }) =>
        status === "waiting" &&
        body.job !== undefined &&
        waitsFor(body.job, new Set([...seen, from])),
    );
  };
  if (waitsFor(other, new Set())) {
    refuse(
      `${op.to} waits for ${jobLabel(detail.job.id)} already, so this one cannot wait for it.`,
    );
  }
  if (!input.jobs.has(other)) refuse(`There is no job ${op.to}.`);
  const { chainId } = detail.job;
  const chained = chainId !== null && input.jobs.get(other)?.job.chainId === chainId;
  return {
    ref: `job:${other}`,
    body: {
      on: "job" as const,
      job: other,
      text: op.text ?? saysJob(op.to),
      ...(chained ? { chained: true as const } : {}),
    },
  };
};

const itemNamed = <K extends "question" | "condition" | "note" | "wait">(
  detail: JobDetail,
  kind: K,
  name: string | undefined,
): ItemOf<K> => {
  const items: ReadonlyArray<ItemOf<"question" | "condition" | "note" | "wait">> = itemsOf(
    detail,
    kind,
  );
  if (name === undefined) {
    const open = items.filter((item) => item.status === "open" || item.status === "waiting");
    return open.length === 1
      ? (open[0] as ItemOf<K>)
      : refuse(`Name the ${kind} with \`item\`: fwai_job_read lists them as i1, i2….`);
  }
  return (
    (items.find((item) => `i${item.id}` === name) as ItemOf<K> | undefined) ??
    refuse(`${jobLabel(detail.job.id)} has no ${kind} ${name}.`)
  );
};

const mustBeOpen = (detail: JobDetail) => {
  if (!isOpen(detail)) {
    refuse(`${jobLabel(detail.job.id)} is ${detail.job.judgment}; reopen it first.`);
  }
};

/** An unfiled job's work, questions and words go to the job they belong to. */
const mergeUnfiled = (from: JobDetail, into: JobDetail, now: number): JobDetail => {
  const hasOwner = ownerThread(into) !== null;
  const step = clip(from.job.body.name, 60);
  let detail = into;
  for (const item of from.items) {
    if (item.kind === "condition") continue;
    if (!detail.items.some((known) => known.kind === item.kind && known.ref === item.ref)) {
      detail = withItem(detail, { ...item, id: 0, version: 0 });
    }
  }
  if (from.runs.length > 0 && hasOwner && !itemsOf(detail, "step").some((s) => s.ref === step)) {
    const last = from.runs.at(-1)!;
    detail = withItem(detail, {
      ...newItem(
        "step",
        step,
        last.status === "running" ? "running" : last.status === "ok" ? "done" : "failed",
        {
          text: from.job.body.name,
          attempt: 1,
          ...(last.result === null ? {} : { note: clip(last.result, 300), noteBy: "system" }),
        },
        from.runs[0]!.startedAt,
      ),
      endedAt: last.endedAt,
    });
  }
  for (const run of from.runs) {
    const role = run.role === "owner" && hasOwner ? "helper" : run.role;
    const at = run.role === "owner" && hasOwner ? step : run.step;
    detail = withRun(detail, { ...run, role, step: at, attempt: nextAttempt(detail, role, at) });
  }
  return progressed(detail, now);
};

/** Nothing but the Bot's reply shows the user which job their words changed. */
const nameIt = ({ job }: JobDetail, what: string) =>
  ` Your user sees no notice of it: in your reply, say in one sentence that “${job.body.name}” is ${what}.`;

/** Something is being done: agents that all wait for the user's answer do nothing, and keep it. */
const isAtWork = (detail: JobDetail) =>
  runningRuns(detail).some(
    ({ threadId }) =>
      !itemsOf(detail, "question").some(
        ({ status, body }) => status === "open" && body.threadId === threadId,
      ),
  );

const close = (
  start: JobDetail,
  op: FwaiJobOperation,
  input: OperationInput,
): { readonly detail: JobDetail; readonly line: string; readonly effect?: JobEffect } => {
  const { now } = input;
  const label = jobLabel(start.job.id);
  const as = op.as ?? "done";
  const ended = (detail: JobDetail, judgment: Job["judgment"], ending?: Job["body"]["ending"]) =>
    progressed(
      withJob(
        detail,
        { judgment, closedAt: now, seenAt: null, unfiled: false },
        {
          turnSince: undefined,
          newActivityAt: undefined,
          takenUpFrom: undefined,
          ending,
          ...(op.text === undefined ? {} : { outcome: op.text }),
        },
      ),
      now,
    );
  if (as === "parked") {
    const ending = endingOf(start, false, endedBy(input, start, op, as), now);
    const stops = isAtWork(start);
    return {
      detail: ended(start, as, ending),
      line: `${label} is parked${stops ? ", and what ran is stopped" : ""}.${nameIt(start, "put aside")}`,
      ...(stops ? { effect: { type: "stop", jobId: start.job.id, dropped: false } as const } : {}),
    };
  }
  if (as === "dropped") {
    const ending = endingOf(start, true, endedBy(input, start, op, as), now);
    return {
      detail: ended(endAll(start, now), as, ending),
      line: `${label} is dropped.${nameIt(start, "dropped")}`,
      effect: { type: "stop", jobId: start.job.id, dropped: true },
    };
  }
  if (as !== "done") return refuse("`close` takes `as` done, parked or dropped.");
  const missing = closeBlockers(start);
  if (missing.length === 0)
    return { detail: ended(start, "done"), line: `${label} is done. ${SAY_PLAINLY}` };
  if (op.quote === undefined) {
    return refuse(`${label} cannot be done yet: ${missing.join("; ")}.`);
  }
  // The user called it done: what is missing is waived in their name.
  const said = decidedNow(input, start, op.quote, "calls a job done");
  let detail = start;
  for (const item of itemsOf(detail, "condition")) {
    if (item.status !== "unmet") continue;
    detail = changeItem(detail, item, {
      status: "waived",
      endedAt: now,
      body: { evidence: [...item.body.evidence, { text: said.text, by: "user", at: now }] },
    });
  }
  return {
    detail: ended(endAll(detail, now), "done"),
    line: `${label} is done on your user's word.`,
    ...(runningRuns(start).length === 0
      ? {}
      : { effect: { type: "stop", jobId: start.job.id, dropped: false } as const }),
  };
};

/** Why `text` does not show the job's work merged; null when git finds a commit of it there. */
const notMerged = (
  input: OperationInput,
  detail: JobDetail,
  item: ItemOf<"condition">,
  text: string,
): { readonly why: string; readonly byGit: boolean } | null => {
  const found = input.merges.get(detail.job.id) ?? { kind: "unreadable" };
  const user =
    "Pass `quote` with your user's word for it from the message you answer, or ask them.";
  switch (found.kind) {
    case "none":
      return {
        byGit: false,
        why: `The job's folder is in no git repository, so nothing shows i${item.id}. ${user}`,
      };
    case "unreadable":
      return {
        byGit: false,
        why: `fwai cannot read the main branch of the job's repository, so it cannot check i${item.id}. ${user}`,
      };
    case "read": {
      const named = commitsIn(text);
      if (named.some((commit) => found.commits.includes(commit))) return null;
      return {
        byGit: true,
        why:
          named.length === 0
            ? `There is no pull request for fwai to read i${item.id} from. If there is one, register it with op output. Merged without one: name in \`text\` the commit and the branch it is on, and which checks passed.`
            : `git finds none of ${named.join(", ")} in the history of ${found.branch} in the job's repository. Name the commit that is there; one merged elsewhere has to be fetched first.`,
      };
    }
  }
};

/** It holds again; one the user withdrew or waived, only on their words. */
const heldAgain = (
  detail: JobDetail,
  item: ItemOf<"condition">,
  said: UserMessage | undefined,
  now: number,
  proof?: Proof,
): JobDetail => {
  if (
    said === undefined &&
    (item.status === "waived" ||
      (item.status === "withdrawn" && item.body.evidence.at(-1)?.by !== "bot"))
  ) {
    return refuse(
      `i${item.id} was that condition, and your user ${item.status === "waived" ? "waived" : "withdrew"} it: only their words set it again. Pass \`quote\`.`,
    );
  }
  return changeItem(detail, item, {
    status: "unmet",
    endedAt: null,
    body: {
      since: now,
      ...(proof === undefined ? {} : { proof }),
      ...(said === undefined
        ? {}
        : {
            source: "user" as const,
            evidence: [...item.body.evidence, { text: said.text, by: "user" as const, at: now }],
          }),
    },
  });
};

/** The Bot words it; `said` is what the user wrote for it, whole. */
const withCondition = (
  start: JobDetail,
  said: UserMessage | undefined,
  text: string,
  now: number,
  proof: FwaiJobOperation["proof"],
): JobDetail => {
  const known = itemsOf(start, "condition").find((item) => item.ref === conditionRef(text));
  if (known === undefined) {
    const heard = said === undefined ? [] : [{ text: said.text, by: "user" as const, at: now }];
    const added = newCondition(
      text,
      said === undefined ? "bot" : "user",
      now,
      PROOF[proof ?? "bot"],
    );
    return withItem(start, { ...added, body: { ...added.body, evidence: heard } });
  }
  // Set again while it holds, what proves it stays as it was.
  const held = known.status === "unmet" || known.status === "met";
  return heldAgain(start, known, said, now, held || proof === undefined ? undefined : PROOF[proof]);
};

const condition = (start: JobDetail, op: FwaiJobOperation, input: OperationInput): JobDetail => {
  const { now } = input;
  if (op.item === undefined && op.as === undefined) {
    if (op.text === undefined) return refuse("A new condition needs `text`.");
    const said = op.quote === undefined ? undefined : userSaid(input, start, op.quote);
    return withCondition(start, said, op.text, now, op.proof);
  }
  const item = itemNamed(start, "condition", op.item);
  const evidence = (...entries: ReadonlyArray<readonly [text: string, by: JobActor]>) => ({
    evidence: [...item.body.evidence, ...entries.map(([text, by]) => ({ text, by, at: now }))],
  });
  switch (op.as) {
    case "waived":
    case "withdrawn": {
      const theirs = op.as === "waived" || item.body.source === "user" || op.quote !== undefined;
      if (!theirs) {
        if (op.text === undefined)
          return refuse(`Say in \`text\` why i${item.id} no longer holds.`);
        return changeItem(start, item, {
          status: op.as,
          endedAt: now,
          body: evidence([op.text, "bot"]),
        });
      }
      const what =
        op.as === "waived"
          ? "waives a condition"
          : item.body.source === "user"
            ? `withdraws i${item.id}, a condition they set`
            : "withdraws a condition in their name";
      const said = decidedNow(input, start, op.quote, what);
      return changeItem(start, item, {
        status: op.as,
        endedAt: now,
        body: evidence([said.text, "user"]),
      });
    }
    case "met": {
      // Merged in the folder alone there is no pull request to read it from.
      if (item.body.proof === "system" && hasPullRequest(start)) {
        return refuse(
          `i${item.id} is ticked by fwai once the job's pull requests are merged. Register the pull request with op output if it is missing.`,
        );
      }
      const unseen =
        item.body.proof === "system" ? notMerged(input, start, item, op.text ?? "") : null;
      // Where git cannot tell, the user can.
      if (unseen !== null && (unseen.byGit || op.quote === undefined)) refuse(unseen.why);
      const said =
        item.body.proof === "user" || unseen !== null
          ? decidedNow(input, start, op.quote, "confirms this condition")
          : op.quote === undefined
            ? undefined
            : userSaid(input, start, op.quote);
      const { text } = op;
      if (said === undefined && text === undefined) {
        return refuse("Say in `text` what shows that the condition is met.");
      }
      return changeItem(start, item, {
        status: "met",
        endedAt: now,
        // The Bot's words stay the Bot's; what the user confirmed is all they wrote.
        body: evidence(
          ...(text === undefined ? [] : [[text, "bot"] as const]),
          ...(said === undefined ? [] : [[said.text, "user"] as const]),
        ),
      });
    }
    default:
      return refuse("Pass `as` met, waived or withdrawn for a condition.");
  }
};

const reopen = (
  start: JobDetail,
  op: FwaiJobOperation,
  input: OperationInput,
): { readonly detail: JobDetail; readonly line: string; readonly effect?: JobEffect } => {
  const { now } = input;
  const { judgment } = start.job;
  if (judgment === "open") return refuse(`${jobLabel(start.job.id)} is open.`);
  if (judgment === "filed") return refuse(`${jobLabel(start.job.id)} went into another job.`);
  const by = judgment === "done" ? undefined : endedBy(input, start, op, "reopened");
  const said =
    by !== undefined
      ? by.message
      : op.quote === undefined
        ? undefined
        : userSaid(input, start, op.quote);
  const back = judgment === "done" ? null : takenUp(start, now);
  let detail = back?.detail ?? start;
  for (const item of itemsOf(detail, "condition")) {
    const repeats = judgment === "done" && item.body.proof === "system" && item.status === "met";
    if (`i${item.id}` === op.item) detail = heldAgain(detail, item, said, now);
    else if (repeats)
      detail = changeItem(detail, item, { status: "unmet", endedAt: null, body: { since: now } });
  }
  if (op.text !== undefined) detail = withCondition(detail, said, op.text, now, op.proof);
  return {
    detail: progressed(
      withJob(
        detail,
        { judgment: "open", state: "running", reason: null, stateSince: now, closedAt: null },
        {
          newActivityAt: undefined,
          turnSince: undefined,
          // What they agreed to was for the work that is done.
          ...(judgment === "done"
            ? {
                agreedSince: start.job.closedAt ?? now,
                reopened: [
                  ...(start.job.body.reopened ??
                    (start.job.body.agreedSince === undefined
                      ? []
                      : [{ doneAt: start.job.body.agreedSince }])),
                  { doneAt: start.job.closedAt ?? now, at: now },
                ],
              }
            : { takenUpFrom: judgment }),
        },
      ),
      now,
    ),
    line: `${jobLabel(start.job.id)} is open again.${nameIt(start, "taken up again")}`,
    ...(back === null ? {} : { effect: back.effect }),
  };
};

export const outputOf = (url: string, text: string | undefined, now: number) => {
  const type = /\/(?:pull|merge_requests)\/\d+/u.test(url)
    ? ("pr" as const)
    : /\/issues\/\d+/u.test(url)
      ? ("issue" as const)
      : ("file" as const);
  const pull = /^https?:\/\/([^/]+)\/(.+?)(?:\/-)?\/(?:pull|merge_requests)\/(\d+)/u.exec(url);
  // The same key a linked pull request gets, so the two are one.
  const ref =
    pull === null ? `${type}:${url}` : `pr:${pull[1]}/${pull[2]}#${pull[3]}`.toLowerCase();
  return newItem("output", ref, "active", { type, url, text: text ?? url }, now);
};

/** The user's message a note or an answer in their words has on record, if it has one. */
const wordsOf = (item: JobDetail["items"][number] | undefined): string | undefined =>
  item?.kind === "note"
    ? item.status === "active" && item.body.by === "user" && item.body.heard !== true
      ? item.body.messageId
      : undefined
    : item?.kind === "question" && item.status === "answered" && item.body.byUser === true
      ? item.body.answeredBy
      : undefined;

const inItsThread = (detail: JobDetail, threadId: string | undefined) =>
  detail.runs.some((run) => run.threadId === threadId);

/** Words of the user's the Bot had put on the wrong job come off it, to go on the right one. */
const withdrawn = (
  start: JobDetail,
  op: FwaiJobOperation,
  input: OperationInput,
): { readonly detail: JobDetail; readonly line: string; readonly effect?: JobEffect } => {
  const label = jobLabel(start.job.id);
  const item = start.items.find(({ id }) => `i${id}` === op.item);
  if (item?.kind === "note" && item.body.heard === true) {
    return refuse(
      `fwai put i${item.id} on ${label} itself, since its owner could still act when they wrote it: it stays.`,
    );
  }
  const wroteIn =
    item?.kind === "note"
      ? item.body.threadId
      : input.said.find(({ id }) => id === wordsOf(item))?.threadId;
  if (
    (item?.kind === "note" && item.body.cut === true) ||
    (wroteIn !== undefined && inItsThread(start, wroteIn))
  ) {
    return refuse(
      `Your user wrote i${item!.id} in a thread of ${label} itself: it is of ${label}, and it stays.`,
    );
  }
  if (wordsOf(item) === undefined) {
    return refuse(
      `Name with \`item\` your user's words that you put on ${label} by mistake: a note of theirs, or a question you answered with them. Only those come off, to go on the job they are about.`,
    );
  }
  const to = op.to === undefined ? undefined : jobNumber(op.to);
  if (to === undefined || to === start.job.id || !input.jobs.has(to)) {
    return refuse(
      "Withdrawing their words takes `to`, the job they are about: put them there too, with op note or answer and `quote`, in the same call.",
    );
  }
  if (op.text === undefined) return refuse(`Say in \`text\` why i${item!.id} is not of ${label}.`);
  const { now } = input;
  const why = clip(op.text, 300);
  if (item!.kind === "note") {
    const { body } = item as ItemOf<"note">;
    return {
      detail: changeItem(start, item as ItemOf<"note">, {
        status: "withdrawn",
        endedAt: now,
        body: { withdrawn: { why: op.text, to, at: now } },
      }),
      line: `i${item!.id} is off ${label}, and kept in its history with why.`,
      effect: {
        type: "correct",
        jobId: start.job.id,
        item: item!.id,
        text: `fwai Bot 更正：用户 ${stamp(body.saidAt ?? body.at)} 说的 ${JSON.stringify(clip(body.text, 300))} 记错了任务，不是说你这件，已经从这件任务上撤下（${why}）。不要按它做；已经按它做了的，说清楚做到了哪里。 Correction: fwai Bot had put these words of your user's on your job by mistake and took them off. Do not act on them; say what you did on them already.`,
      },
    };
  }
  // What an agent was handed as the answer cannot be taken back from it: it is told, and asks again.
  const question = item as ItemOf<"question">;
  const answer = clip(question.body.answer ?? "", 300);
  const asked = clip(question.body.inFull ?? question.body.text, 300);
  const note = newItem(
    "note",
    `withdrawn:i${question.id}:${now}`,
    "active",
    {
      text: `i${question.id} 的回答 ${JSON.stringify(answer)} 记错了任务，是 J${to} 的，已撤下：${why}`,
      by: "bot",
      at: now,
      seenByOwner: true,
    },
    now,
  );
  return {
    detail: withItem(
      changeItem(start, question, {
        status: "dropped",
        endedAt: now,
        body: { forOwner: undefined },
      }),
      note,
    ),
    line: `i${question.id} is off ${label}: nobody has answered it now, so ask again if it still needs an answer.`,
    effect: {
      type: "correct",
      jobId: start.job.id,
      item: question.id,
      text: `fwai Bot 更正：你问的 ${JSON.stringify(asked)}，收到的回答 ${JSON.stringify(answer)} 是用户说别的任务的，记错了，已经撤下（${why}），不算用户的回答，也不算同意。不要按它做；已经做了的，说清楚做到了哪里；还要用户回答就再问一次。 Correction: the answer you were given was your user's words about another job, filed on yours by mistake. It answers nothing and agrees to nothing; ask again if you still need it.`,
    },
  };
};

/**
 * The Bot says `item` asks what `name` does: `item` closes, and the other waits for the user. Only
 * its word merges two questions, and only two open ones of one job. A request marked as needing the
 * user's yes stays, for their pick has to reach the agent that asked.
 */
const sameQuestion = (
  start: JobDetail,
  item: ItemOf<"question">,
  name: string,
  { jobs, now }: OperationInput,
): { readonly detail: JobDetail; readonly line: string; readonly effect?: JobEffect } => {
  const label = jobLabel(start.job.id);
  if (`i${item.id}` === name) return refuse(`\`same\` names another question than \`item\`.`);
  const kept = itemsOf(start, "question").find(({ id }) => `i${id}` === name);
  if (kept === undefined) {
    const other = [...jobs.values()].find((detail) =>
      detail.items.some(({ kind, id }) => kind === "question" && `i${id}` === name),
    );
    return refuse(
      other === undefined
        ? `${label} has no question ${name}.`
        : `${name} is of ${jobLabel(other.job.id)}, not ${label}: only questions of one job are merged. Leave both.`,
    );
  }
  // Answered in the same moment: that answer stands, and the Bot judges what it answers.
  const answered = [item, kept].find(({ status }) => status === "answered");
  if (answered !== undefined) {
    return {
      detail: start,
      line: `i${answered.id} is answered already: see whether that answers i${(answered === item ? kept : item).id} too.`,
    };
  }
  const closed = [item, kept].find(
    ({ status, body }) => status !== "open" || body.into !== undefined,
  );
  if (closed !== undefined) return refuse(`i${closed.id} is closed already: nothing to merge.`);
  // Its other parts, and what the user gave for any, would go with it.
  if ((item.body.parts?.length ?? 0) > 1) {
    return refuse(`i${item.id} asks more than one thing: leave both.`);
  }
  const needsYes = (one: ItemOf<"question">) =>
    one.body.source === "request" && one.body.consent !== undefined;
  if (needsYes(item)) {
    return refuse(
      needsYes(kept)
        ? `i${item.id} and ${name} each need your user's yes for the agent that asked: leave both.`
        : `i${item.id} needs your user's yes for the agent that asked it, so it stays: close the other instead, \`item\` ${name} with \`same\` i${item.id}.`,
    );
  }
  const dropped = changeItem(start, item, {
    status: "dropped",
    endedAt: now,
    body: { into: name },
  });
  const detail =
    kept.body.source === "request"
      ? changeItem(dropped, kept, { body: { leftToUser: true } })
      : dropped;
  const isRequest = (one: ItemOf<"question">) =>
    one.body.source === "request" && one.body.requestId !== undefined;
  const told = isRequest(item);
  return {
    detail: progressed(detail, now),
    line: `i${item.id} is closed as the same as ${name}, which waits for your user.${told ? " Its agent is told so." : ""}`,
    // A request may have been settled since the record last looked: that is checked before it counts.
    ...(told || isRequest(kept)
      ? { effect: { type: "repeat" as const, jobId: start.job.id, item, of: kept } }
      : {}),
  };
};

const change = (
  start: JobDetail,
  op: FwaiJobOperation,
  input: OperationInput,
): { readonly detail: JobDetail; readonly line: string; readonly effect?: JobEffect } => {
  const { now } = input;
  const label = jobLabel(start.job.id);
  const did = (detail: JobDetail, line: string) => ({ detail: progressed(detail, now), line });
  if (op.op === "close") {
    if (!(start.job.judgment === "parked" && op.as === "dropped")) mustBeOpen(start);
    return close(start, op, input);
  }
  if (op.op === "reopen") return reopen(start, op, input);
  if (op.op === "edit") {
    const taken = start.job.body.setByUser?.find((field) => op[field] !== undefined);
    if (taken !== undefined && op.quote === undefined) {
      return refuse(
        `Your user set the ${taken} of ${label} themselves. Only their own words change it: pass \`quote\`.`,
      );
    }
    if (op.quote !== undefined) quoted(input, op.quote);
    const body = {
      ...(op.name === undefined ? {} : { name: op.name }),
      ...(op.result === undefined ? {} : { result: op.result }),
      ...(op.aliases === undefined ? {} : { aliases: op.aliases }),
    };
    return { detail: withJob(start, {}, body), line: `${label} changed.` };
  }
  if (op.op === "output") {
    if (op.url === undefined) return refuse("`output` needs `url`: a link or an absolute path.");
    const output = outputOf(op.url, op.text, now);
    if (output.body.type === "file" && isSecretFile(op.url)) {
      return refuse("That file holds a secret, so it is not listed as output.");
    }
    return did(withItem(start, output), `${label} has the output.`);
  }
  if (op.op === "link") {
    const to = op.to === undefined ? undefined : jobNumber(op.to);
    if (to === undefined || !input.jobs.has(to)) return refuse("`link` needs `to`, another job.");
    return {
      detail: withItem(start, newItem("related", `job:${to}`, "active", { job: to }, now)),
      line: `${label} is related to ${op.to}. Use \`wait\` with \`to\` if it depends on it.`,
    };
  }
  mustBeOpen(start);
  if (op.op === "review_ok") {
    const tree = input.trees.get(start.job.id) ?? null;
    if (op.text === undefined) return refuse("Say in `text` why the change needs no new review.");
    if (start.job.body.staleReview !== true || tree === null) {
      return refuse(`${label} has no change after its review.`);
    }
    const reviewOk = { text: op.text, tree, at: now };
    return did(
      withJob(start, {}, { reviewOk, staleReview: undefined }),
      `${label} needs no new review for what is there now. A later change does.`,
    );
  }
  switch (op.op) {
    case "check": {
      let detail = reportSteps(start, op.steps ?? [], "bot", now);
      for (const run of detail.runs) {
        if (run.role === "owner" && (run.status === "failed" || run.status === "lost")) {
          detail = withRun(detail, { ...run, body: { ...run.body, handled: true } });
        }
      }
      return did(detail, `${label} is checked.`);
    }
    case "ask": {
      if (op.item === undefined) {
        return did(
          withItem(start, askedNow(op, input)),
          `${label} waits for your user once you have asked.`,
        );
      }
      const known = itemNamed(start, "question", op.item);
      if (known.body.into !== undefined) {
        return refuse(`${op.item} went into another question of ${label}: ask that one.`);
      }
      if (known.status !== "open") return refuse(`${op.item} is ${known.status}: ask anew.`);
      return {
        detail: start,
        line: `${op.item} is on record already: give the options block \`id: ${questionNumbers(known).join("`, `id: ")}\`.`,
      };
    }
    case "answer": {
      const item = itemNamed(start, "question", op.item);
      if (op.same !== undefined) return sameQuestion(start, item, op.same, input);
      // Marked as needing their yes: answered by them, or with their own words.
      const isTheirs = item.status === "open" && item.body.consent !== undefined;
      if (op.as === "withdrawn" || op.as === "cancelled") {
        if (isTheirs && item.body.source === "request") return refuse(onlyTheUser(label));
        return did(
          changeItem(start, item, { status: "dropped", endedAt: now }),
          `i${item.id} needs no answer.`,
        );
      }
      if (
        op.quote !== undefined &&
        item.status !== "open" &&
        onRecord(input, start, op.quote) !== undefined
      ) {
        return { detail: start, line: `i${item.id} is answered already.` };
      }
      // What the user picked stands: the Bot's reading of it does not take its place.
      if (op.quote === undefined && item.status === "answered") {
        return { detail: start, line: `i${item.id} is answered already.` };
      }
      // Nor do words or a pick of theirs of another time: only another's answer gives way to theirs.
      if (item.status === "answered" && item.body.byAgent !== true && item.body.byOther !== true) {
        return { detail: start, line: `i${item.id} is answered already.` };
      }
      if (op.quote === undefined && isTheirs) return refuse(onlyTheUser(label));
      const found = op.quote === undefined ? undefined : answeredWith(input, start, item, op.quote);
      if (found !== undefined && "card" in found) {
        const words = answeredFromCard(start, item, found.card, now);
        return {
          ...did(words.detail, `i${item.id} is answered.`),
          ...(words.effect === undefined ? {} : { effect: words.effect }),
        };
      }
      const said = found?.message;
      if (said !== undefined) {
        const shown = shownBy(item, said.at, input.around.replies);
        const words = answeredInWords(
          start,
          item,
          said,
          shown?.text ?? item.body.inFull ?? item.body.text,
          now,
          contextOf(start, said, input.around),
          // Said before they had the card: so it is told, not as their answer to it.
          shown === null ? said.at : undefined,
        );
        return {
          ...did(words.detail, `i${item.id} is answered.`),
          ...(words.effect === undefined ? {} : { effect: words.effect }),
        };
      }
      if (op.text === undefined)
        return refuse("Pass their words in `quote`, or your reading in `text`.");
      return did(
        changeItem(start, item, {
          status: "answered",
          endedAt: now,
          body: { answer: answerIn(item, op.text), byAgent: true as const },
        }),
        `i${item.id} is answered.`,
      );
    }
    case "wait": {
      if (op.item !== undefined) {
        const item = itemNamed(start, "wait", op.item);
        return did(
          changeItem(start, item, { status: "cancelled", endedAt: now }),
          `${label} no longer waits for i${item.id}.`,
        );
      }
      const { ref, body } = waitBody(op, input, start);
      return did(
        withItem(start, newItem("wait", ref, "waiting", body, now)),
        `${label} waits for it.`,
      );
    }
    case "note": {
      if (op.as === "withdrawn") return withdrawn(start, op, input);
      let detail = start;
      if (op.quote !== undefined) {
        if (op.item === undefined && onRecord(input, start, op.quote) !== undefined) {
          return { detail: start, line: `${label} has that answer on record.` };
        }
        const message = wordOn(input, start, op.quote);
        const seen = message.threadId === ownerThread(start);
        detail = withNote(detail, message, now, seen, contextOf(start, message, input.around));
      } else if (op.text !== undefined) {
        detail = withItem(
          detail,
          newItem(
            "note",
            `bot:${plain(op.text)}`,
            "active",
            { text: op.text, by: "bot", at: now, seenByOwner: true },
            now,
          ),
        );
      } else
        return refuse("`note` needs `quote`, your user's words, or `text`, your own decision.");
      if (op.item !== undefined) {
        const old = itemNamed(detail, "note", op.item);
        if (old.body.by === "user" && op.quote === undefined) {
          return refuse(
            `i${old.id} is your user's: only their later words replace it. Pass \`quote\`.`,
          );
        }
        detail = changeItem(detail, old, { status: "superseded", endedAt: now });
      }
      return did(detail, `${label} has the note.`);
    }
    case "condition":
      return did(condition(start, op, input), `${label} has the condition.`);
    default:
      return refuse(`Unknown op ${op.op}.`);
  }
};

/**
 * The user's words each withdrawal in the call takes off a job, by the job they go to: a quote of
 * them there is of that message, also when they said the same since or it is older than fwai reads.
 * Only words that may be the user's word on that job at all, as any quote must be.
 */
const refiledIn = (ops: ReadonlyArray<FwaiJobOperation>, input: OperationInput) => {
  const refiled = new Map<number, Array<UserMessage>>();
  for (const op of ops) {
    if (op.op !== "note" || op.as !== "withdrawn" || op.job === undefined || op.to === undefined) {
      continue;
    }
    const from = input.jobs.get(jobNumber(op.job));
    const into = input.jobs.get(jobNumber(op.to));
    const item = from?.items.find(({ id }) => `i${id}` === op.item);
    const messageId = wordsOf(item);
    if (from === undefined || into === undefined || messageId === undefined) continue;
    const found = input.said.find(({ id }) => id === messageId);
    const message =
      found === undefined
        ? savedAs(input, from, into, item!, messageId)
        : mayBeFor(into, found)
          ? found
          : undefined;
    if (message === undefined) continue;
    const to = into.job.id;
    refiled.set(to, [...(refiled.get(to) ?? []), message]);
  }
  return refiled;
};
/**
 * A note of the user's as a job has it on record, for one older than fwai reads: whole, and written
 * in the window or a thread of the job it goes to. An answer does not keep where they wrote it.
 */
const savedAs = (
  input: OperationInput,
  from: JobDetail,
  into: JobDetail,
  item: JobDetail["items"][number],
  id: string,
): UserMessage | undefined => {
  if (item.kind !== "note") return undefined;
  const { text, threadId, cut, saidAt, at } = item.body;
  if (
    cut === true ||
    text.trim() === "" ||
    text.length > USER_WORDS_MAX ||
    threadId === undefined ||
    inItsThread(from, threadId) ||
    (threadId !== input.windowId && !inItsThread(into, threadId))
  ) {
    return undefined;
  }
  return { id, threadId, text, own: text, now: false, at: saidAt ?? at, answers: [] };
};

const applyAll = (
  ops: ReadonlyArray<FwaiJobOperation>,
  given: OperationInput,
): OperationOutcome => {
  const refiled = refiledIn(ops, given);
  const input = refiled.size === 0 ? given : { ...given, refiled };
  const jobs = new Map(input.jobs);
  const created: Array<JobDetail> = [];
  const lines: Array<string> = [];
  const effects: Array<JobEffect> = [];
  const separated: Array<Separation> = [];
  const replace = (next: ReadonlyMap<number, JobDetail>) => {
    for (const [id, detail] of next) jobs.set(id, detail);
  };
  for (const op of ops) {
    if (op.op === "open") {
      if (op.name === undefined || op.result === undefined) {
        refuse("`open` needs `name` and `result`.");
      }
      created.push(newJob({ ...op, name: op.name!, result: op.result!, now: input.now }));
      // Its number is known once it is stored.
      lines.push(`#${created.length - 1}`);
      continue;
    }
    if (op.op === "ask" && op.job === undefined && op.item === undefined) {
      // Of no job, it waits until it is answered all the same.
      const name = clip(op.text ?? "", 120);
      const fresh = newJob({ name, result: SAYS.answer, unfiled: true, now: input.now });
      created.push(withItem(fresh, askedNow(op, input)));
      lines.push(`#${created.length - 1}`);
      continue;
    }
    if (op.job === undefined) refuse(`\`${op.op}\` needs \`job\`.`);
    const id = jobNumber(op.job!);
    const start = jobs.get(id) ?? refuse(`There is no job ${op.job}.`);
    if (op.op === "file") {
      if (!start.job.unfiled) refuse(`${op.job} is filed already.`);
      if (op.as === "job") {
        jobs.set(
          id,
          withJob(
            start,
            { unfiled: false },
            {
              name: op.name ?? start.job.body.name,
              result: op.result ?? start.job.body.result,
              ...(op.aliases === undefined ? {} : { aliases: op.aliases }),
            },
          ),
        );
        lines.push(`${op.job} is a job of its own.`);
        continue;
      }
      const to = op.to === undefined ? undefined : jobNumber(op.to);
      const target = to === undefined ? undefined : jobs.get(to);
      if (op.as !== "none" && (target === undefined || to === id)) {
        refuse("`file` needs `to`, an existing job, or `as` job or none.");
      }
      if (target !== undefined) {
        mustBeOpen(target);
        jobs.set(to!, mergeUnfiled(start, target, input.now));
      }
      jobs.set(id, {
        ...withJob(
          start,
          { judgment: "filed", unfiled: false, closedAt: input.now },
          { filedInto: to ?? null },
        ),
        // Nobody is to answer what belongs to no job; what went elsewhere is asked there.
        ...(target === undefined ? { items: withoutQuestions(start, input.now).items } : {}),
        runs: target === undefined ? start.runs : [],
      });
      lines.push(target === undefined ? `${op.job} is no job.` : `${op.job} went into ${op.to}.`);
      continue;
    }
    if (op.op === "chain") {
      const other = op.to === undefined ? undefined : jobs.get(jobNumber(op.to));
      if (other === undefined || other === start) refuse("`chain` needs `to`, another job.");
      if (op.quote !== undefined) quoted(input, op.quote);
      const next = chainJobs(
        jobs,
        start,
        other!,
        op.quote === undefined ? [...input.separations, ...separated] : null,
      );
      if (isRefusal(next)) throw next;
      replace(next);
      lines.push(`${op.job} and ${op.to} are on one chain. Tell your user.`);
      continue;
    }
    if (op.op === "unchain") {
      if (start.job.chainId === null) refuse(`${op.job} is on no chain.`);
      if (op.quote !== undefined) {
        quoted(input, op.quote);
        const from = chainMembers(jobs, start).map(({ job }) => job.id);
        separated.push({ job: id, from: from.filter((member) => member !== id) });
      }
      replace(unchainJob(jobs, start, input.now));
      lines.push(`${op.job} is off its chain. Give it an owner if it still needs work.`);
      continue;
    }
    const { detail, line, effect } = change(start, op, { ...input, jobs });
    jobs.set(id, detail);
    const said = op.quote === undefined ? undefined : wroteIt(input, start, op.quote);
    lines.push(
      said === undefined
        ? line
        : `${line}${askedApart(start, said, input.around, op.op === "answer" ? op.item : undefined)}`,
    );
    if (effect !== undefined) effects.push(effect);
  }
  for (const op of ops) {
    if (op.op !== "note" || op.as !== "withdrawn") continue;
    const messageId = wordsOf(
      input.jobs.get(jobNumber(op.job!))?.items.find(({ id }) => `i${id}` === op.item),
    );
    const into = jobs.get(jobNumber(op.to!))!;
    const isThere =
      isOpen(into) &&
      (itemsOf(into, "note").some(
        ({ status, body }) =>
          status === "active" && body.messageId === messageId && body.heard !== true,
      ) ||
        itemsOf(into, "question").some(
          ({ status, body }) => status === "answered" && body.answeredBy === messageId,
        ));
    if (!isThere) {
      refuse(
        `Put their words on ${op.to} in the same call (op note with \`job\` ${op.to} and \`quote\`): withdrawing is only for words you put on the wrong job.`,
      );
    }
  }
  return { jobs, created, lines, effects, separated };
};

/** All operations or none: the first that is refused is returned instead. */
export const applyOperations = (
  ops: ReadonlyArray<FwaiJobOperation>,
  input: OperationInput,
): OperationOutcome | FwaiJobRefusal => {
  try {
    return applyAll(ops, input);
  } catch (error) {
    if (isRefusal(error)) return error;
    throw error;
  }
};
