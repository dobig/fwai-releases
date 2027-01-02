import type {
  EnvironmentId,
  FwaiJobCounts,
  FwaiJobId,
  FwaiJobQuestion,
  FwaiJobSummary,
  FwaiJobTimelineEntry,
  MessageId,
  ServerConfig,
  ThreadId,
} from "@t3tools/contracts";
import * as Layer from "effect/Layer";
import { mSource } from "gt-i18n";
import { Atom, AtomRegistry } from "effect/reactivity";
import { describe, expect, it } from "vite-plus/test";

import {
  inlineOptionsStatus,
  type InlineOptionsTimelineMessage,
  parseInlineOptionsMessage,
} from "../inlineOptions/inlineOptions.ts";
import { makeInlineOptionsStore } from "../inlineOptions/inlineOptionsStore.ts";
import { createBotJobsState } from "../../state/fwaiBotJobs.ts";
import { jobPersonText, jobReasonText, jobWithoutOwnerText } from "./jobCopy.ts";
import {
  jobAnswering,
  jobAnswers,
  jobOthers,
  jobOwnerName,
  jobQuestionChoices,
  jobStepBlocks,
  NO_JOB_ANSWERS,
  pickedAnswer,
  withSentAnswers,
} from "./jobDetail.ts";
import {
  filterCount,
  jobGroups,
  jobPagesFor,
  shortChain,
  urgentRowsFirst,
  withJobsEvent,
  withOlderJobs,
} from "./jobList.ts";
import { jobPlace, jobPlaceNow } from "./jobPlace.ts";
import { keepJobQuestions, windowQuestionsByReply } from "./jobQuestions.ts";

// oxlint-disable-next-line effecttsgo/global-date -- an afternoon where the test runs
const NOW = new Date(2026, 11, 29, 15).getTime();
const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;
const COUNTS: FwaiJobCounts = {
  waiting_for_user: 0,
  error: 0,
  running: 0,
  external: 0,
  parked: 0,
  done: 0,
  dropped: 0,
  unread: 0,
  total: 0,
};

const job = (number: number, change: Partial<FwaiJobSummary> = {}): FwaiJobSummary => ({
  id: `J${number}` as FwaiJobId,
  version: 1,
  name: `任务 ${number}`,
  chain: null,
  state: "done",
  reason: null,
  stateSince: NOW,
  checkedAt: NOW,
  lastActiveAt: NOW,
  waitingSince: null,
  openQuestions: 0,
  runningCount: 0,
  unmetConditions: 0,
  owner: null,
  ...change,
});
const waiting = (number: number, since: number, change: Partial<FwaiJobSummary> = {}) =>
  job(number, { state: "waiting_for_user", waitingSince: since, lastActiveAt: since, ...change });
const shape = (groups: ReturnType<typeof jobGroups>) =>
  groups.map(({ key, rows }) => [key, rows.map(({ top }) => top.id)]);

describe("the conversation of a job", () => {
  const owner = { threadId: "owner" as ThreadId };
  const asked = (messageId: string, status: "open" | "answered") => ({
    messageId: messageId as MessageId,
    question: "1",
    status,
  });

  it("is its owner's, or the Bot's where it asked about it last, still open first", () => {
    const windowQuestions = [asked("first", "open"), asked("second", "answered")];
    expect(
      [
        job(1, { owner: { ...owner, providerInstanceId: "claude" as never }, windowQuestions }),
        job(2, { windowQuestions }),
        job(3, { windowQuestions: [asked("first", "answered"), asked("second", "answered")] }),
        job(4),
        job(5, { owner, windowQuestions }),
      ].map(jobPlace),
    ).toEqual([
      { kind: "owner", threadId: "owner" },
      { kind: "window", messageId: "first", ownerGone: false },
      { kind: "window", messageId: "second", ownerGone: false },
      { kind: "window", messageId: null, ownerGone: false },
      { kind: "window", messageId: "first", ownerGone: true },
    ]);
  });

  it("is the window's when the owner's thread was deleted a moment ago", async () => {
    const known = job(1, { owner: { ...owner, providerInstanceId: "codex" as never } });
    const gone = job(1, { owner });
    const place = (listed: boolean, read: () => Promise<FwaiJobSummary | null>) =>
      jobPlaceNow(known, { isListed: () => listed, read });
    const theOwners = { kind: "owner", threadId: "owner" };
    expect(await place(false, async () => gone)).toEqual({
      kind: "window",
      messageId: null,
      ownerGone: true,
    });
    // One that is there, or that nobody can tell about, opens as it was known.
    expect(await place(true, async () => gone)).toEqual(theOwners);
    expect(await place(false, async () => known)).toEqual(theOwners);
    expect(await place(false, async () => null)).toEqual(theOwners);
    // Nor does it lead anywhere once the user went on to something else.
    let movedOn = false;
    const late = jobPlaceNow(known, {
      isListed: () => false,
      read: async () => known,
      hasMovedOn: () => movedOn,
    });
    movedOn = true;
    expect(await late).toBeNull();
    // Only the last of two clicks leads anywhere.
    const first = place(false, async () => known);
    expect(await Promise.all([first, place(false, async () => gone)])).toEqual([
      null,
      expect.objectContaining({ kind: "window" }),
    ]);
  });

  it("is reached by one link: the others who worked on it are listed without its owner", () => {
    const person = (threadId: string, role: "owner" | "helper" | "review", title: string) => ({
      threadId: threadId as ThreadId,
      role,
      title,
      status: "ok" as const,
    });
    const people = [
      person("owner", "owner", "任务 1"),
      person("first", "owner", "查原因"),
      person("help", "helper", "查数据库"),
    ];
    const record = { people, job: job(1, { owner }) };
    expect(jobOthers(record).map((one) => jobPersonText(one, mSource))).toEqual([
      "Previous owner · Done",
      "Subagent · Done",
    ]);
    expect(jobOthers({ people: people.slice(0, 1), job: record.job })).toEqual([]);
    expect(
      [record, { ...record, job: { ...record.job, name: "别的名字" } }].map(jobOwnerName),
    ).toEqual([null, "任务 1"]);
  });

  it("shows details that agree with its state while nobody has it", () => {
    const states = ["running", "waiting_for_user", "external", "done", "error"] as const;
    const texts = (reason: string | null) =>
      states.map((state) => jobWithoutOwnerText({ state, reason }, mSource));
    expect(texts(null)).toEqual(["fwai Bot is on it", null, "Waiting", null, null]);
    expect(texts("等样品照片")[2]).toBe("等样品照片");
  });
});

describe("the groups", () => {
  it("keep what waits together whatever its age, and count what runs as today", () => {
    const jobs = [
      job(1, { lastActiveAt: NOW - 40 * DAY }),
      job(2, { lastActiveAt: NOW - 3 * DAY }),
      job(3, { lastActiveAt: NOW - 14 * HOUR }),
      job(4, { state: "running", lastActiveAt: NOW - 2 * DAY }),
      waiting(5, NOW - HOUR),
      waiting(6, NOW - 20 * DAY),
      job(7, { lastActiveAt: NOW - 16 * HOUR }),
    ];
    expect(shape(jobGroups(jobs, NOW))).toEqual([
      ["today", ["J3", "J4"]],
      ["waiting", ["J6", "J5"]],
      ["week", ["J7", "J2"]],
      ["older", ["J1"]],
    ]);
    expect(shape(jobGroups(jobs, NOW, "running"))).toEqual([["today", ["J4"]]]);
  });

  it("show a chain as its neediest job, and find it by the state it shows", () => {
    const chain = "J1" as FwaiJobId;
    const jobs = [
      job(1, { chain }),
      waiting(3, NOW - HOUR, { chain }),
      job(4, { chain, state: "running" }),
      ...[5, 6, 7].map((number) => job(number, { chain, state: "external" })),
    ];
    expect(jobGroups(jobs, NOW, "done")).toEqual([]);
    const groups = jobGroups(jobs, NOW, "waiting_for_user");
    expect(shape(groups)).toEqual([["waiting", ["J3"]]]);
    const { jobs: shown, rest } = shortChain(groups[0]!.rows[0]!);
    expect([shown.map(({ id }) => id), rest]).toEqual([["J4", "J6", "J7"], 2]);
  });

  it("put a chain where the job of it that waits longest would be", () => {
    const chain = "J1" as FwaiJobId;
    const jobs = [
      waiting(1, NOW - 3 * HOUR, { chain }),
      waiting(4, NOW - HOUR / 12, { chain }),
      waiting(2, NOW - HOUR),
    ];
    expect(shape(jobGroups(jobs, NOW))).toEqual([["waiting", ["J1", "J2"]]]);
  });

  it("count a chain once, and what the server counts by its numbers", () => {
    const chain = "J1" as FwaiJobId;
    const list = {
      jobs: new Map(
        [job(1, { chain }), job(2, { chain, state: "error" }), job(3, { state: "running" })].map(
          (one) => [one.id, one],
        ),
      ),
      counts: { ...COUNTS, done: 41, error: 1, running: 1, unread: 7 },
    };
    expect([filterCount(list, "unread"), filterCount(list, "running")]).toEqual([7, 1]);
    // Of two that are done, the one not read yet speaks for the chain.
    const done = [job(1, { chain, unread: true }), job(2, { chain })];
    expect(shape(jobGroups(done, NOW, "unread"))).toEqual([["today", ["J1"]]]);
  });

  it("read the first page of a filter for ended jobs unasked, and none for the others", () => {
    const pages = (asked: number) =>
      ([null, "unread", "done", "parked", "running"] as const).map(
        (filter) => jobPagesFor(filter, asked).pages,
      );
    expect([pages(0), pages(3)]).toEqual([
      [0, 1, 1, 0, 0],
      [3, 3, 3, 0, 0],
    ]);
  });

  it("let what runs or failed lead a short list", () => {
    const jobs = [
      job(1, { state: "error", lastActiveAt: NOW - 3 * HOUR }),
      job(2),
      job(3, { state: "running", lastActiveAt: NOW - HOUR }),
    ];
    const [today] = jobGroups(jobs, NOW);
    expect(urgentRowsFirst(today!.rows).map(({ top }) => top.id)).toEqual(["J3", "J1", "J2"]);
  });
});

describe("the list", () => {
  it("takes changes in, never an older copy, and starts over with each connection", () => {
    const first = withJobsEvent(null, {
      type: "snapshot",
      jobs: [job(1, { version: 5 }), job(2)],
      counts: COUNTS,
      older: null,
    });
    const next = withJobsEvent(first, {
      type: "changed",
      jobs: [job(1, { version: 4, name: "old" }), job(3)],
      removed: ["J2" as FwaiJobId],
      counts: COUNTS,
    });
    expect([...next.jobs.values()].map(({ id, name }) => [id, name])).toEqual([
      ["J1", "任务 1"],
      ["J3", "任务 3"],
    ]);
    const again = withJobsEvent(next, { type: "snapshot", jobs: [], counts: COUNTS, older: null });
    expect(again.jobs.size).toBe(0);
  });
});

describe("the steps", () => {
  const step = (
    id: string,
    status: FwaiJobTimelineEntry["status"],
    change: Partial<FwaiJobTimelineEntry> = {},
  ): FwaiJobTimelineEntry => ({
    id,
    kind: "step",
    text: id,
    status,
    startedAt: 1,
    endedAt: null,
    attempt: 1,
    ...change,
  });
  const blocks = (...timeline: ReadonlyArray<FwaiJobTimelineEntry>) =>
    jobStepBlocks({ timeline }).map((block) =>
      block.kind === "step" ? block.step.id : [block.kind, ...block.steps.map(({ id }) => id)],
    );

  it("put what runs at once together and fold a long row of finished ones", () => {
    expect(
      blocks(
        step("a", "done"),
        step("b", "running"),
        step("c", "running"),
        step("c1", "done", { parentId: "c" }),
        step("d", "planned"),
      ),
    ).toEqual(["a", ["together", "b", "c"], "d"]);
    const done = ["1", "2", "3", "4", "5", "6"].map((id) => step(id, "done"));
    expect(blocks(...done, step("z", "running"))).toEqual([
      ["folded", "1", "2", "3", "4", "5", "6"],
      "z",
    ]);
  });

  it("fall back to the owner's turns, and show a question that holds up no step", () => {
    const run = step("run", "done", { kind: "run" });
    const asked = step("q", "running", { kind: "question", waiting: true });
    expect(blocks(run, asked)).toEqual(["run", "q"]);
    expect(blocks(run, step("s", "done"))).toEqual(["s"]);
  });
});

describe("answers from the job", () => {
  const question = (item: string, parts: ReadonlyArray<string>): FwaiJobQuestion => ({
    item,
    status: "open",
    askedAt: 1,
    parts: parts.map((id) => ({
      id,
      text: `${item} ${id}?`,
      multiple: false,
      options: [{ label: "A" }, { label: "B" }],
    })),
  });

  it("send only questions answered in every part", () => {
    const questions = [question("i1", ["answer"]), question("i2", ["x", "y"])];
    expect(questions.flatMap(jobQuestionChoices).map(({ id }) => id)).toEqual([
      "i1:answer",
      "i2:x",
      "i2:y",
    ]);
    const answers = { selections: { "i1:answer": ["A"], "i2:x": ["B"] }, custom: {} };
    expect(jobAnswers(questions, answers)).toEqual([
      { item: "i1", parts: [{ id: "answer", picks: ["A"] }] },
    ]);
    expect(
      jobAnswers(questions, { ...answers, custom: { "i2:y": " mine " } })[1]?.parts[1],
    ).toEqual({ id: "y", picks: [], other: "mine" });
  });
});

describe("answering a job", () => {
  const one = (options: ReadonlyArray<string>): FwaiJobQuestion => ({
    item: "i1",
    status: "open",
    askedAt: 1,
    parts: [
      { id: "answer", text: "?", multiple: false, options: options.map((label) => ({ label })) },
    ],
  });

  it("sends nothing a second time, and the same pick again after a failure", () => {
    const { parts, sendOnPick } = jobAnswering([one(["A", "B"])], NO_JOB_ANSWERS);
    expect(sendOnPick).toBe(true);
    const draft = { ...NO_JOB_ANSWERS, answers: pickedAnswer(parts[0]!.choice, "A") };
    expect(pickedAnswer(parts[0]!.choice, "A")).toEqual(draft.answers);
    const { ready } = jobAnswering([one(["A", "B"])], draft);
    expect(ready).toEqual([{ item: "i1", parts: [{ id: "answer", picks: ["A"] }] }]);
    expect(jobAnswering([one(["A", "B"])], withSentAnswers(draft, ready)).ready).toEqual([]);
    // With no options there is nothing to pick: words are typed first.
    expect(jobAnswering([one([])], NO_JOB_ANSWERS).sendOnPick).toBe(false);
  });
});

it("what fwai says is in the reader's language, and what others say as they said it", () => {
  const read = (more: Partial<FwaiJobSummary>) => jobReasonText(job(1, more), mSource);
  const reasonAs = [{ code: "owner_failed" }, { code: "step_failed", value: "a" }];
  expect(read({ reason: "its owner failed; step a failed", reasonAs })).toBe(
    "The agent failed · A step failed",
  );
  expect(read({ reason: "哪个颜色？" })).toBe("哪个颜色？");
  // "Failed" says it already.
  expect(read({ reason: "nobody has taken it on", reasonAs: [{ code: "nobody" }] })).toBeNull();
  // From a newer server.
  expect(read({ reason: "something new", reasonAs: [{ code: "new" }] })).toBe("something new");
});

describe("a card in the Bot's window", () => {
  const asks = (messageId: string, label: string): InlineOptionsTimelineMessage => ({
    role: "assistant",
    messageId,
    streaming: false,
    asks: true,
    questions: parseInlineOptionsMessage(`\`\`\`options\nid: 1\nlabel: ${label}\n- A\n- B\n\`\`\``)!
      .questions,
  });
  const says = (messageId: string, text: string): InlineOptionsTimelineMessage => ({
    role: "user",
    messageId,
    streaming: false,
    text,
    own: true,
  });
  type Record = Parameters<typeof keepJobQuestions>[1];
  /** Each question on record as open, for the job named after its reply. */
  const allOpen = (timeline: ReadonlyArray<InlineOptionsTimelineMessage>): Record =>
    new Map(
      timeline.flatMap(({ messageId, questions }) =>
        questions === undefined
          ? []
          : [
              [
                messageId,
                questions.map(({ id }) => ({
                  messageId: messageId as MessageId,
                  question: id,
                  status: "open" as const,
                  job: { id: 1, name: `任务 ${messageId}` },
                })),
              ],
            ],
      ),
    );
  const status = (
    timeline: ReadonlyArray<InlineOptionsTimelineMessage>,
    record = allOpen(timeline),
    reply = "a1",
  ) => inlineOptionsStatus(keepJobQuestions(timeline, record), reply);

  it("stays open through other talk and other questions, until its answer", () => {
    const talk = [asks("a1", "改法"), says("u1", "发票呢？"), asks("a2", "通知")];
    expect(status(talk)).toEqual({ kind: "answerable", partly: true });
    expect(inlineOptionsStatus(talk, "a1").kind).toBe("readonly");
    expect(status([...talk, says("u2", "改法：A")])).toEqual({
      kind: "readonly",
      answer: "改法：A",
    });
    // Asked again, the newer card is the one to answer.
    expect(status([...talk, asks("a3", "改法")]).kind).toBe("readonly");
  });

  it("leaves the others open when one was asked again, or is the only one on record", () => {
    const two = {
      ...asks("a1", "改法"),
      questions: ["改法", "通知"].flatMap((label, index) =>
        asks("x", label).questions!.map((question) => ({ ...question, id: `${index + 1}` })),
      ),
    };
    const left = (settled: string) => ({
      kind: "answerable",
      settled: { ids: new Set([settled]) },
    });
    expect(status([two, asks("a2", "改法")])).toMatchObject(left("1"));
    const record = new Map([
      [
        "a1",
        [{ messageId: "a1" as never, question: "1", status: "answered" as const, answer: "B" }],
      ],
    ]);
    expect(status([two], record)).toMatchObject(left("1"));
    expect(status([two, says("u1", "通知：A")], record)).toEqual({
      kind: "readonly",
      answer: "改法：B\n通知：A",
    });
  });

  it("is closed once no job holds its question open, also after a new start", () => {
    const card = asks("a1", "改哪个？");
    const over = { messageId: "a1" as MessageId, question: "1", status: "dropped" as const };
    const none = { waiting: 0 } as unknown as FwaiJobCounts;
    const list = withJobsEvent(null, {
      type: "snapshot",
      jobs: [job(1, { state: "done", windowQuestions: [over] })],
      counts: none,
      older: null,
    });
    const closed = { kind: "readonly", answer: null };
    expect(status([card], windowQuestionsByReply(list.jobs.values()))).toEqual(closed);
    // Its job was none, so only the list itself can say so.
    const filed = withJobsEvent(
      { ...list, jobs: new Map() },
      { type: "changed", jobs: [], removed: [], counts: none, settledQuestions: [over] },
    );
    const record = windowQuestionsByReply(filed.jobs.values(), filed.settledQuestions);
    expect(status([card], record)).toEqual(closed);
    // One nothing is on record of takes an answer while it is the latest, and none after.
    const later = [card, says("u1", "都行")];
    expect([status([card], new Map()).kind, status(later, new Map()).kind]).toEqual([
      "answerable",
      "readonly",
    ]);
  });

  it("answers one of two that read the same, and says whose when it is the older", () => {
    const two = [asks("a1", "合并"), asks("a2", "合并")].map((reply, index) => ({
      ...reply,
      questions: reply.questions!.map((question) => ({ ...question, id: `i${index + 1}` })),
    }));
    const kinds = (text: string) => {
      const timeline = [...two, says("u1", text)];
      return ["a1", "a2"].map((reply) => status(timeline, allOpen(two), reply).kind);
    };
    expect(kinds("合并：A")).toEqual(["answerable", "readonly"]);
    const store = makeInlineOptionsStore(AtomRegistry.make());
    const ref = { environmentId: "env" as EnvironmentId, threadId: "thread" as ThreadId };
    store.setAnswers(ref, "a1", two[0]!.questions, { selections: { i1: ["A"] }, custom: {} });
    const text = store.composeForSend(ref, keepJobQuestions(two, allOpen(two)), "");
    expect(text).toBe("合并（任务 a1）：A");
    expect(kinds(text)).toEqual(["readonly", "answerable"]);
    // What fwai wrote from an answer in the list is on record, and closes no other card.
    const written = { ...says("fwai-job-answer:1", "合并：A") };
    expect(status([...two, written], allOpen(two), "a2").kind).toBe("answerable");
  });

  it("names two that read the same in one reply by the jobs they are open for", () => {
    const reply = {
      ...asks("a1", "合并"),
      questions: ["i7", "i5", "i6"].map((id) => ({ ...asks("x", "合并").questions![0]!, id })),
    };
    const question = (id: string, state: "open" | "answered") => ({
      messageId: "a1" as MessageId,
      question: id,
      status: state,
    });
    // The first card is for two jobs, and was answered for the older of them already.
    const jobs = [
      job(12, { name: "手机", windowQuestions: [question("i7", "open"), question("i5", "open")] }),
      job(3, { name: "桌面", windowQuestions: [question("i7", "answered")] }),
      job(9, { name: "网页", windowQuestions: [question("i7", "open"), question("i6", "open")] }),
    ];
    const timeline = keepJobQuestions([reply], windowQuestionsByReply(jobs));
    const store = makeInlineOptionsStore(AtomRegistry.make());
    const ref = { environmentId: "env" as EnvironmentId, threadId: "thread" as ThreadId };
    const sent = (id: string) => {
      store.setAnswers(ref, "a1", reply.questions, { selections: { [id]: ["A"] }, custom: {} });
      return store.composeForSend(ref, timeline, "");
    };
    expect(["i7", "i5", "i6"].map(sent)).toEqual([
      "合并（网页）：A",
      "合并（手机）：A",
      "合并（网页 2）：A",
    ]);
    const after = [...timeline, says("u1", "合并（网页 2）：A")];
    expect(inlineOptionsStatus(after, "a1")).toMatchObject({
      kind: "answerable",
      settled: { ids: new Set(["i6"]) },
    });
  });

  it("asks for two jobs until both have their answer", () => {
    const card = asks("a1", "合并");
    const record = (...states: ReadonlyArray<"open" | "answered">) =>
      new Map([
        [
          "a1",
          states.map((state) => ({
            messageId: "a1" as MessageId,
            question: "1",
            status: state,
            answer: "A",
          })),
        ],
      ]);
    expect(status([card], record("answered", "open")).kind).toBe("answerable");
    expect(status([card], record("answered", "answered"))).toEqual({
      kind: "readonly",
      answer: "合并：A",
    });
  });

  it("reads the lines of one message together, also where only some name their job", () => {
    const reply = {
      ...asks("a1", "网页合并"),
      questions: ["网页合并", "手机合并"].flatMap((label, index) =>
        asks("x", label).questions!.map((question) => ({ ...question, id: `${index + 1}` })),
      ),
    };
    const open = (question: string, id: number, name: string) => ({
      messageId: "a1" as never,
      question,
      status: "open" as const,
      job: { id, name },
    });
    const record = new Map([["a1", [open("1", 1, "网页"), open("2", 2, "手机")]]]);
    expect(status([reply, says("u1", "网页合并：A\n手机合并（手机）：B")], record)).toEqual({
      kind: "readonly",
      answer: "网页合并：A\n手机合并：B",
    });
  });

  it("closes when it was answered elsewhere, and shows what was picked", () => {
    const record = (state: "open" | "answered") =>
      new Map([["a1", [{ messageId: "a1" as never, question: "1", status: state, answer: "B" }]]]);
    expect(status([asks("a1", "改法")], record("open")).kind).toBe("answerable");
    expect(status([asks("a1", "改法")], record("answered"))).toEqual({
      kind: "readonly",
      answer: "改法：B",
    });
  });

  it("keeps the questions nobody answered open when others were, here or elsewhere", () => {
    const reply = {
      ...asks("a1", "改法"),
      questions: ["改法", "通知", "日期"].flatMap((label, index) =>
        asks("x", label).questions!.map((question) => ({ ...question, id: `${index + 1}` })),
      ),
    };
    const record = new Map([
      [
        "a1",
        [
          { messageId: "a1" as never, question: "1", status: "answered" as const, answer: "B" },
          { messageId: "a1" as never, question: "2", status: "open" as const },
          { messageId: "a1" as never, question: "3", status: "open" as const },
        ],
      ],
    ]);
    const partly = status([reply, says("u1", "通知：A")], record);
    expect(partly).toEqual({
      kind: "answerable",
      partly: true,
      settled: {
        ids: new Set(["1", "2"]),
        answers: { selections: { "1": ["B"], "2": ["A"] }, custom: {} },
      },
    });
    expect(status([reply, says("u1", "通知：A"), says("u2", "日期：明天")], record)).toEqual({
      kind: "readonly",
      answer: "改法：B\n通知：A\n日期：明天",
    });
  });
});

describe("older jobs", () => {
  /** A server whose pages of ended jobs start at these times, the first where the list ends. */
  const paging = (starts: ReadonlyArray<number>, broken?: string) => {
    const at = (index: number) =>
      index < starts.length
        ? { lastActiveAt: starts[index]!, id: `J${index + 1}` as FwaiJobId }
        : null;
    const list = { jobs: new Map(), counts: COUNTS, older: at(0) };
    return (pages: number, since: number | null = NOW - 6 * DAY) => {
      const known = withOlderJobs(list, { since, pages }, ({ id }) => {
        const page = Number(id.slice(1));
        return id === broken ? "failed" : { jobs: [job(100 + page)], older: at(page) };
      });
      return [known.jobs.size, known.older?.id, known.failed?.id];
    };
  };

  it("come a page a click, also when the week took pages of its own", () => {
    const known = paging([NOW - DAY, NOW - 2 * DAY, NOW - 9 * DAY, NOW - 20 * DAY]);
    expect([known(0), known(1), known(2)]).toEqual([
      [2, "J3", undefined],
      [3, "J4", undefined],
      [4, undefined, undefined],
    ]);
    // A filter by state has no group to fill.
    expect(known(1, null)).toEqual([1, "J2", undefined]);
  });

  it("fill a week only so far by themselves, and say where a page failed", () => {
    const endless = paging(Array.from({ length: 40 }, (_, index) => NOW - index));
    expect([endless(0)[0], endless(3)[0]]).toEqual([20, 23]);
    expect(paging([NOW - 9 * DAY, NOW - 10 * DAY], "J2")(2)).toEqual([1, "J2", "J2"]);
  });
});

it("are kept from builds without them, older servers and a colleague's environment", () => {
  const shown = (change: { open?: boolean; capability?: boolean; shared?: boolean }) => {
    const state = createBotJobsState({
      // Only asking for jobs would use it.
      runtime: Atom.runtime(Layer.empty) as never,
      open: change.open ?? true,
      serverConfigAtom: () =>
        Atom.make({
          environment: { capabilities: { botJobs: change.capability ?? true } },
        } as unknown as ServerConfig),
      isSharedEnvironmentAtom: () => Atom.make(change.shared ?? false),
    });
    return AtomRegistry.make().get(state.availableAtom("env" as EnvironmentId));
  };
  expect(shown({})).toBe(true);
  expect(shown({ open: false })).toBe(false);
  expect(shown({ capability: false })).toBe(false);
  expect(shown({ shared: true })).toBe(false);
});
