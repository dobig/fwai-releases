import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { AtomRegistry } from "effect/reactivity";
import {
  readAloudPosition,
  readAloudShownText,
  readAloudSpeech,
  readAloudTapAtShown,
} from "@t3tools/shared/read-aloud";
import { parseMarkdownWithMath } from "@t3tools/shared/markdownMath";
import type { Nodes } from "mdast";
import { describe, expect, it } from "vite-plus/test";

import {
  answeredInlineQuestionCount,
  blankInlineOptionsCards,
  composeInlineOptionsMessage,
  formatInlineOptionsAnswer,
  inlineAnswersFromMessage,
  inlineOptionsNativeMarkdown,
  inlineOptionsNativeQuestions,
  inlineOptionsQuestionForFence,
  inlineOptionsStatus,
  inlineOptionsTimelineMessages,
  NO_INLINE_OPTIONS_ANSWERS,
  parseInlineOptionsBlock,
  parseInlineOptionsMessage,
  pickInlineOption,
  recommendedInlineAnswers,
  recommendedInlineSelections,
  setInlineOtherText,
  toggleInlineOption,
  toggleInlineOther,
  type InlineOptionsAnswers,
  withPendingInlineOptionsMessages,
  type InlineOptionsTimelineMessage,
} from "./inlineOptions.ts";
import { makeInlineOptionsStore } from "./inlineOptionsStore.ts";

const REPLY = `Two things to settle.

**1. Where is data stored?** Local is simpler, cloud syncs devices.

\`\`\`options
id: 1
label: 数据存哪
- 存本地 (recommended)
- 存云端
\`\`\`

2. Which platforms?

   \`\`\`options
   id: 2
   label: Platforms
   multiple: true
   - Web （推荐）
   - iOS (Recommended)
   - Android
   \`\`\`

\`\`\`markdown
\`\`\`options
id: 3
label: Not a question
- a
- b
\`\`\`
\`\`\`
`;

describe("parseInlineOptionsMessage", () => {
  it("reads each block in order, with recommended markers, and skips fences inside code", () => {
    expect(parseInlineOptionsMessage(REPLY)?.questions).toEqual([
      {
        id: "1",
        label: "数据存哪",
        multiple: false,
        options: [
          { label: "存本地", recommended: true },
          { label: "存云端", recommended: false },
        ],
      },
      {
        id: "2",
        label: "Platforms",
        multiple: true,
        options: [
          { label: "Web", recommended: true },
          { label: "iOS", recommended: true },
          { label: "Android", recommended: false },
        ],
      },
    ]);
  });

  it.each([
    ["a single option", "id: 1\nlabel: L\n- only"],
    ["no id", "label: L\n- a\n- b"],
    ["an unknown line", "id: 1\nlabel: L\nprose here\n- a\n- b"],
    ["a field after the options", "id: 1\n- a\n- b\nlabel: L"],
    ["a repeated option", "id: 1\nlabel: L\n- a\n- a"],
  ])("falls back to code for %s", (_name, body) => {
    expect(parseInlineOptionsBlock(body)).toBeNull();
  });

  it("shows blocks that share an id, unclosed fences and fences unlike the reply's as code", () => {
    const duplicated =
      "```options\nid: 1\nlabel: A\n- a\n- b\n```\n\n```options\nid: 1\nlabel: B\n- c\n- d\n```\n\n```options\nid: 2\nlabel: C\n- e\n- f";
    // The repeated id leaves both blocks out; the unclosed one is not finished yet.
    expect(parseInlineOptionsMessage(duplicated)).toBeNull();
    const { questions } = parseInlineOptionsMessage(REPLY)!;
    expect(inlineOptionsQuestionForFence(questions, "id: 1\nlabel: A\n- a\n- b")).toBeNull();
    expect(
      inlineOptionsQuestionForFence(
        questions,
        "id: 2\nlabel: Platforms\nmultiple: true\n- Web （推荐）\n- iOS (Recommended)\n- Android",
      )?.id,
    ).toBe("2");
  });
});

describe("picking and sending", () => {
  const [storage, platforms] = parseInlineOptionsMessage(REPLY)!.questions as [
    NonNullable<ReturnType<typeof parseInlineOptionsBlock>>,
    NonNullable<ReturnType<typeof parseInlineOptionsBlock>>,
  ];

  it("replaces a single choice, toggles multiple ones in option order, and can clear", () => {
    let selections = toggleInlineOption(storage, {}, "存本地");
    selections = toggleInlineOption(storage, selections, "存云端");
    selections = toggleInlineOption(platforms, selections, "Android");
    selections = toggleInlineOption(platforms, selections, "Web");
    expect(selections).toEqual({ "1": ["存云端"], "2": ["Web", "Android"] });
    expect(toggleInlineOption(storage, selections, "存云端")).toEqual({ "2": ["Web", "Android"] });
    expect(recommendedInlineSelections([storage, platforms])).toEqual({
      "1": ["存本地"],
      "2": ["Web", "iOS"],
    });
  });

  const picks = (selections: InlineOptionsAnswers["selections"]): InlineOptionsAnswers => ({
    selections,
    custom: {},
  });

  it("writes one line per answered question that reads back to the same picks", () => {
    const answers = picks({ "1": ["存本地"], "2": ["Web", "Android"] });
    const answer = formatInlineOptionsAnswer([storage, platforms], answers);
    expect(answer).toBe("数据存哪：存本地\nPlatforms: Web, Android");
    expect(
      inlineAnswersFromMessage([storage, platforms], `${answer}\n\nAlso add a README.`),
    ).toEqual(answers);
    expect(inlineAnswersFromMessage([storage, platforms], "sounds good, go local")).toEqual(
      NO_INLINE_OPTIONS_ANSWERS,
    );
  });

  it("does not say the question's name twice, and still reads back the option", () => {
    const [once, several, named] = [
      "id: 1\nlabel: 地垫说明\n- 地垫说明：再试一次合进 main\n- 先放着",
      "id: 2\nlabel: Mat\nmultiple: true\n- Mat: again\n- Mat: later\n- later",
      "id: 3\nlabel: 地垫说明（地垫）\n- 地垫说明：再试一次合进 main\n- 先放着",
    ].map((block) => parseInlineOptionsBlock(block)!);
    const picked = {
      selections: {
        "1": ["地垫说明：再试一次合进 main"],
        "2": ["Mat: again", "Mat: later"],
        "3": ["地垫说明：再试一次合进 main"],
      },
      custom: {},
    };
    const questions = [once!, several!, named!];
    const answer = formatInlineOptionsAnswer(questions, picked);
    expect(answer).toBe(
      "地垫说明：再试一次合进 main\nMat: again, Mat: later\n地垫说明（地垫）：再试一次合进 main",
    );
    expect(inlineAnswersFromMessage(questions, answer)).toEqual(picked);
    // As clients wrote it before.
    expect(inlineAnswersFromMessage([once!], "地垫说明：地垫说明：再试一次合进 main")).toEqual({
      selections: { "1": picked.selections["1"] },
      custom: {},
    });
  });

  it("reads back options whose labels hold commas themselves", () => {
    const conflicts = parseInlineOptionsBlock(
      "id: 3\nlabel: 冲突怎么办\nmultiple: true\n- 保留两份，让用户选\n- 保留两份\n- 记录冲突日志\n- Merge, then ask",
    )!;
    for (const picked of [
      ["保留两份，让用户选", "记录冲突日志"],
      ["保留两份", "记录冲突日志"],
      ["保留两份，让用户选", "保留两份", "Merge, then ask"],
    ]) {
      const answers = picks({ "3": picked });
      const answer = formatInlineOptionsAnswer([conflicts], answers);
      expect(inlineAnswersFromMessage([conflicts], answer)).toEqual(answers);
    }
    // A line that is not wholly options is the user's own answer, read back as written.
    expect(inlineAnswersFromMessage([conflicts], "冲突怎么办：别的、记录冲突日志")).toEqual({
      selections: {},
      custom: { "3": "别的、记录冲突日志" },
    });
  });

  it("puts a partial answer before the composer text, separated by a blank line", () => {
    const registry = AtomRegistry.make();
    const store = makeInlineOptionsStore(registry);
    const ref = { environmentId: EnvironmentId.make("env"), threadId: ThreadId.make("thread") };
    const timeline: InlineOptionsTimelineMessage[] = [
      { role: "user", messageId: "u1", streaming: false, text: "plan it", own: true },
      { role: "assistant", messageId: "a1", streaming: false, asks: true },
    ];
    store.setAnswers(ref, "a1", [storage, platforms], picks({ "2": ["iOS"] }));
    expect(store.composeForSend(ref, timeline, "  Keep it small.  ")).toBe(
      "Platforms: iOS\n\nKeep it small.",
    );
    // Once the user has replied, the reply is closed and its picks no longer ride along.
    const replied = [
      ...timeline,
      { role: "user" as const, messageId: "u2", streaming: false, text: "x", own: true },
    ];
    expect(store.composeForSend(ref, replied, "next")).toBe("next");
  });

  it("counts a sent message the thread does not show yet as the reply's answer", () => {
    const registry = AtomRegistry.make();
    const store = makeInlineOptionsStore(registry);
    const ref = { environmentId: EnvironmentId.make("env"), threadId: ThreadId.make("thread") };
    const timeline: InlineOptionsTimelineMessage[] = [
      { role: "assistant", messageId: "a1", streaming: false },
    ];
    store.setAnswers(ref, "a1", [storage, platforms], picks({ "1": ["存云端"] }));
    expect(store.hasPicks(ref, timeline)).toBe(true);
    // Queued in the outbox or optimistic on screen: the reply is closed, so a second send while
    // the first is on its way carries no picks again.
    const sending = withPendingInlineOptionsMessages(timeline, [
      { messageId: "u2", text: "数据存哪：存云端" },
    ]);
    expect(inlineOptionsStatus(sending, "a1")).toEqual({
      kind: "readonly",
      answer: "数据存哪：存云端",
    });
    expect(store.hasPicks(ref, sending)).toBe(false);
    expect(store.composeForSend(ref, sending, "more")).toBe("more");
    // Once the thread shows it, it is not counted twice.
    const shown = [...timeline, { role: "user" as const, messageId: "u2", streaming: false }];
    expect(withPendingInlineOptionsMessages(shown, [{ messageId: "u2", text: "x" }])).toBe(shown);
    // Leaving the queue unsent opens the reply again with its picks; a delivered one frees them.
    expect(store.hasPicks(ref, timeline)).toBe(true);
    store.releaseClosed(ref, timeline);
    expect(registry.get(store.draftAtom(ref))).not.toBeNull();
    store.releaseClosed(ref, sending);
    expect(registry.get(store.draftAtom(ref))).toBeNull();
  });

  it("sends a pick once when the reply's other question stays open", () => {
    const store = makeInlineOptionsStore(AtomRegistry.make());
    const ref = { environmentId: EnvironmentId.make("env"), threadId: ThreadId.make("thread") };
    const reply: InlineOptionsTimelineMessage = {
      role: "assistant",
      messageId: "a1",
      streaming: false,
      questions: [storage, platforms],
      keptOpen: [
        { question: "1", status: "open" },
        { question: "2", status: "open" },
      ],
    };
    store.setAnswers(ref, "a1", [storage, platforms], picks({ "2": ["iOS"] }));
    const text = store.composeForSend(ref, [reply], "");
    const sent: InlineOptionsTimelineMessage[] = [
      reply,
      { role: "user", messageId: "u1", streaming: false, own: true, text },
    ];
    expect(text).toContain("iOS");
    expect(store.hasPicks(ref, sent)).toBe(false);
    expect(store.composeForSend(ref, sent, "next")).toBe("next");
    store.setAnswers(ref, "a1", [storage, platforms], picks({ "1": ["存云端"], "2": ["iOS"] }));
    expect(store.composeForSend(ref, sent, "")).not.toContain("iOS");
  });
});

describe("other answers", () => {
  const [storage, platforms] = parseInlineOptionsMessage(REPLY)!.questions as [
    NonNullable<ReturnType<typeof parseInlineOptionsBlock>>,
    NonNullable<ReturnType<typeof parseInlineOptionsBlock>>,
  ];
  const typed = (
    question: NonNullable<ReturnType<typeof parseInlineOptionsBlock>>,
    text: string,
    answers: InlineOptionsAnswers = NO_INLINE_OPTIONS_ANSWERS,
  ) => setInlineOtherText(question, toggleInlineOther(question, answers), text);

  it("writes the text in place of the labels and reads it back, separators and all", () => {
    const answers = typed(
      platforms,
      "Desktop first: macOS, Windows、Linux，later\n  maybe\r\nweb",
      typed(storage, "  先存本地：以后再说  "),
    );
    const answer = formatInlineOptionsAnswer([storage, platforms], answers);
    expect(answer).toBe(
      "数据存哪：先存本地：以后再说\nPlatforms：Desktop first: macOS, Windows、Linux，later maybe web",
    );
    expect(inlineAnswersFromMessage([storage, platforms], `${answer}\n\nThanks`)).toEqual({
      selections: {},
      custom: {
        "1": "先存本地：以后再说",
        "2": "Desktop first: macOS, Windows、Linux，later maybe web",
      },
    });
  });

  it("keeps an answer apart from the options, single choice or multiple", () => {
    let answers = pickInlineOption(storage, NO_INLINE_OPTIONS_ANSWERS, "存云端");
    answers = pickInlineOption(platforms, answers, "Web");
    answers = pickInlineOption(platforms, answers, "iOS");
    // Opening "Other" or typing blanks leaves the picks; real text replaces them.
    answers = typed(storage, "  ", answers);
    answers = typed(platforms, "", answers);
    expect(answers.selections).toEqual({ "1": ["存云端"], "2": ["Web", "iOS"] });
    answers = setInlineOtherText(storage, answers, "两边都存");
    answers = setInlineOtherText(platforms, answers, "Only the CLI");
    expect(answers).toEqual({
      selections: {},
      custom: { "1": "两边都存", "2": "Only the CLI" },
    });
    // Picking an option again drops the text, and the input with it.
    answers = pickInlineOption(storage, answers, "存本地");
    answers = pickInlineOption(platforms, answers, "Android");
    expect(answers).toEqual({ selections: { "1": ["存本地"], "2": ["Android"] }, custom: {} });
    // Closing "Other" drops its text too.
    answers = toggleInlineOther(storage, typed(storage, "x", answers));
    expect(answers.custom).toEqual({});
  });

  it("counts only text that is more than blanks as an answer", () => {
    const blank = typed(platforms, " \n\t ", typed(storage, ""));
    expect(answeredInlineQuestionCount([storage, platforms], blank)).toBe(0);
    expect(formatInlineOptionsAnswer([storage, platforms], blank)).toBe("");
    const one = setInlineOtherText(platforms, blank, " CLI ");
    expect(answeredInlineQuestionCount([storage, platforms], one)).toBe(1);
    expect(formatInlineOptionsAnswer([storage, platforms], one)).toBe("Platforms: CLI");
  });

  it("reads text that is exactly an option back as that option", () => {
    const answers = typed(platforms, "Web, Android", typed(storage, "存云端"));
    const answer = formatInlineOptionsAnswer([storage, platforms], answers);
    expect(inlineAnswersFromMessage([storage, platforms], answer)).toEqual({
      selections: { "1": ["存云端"], "2": ["Web", "Android"] },
      custom: {},
    });
    // A single choice holds one option, so a list of them is the user's own text.
    expect(inlineAnswersFromMessage([storage], "数据存哪：存本地、存云端")).toEqual({
      selections: {},
      custom: { "1": "存本地、存云端" },
    });
  });

  it("treats an option the agent named Other as an ordinary option", () => {
    const question = parseInlineOptionsBlock("id: 5\nlabel: 下一步\n- 先发版\n- 其他")!;
    const english = parseInlineOptionsBlock("id: 6\nlabel: Next\n- Ship\n- Other")!;
    const picked = pickInlineOption(
      english,
      pickInlineOption(question, NO_INLINE_OPTIONS_ANSWERS, "其他"),
      "Other",
    );
    expect(picked).toEqual({ selections: { "5": ["其他"], "6": ["Other"] }, custom: {} });
    const answer = formatInlineOptionsAnswer([question, english], picked);
    expect(answer).toBe("下一步：其他\nNext: Other");
    expect(inlineAnswersFromMessage([question, english], answer)).toEqual(picked);
    // The client's own "Other" with its own text stays custom.
    const custom = typed(question, "其他的再说", picked);
    expect(
      inlineAnswersFromMessage([question], formatInlineOptionsAnswer([question], custom)),
    ).toEqual({
      selections: {},
      custom: { "5": "其他的再说" },
    });
  });

  it("drops every answer's text when all recommended options are selected", () => {
    expect(recommendedInlineAnswers([storage, platforms])).toEqual({
      selections: { "1": ["存本地"], "2": ["Web", "iOS"] },
      custom: {},
    });
    const registry = AtomRegistry.make();
    const store = makeInlineOptionsStore(registry);
    const ref = { environmentId: EnvironmentId.make("env"), threadId: ThreadId.make("thread") };
    store.toggleOther(ref, "a1", [storage, platforms], storage);
    store.setOtherText(ref, "a1", [storage, platforms], storage, "自己定");
    store.selectRecommended(ref, "a1", [storage, platforms]);
    expect(registry.get(store.draftAtom(ref))?.answers).toEqual(
      recommendedInlineAnswers([storage, platforms]),
    );
  });

  it("sends a lone single choice's answer only from Send, once, and keeps it if that fails", async () => {
    const registry = AtomRegistry.make();
    const store = makeInlineOptionsStore(registry);
    const ref = { environmentId: EnvironmentId.make("env"), threadId: ThreadId.make("thread") };
    const timeline: InlineOptionsTimelineMessage[] = [
      { role: "assistant", messageId: "a1", streaming: false },
    ];
    const sent: string[] = [];
    let fail = true;
    store.registerSender(ref, async () => {
      sent.push(store.composeForSend(ref, timeline, ""));
      if (fail) throw new Error("offline");
    });
    store.toggleOther(ref, "a1", [storage], storage);
    store.setOtherText(ref, "a1", [storage], storage, "先问问团队");
    await Promise.resolve();
    expect(sent).toEqual([]);
    expect(store.hasPicks(ref, timeline)).toBe(true);
    expect(await store.send(ref, "a1")).toBe(false);
    expect(registry.get(store.draftAtom(ref))).toMatchObject({
      answers: { selections: {}, custom: { "1": "先问问团队" } },
      sending: false,
    });
    fail = false;
    expect(await store.send(ref, "a1")).toBe(true);
    expect(sent).toEqual(["数据存哪：先问问团队", "数据存哪：先问问团队"]);
  });
});

describe("reading answers back", () => {
  const [storage, platforms] = parseInlineOptionsMessage(REPLY)!.questions as [
    NonNullable<ReturnType<typeof parseInlineOptionsBlock>>,
    NonNullable<ReturnType<typeof parseInlineOptionsBlock>>,
  ];

  it("still reads messages sent with the question's id in front", () => {
    expect(
      inlineAnswersFromMessage(
        [storage, platforms],
        "1. 数据存哪：存本地\n2. Platforms: Web, Android\n\nAlso add a README.",
      ),
    ).toEqual({ selections: { "1": ["存本地"], "2": ["Web", "Android"] }, custom: {} });
    expect(inlineAnswersFromMessage([storage, platforms], "2. Platforms：Only the CLI")).toEqual({
      selections: {},
      custom: { "2": "Only the CLI" },
    });
  });

  it("reads only the answer lines, not a matching line in the text typed after them", () => {
    expect(
      inlineAnswersFromMessage([platforms], "Platforms: Web\n\nPlatforms: Android can wait."),
    ).toEqual({ selections: { "2": ["Web"] }, custom: {} });
  });

  it("gives questions that share a label their lines in order, and none when it cannot tell", () => {
    const first = parseInlineOptionsBlock("id: 1\nlabel: 范围\n- 只改 web\n- 全部客户端")!;
    const second = parseInlineOptionsBlock("id: 2\nlabel: 范围\n- 只改 web\n- 只改手机")!;
    const both: InlineOptionsAnswers = {
      selections: { "1": ["全部客户端"], "2": ["只改 web"] },
      custom: {},
    };
    const answer = formatInlineOptionsAnswer([first, second], both);
    expect(answer).toBe("范围：全部客户端\n范围：只改 web");
    expect(inlineAnswersFromMessage([first, second], answer)).toEqual(both);
    // One line for two questions with the same label: either could be the one answered.
    const one = formatInlineOptionsAnswer([first, second], {
      selections: { "2": ["只改 web"] },
      custom: {},
    });
    expect(inlineAnswersFromMessage([first, second], one)).toEqual(NO_INLINE_OPTIONS_ANSWERS);
  });

  it("reads a line under the longest label it starts with", () => {
    const region = parseInlineOptionsBlock("id: 1\nlabel: Storage: region\n- EU\n- US")!;
    const answers: InlineOptionsAnswers = {
      selections: { "1": ["US"], "2": ["存云端"] },
      custom: {},
    };
    const storageEn = parseInlineOptionsBlock("id: 2\nlabel: Storage\n- 存本地\n- 存云端")!;
    const answer = formatInlineOptionsAnswer([region, storageEn], answers);
    expect(answer).toBe("Storage: region: US\nStorage：存云端");
    expect(inlineAnswersFromMessage([region, storageEn], answer)).toEqual(answers);
  });
});

describe("inline options sender", () => {
  // A collaborator without send permission registers no sender, so a pick never sends.
  it("sends only through a registered composer, and keeps the picks if that send fails", async () => {
    const registry = AtomRegistry.make();
    const store = makeInlineOptionsStore(registry);
    const ref = { environmentId: EnvironmentId.make("env"), threadId: ThreadId.make("thread") };
    const [question] = parseInlineOptionsMessage(REPLY)!.questions;
    store.toggle(ref, "a1", [question!], question!, "存本地");
    let sends = 0;
    expect(await store.send(ref, "a1")).toBe(false);
    expect(sends).toBe(0);
    const unregister = store.registerSender(ref, async () => {
      sends += 1;
      throw new Error("offline");
    });
    expect(await store.send(ref, "a1")).toBe(false);
    expect(sends).toBe(1);
    expect(registry.get(store.draftAtom(ref))).toMatchObject({
      answers: { selections: { "1": ["存本地"] } },
      sending: false,
    });
    // A lone single choice sends on every click: clicking the kept pick tries again.
    store.pick(ref, "a1", [question!], question!, "存本地");
    await Promise.resolve();
    expect(sends).toBe(2);
    expect(registry.get(store.draftAtom(ref))?.answers.selections).toEqual({ "1": ["存本地"] });
    unregister();
    expect(registry.get(store.senderAtom(ref))).toBeNull();
  });
});

describe("inlineOptionsStatus", () => {
  const user = (messageId: string, text: string): InlineOptionsTimelineMessage => ({
    role: "user",
    messageId,
    streaming: false,
    text,
    own: true,
  });
  const assistant = (messageId: string, streaming = false): InlineOptionsTimelineMessage => ({
    role: "assistant",
    messageId,
    streaming,
    asks: !streaming,
  });

  it("answers a finished reply until a later one asks, and reads back the reply that follows it", () => {
    expect(inlineOptionsStatus([user("u1", "go"), assistant("a1")], "a1")).toEqual({
      kind: "answerable",
    });
    expect(inlineOptionsStatus([assistant("a1", true)], "a1")).toEqual({
      kind: "readonly",
      answer: null,
    });
    expect(inlineOptionsStatus([assistant("a1"), assistant("a2")], "a1")).toEqual({
      kind: "readonly",
      answer: null,
    });
    expect(
      inlineOptionsStatus([assistant("a1"), user("u2", "1. A: b"), assistant("a2")], "a1"),
    ).toEqual({ kind: "readonly", answer: "1. A: b" });
  });
});

describe("what closes a reply's options", () => {
  const questions = parseInlineOptionsMessage(REPLY)!.questions;
  const LATER = "Next:\n\n```options\nid: 1\nlabel: Ship it\n- Now (recommended)\n- Later\n```\n";
  const reply = (messageId: string, text: string, streaming = false) => ({
    item: { type: "assistant_message", messageId, text, streaming },
  });
  const user = (
    messageId: string,
    text: string,
    source: {
      readonly createdBy?: string;
      readonly scheduledTaskId?: string;
      readonly senderThreadId?: string;
      readonly linkedSender?: unknown;
      readonly authorAccountId?: string;
      readonly idleCompaction?: string;
    } = {},
  ) => ({ item: { type: "user_message", messageId, text, createdBy: "user", ...source } });
  const notice = (id: string) => ({ item: { type: "notification", id, summary: "Task finished" } });
  const status = (rows: Parameters<typeof inlineOptionsTimelineMessages>[0], messageId: string) =>
    inlineOptionsStatus(inlineOptionsTimelineMessages(rows), messageId);
  const ANSWERABLE = { kind: "answerable" };

  it("stays answerable after a notification and a reply that asks nothing", () => {
    expect(
      status(
        [user("u1", "plan it"), reply("a1", REPLY), notice("n1"), reply("a2", "Still checking.")],
        "a1",
      ),
    ).toEqual(ANSWERABLE);
  });

  it("stays answerable after a scheduled task's, another thread's, a link's or an idle /compact", () => {
    const answerLike = "数据存哪：存云端";
    expect(
      status(
        [
          reply("a1", REPLY),
          user("s1", answerLike, { scheduledTaskId: "task-1" }),
          user("t1", answerLike, { senderThreadId: "thread-2" }),
          user("l1", answerLike, { linkedSender: { environmentId: "env-2" } }),
          user("x1", answerLike, { createdBy: "system" }),
          user("c1", "/compact", { idleCompaction: "onReturn" }),
        ],
        "a1",
      ),
    ).toEqual(ANSWERABLE);
  });

  it("takes the user's answer after a reply that asks nothing, on the questions it answers", () => {
    const rows = [user("u1", "plan it"), reply("a1", REPLY), reply("a2", "Running the tests now.")];
    expect(status(rows, "a1")).toEqual(ANSWERABLE);
    const answered = status([...rows, user("u2", "数据存哪：存云端\nPlatforms: iOS")], "a1");
    expect(answered).toEqual({ kind: "readonly", answer: "数据存哪：存云端\nPlatforms: iOS" });
    expect(
      inlineAnswersFromMessage(questions, answered.kind === "readonly" ? answered.answer! : ""),
    ).toEqual({ selections: { "1": ["存云端"], "2": ["iOS"] }, custom: {} });
  });

  it("closes a reply unanswered once a later one asks, even the very same questions", () => {
    for (const later of [LATER, REPLY]) {
      const rows = [reply("a1", REPLY), reply("a2", later, true)];
      // A later reply still streaming asks nothing yet.
      expect(status(rows, "a1")).toEqual(ANSWERABLE);
      const finished = [reply("a1", REPLY), reply("a2", later)];
      expect(status(finished, "a1")).toEqual({ kind: "readonly", answer: null });
      expect(status(finished, "a2")).toEqual(ANSWERABLE);
      const answered = [...finished, user("u2", "Ship it: Now")];
      expect(status(answered, "a1")).toEqual({ kind: "readonly", answer: null });
      expect(status(answered, "a2")).toEqual({ kind: "readonly", answer: "Ship it: Now" });
    }
  });

  it("closes on whatever the user types, a collaborator who can send included", () => {
    expect(status([reply("a1", REPLY), user("u2", "Let's talk first")], "a1")).toEqual({
      kind: "readonly",
      answer: "Let's talk first",
    });
    expect(
      status([reply("a1", REPLY), user("u2", "Ok", { authorAccountId: "account-2" })], "a1"),
    ).toEqual({ kind: "readonly", answer: "Ok" });
  });

  it("is not closed by a later reply whose options are invalid or unfinished", () => {
    const oneChoice = "```options\nid: 1\nlabel: Ship it\n- Now\n```\n";
    const unclosed = "```options\nid: 1\nlabel: Ship it\n- Now\n- Later\n";
    expect(
      status([reply("a1", REPLY), reply("a2", oneChoice), reply("a3", unclosed)], "a1"),
    ).toEqual(ANSWERABLE);
  });

  it("keeps unsent picks through a notification and a reply that asks nothing, and sends them", () => {
    const registry = AtomRegistry.make();
    const store = makeInlineOptionsStore(registry);
    const ref = { environmentId: EnvironmentId.make("env"), threadId: ThreadId.make("thread") };
    store.setAnswers(ref, "a1", questions, {
      selections: { "1": ["存云端"] },
      custom: {},
    });
    const timeline = inlineOptionsTimelineMessages([
      reply("a1", REPLY),
      notice("n1"),
      reply("a2", "Still checking."),
    ]);
    store.releaseClosed(ref, timeline);
    expect(store.hasPicks(ref, timeline)).toBe(true);
    expect(store.composeForSend(ref, timeline, "go")).toBe("数据存哪：存云端\n\ngo");
  });
});

describe("questions with their own text", () => {
  const ASKING = `Three things.

\`\`\`options
id: 1
label: 数据存哪
question: 笔记数据存在哪里？
  以后还能改吗？
detail: 断网就会丢。
- 存本地 (recommended)
  不需要账号。
- 存云端
\`\`\`

\`\`\`options
id: 2
label: Platforms
question: Which platforms first?
multiple: true
- Web
- iOS
- Android
\`\`\`

\`\`\`options
id: 3
label: 范围
- 只改 web
- 全部客户端
\`\`\`
`;
  const [storage, platforms, scope] = parseInlineOptionsMessage(ASKING)!.questions as [
    NonNullable<ReturnType<typeof parseInlineOptionsBlock>>,
    NonNullable<ReturnType<typeof parseInlineOptionsBlock>>,
    NonNullable<ReturnType<typeof parseInlineOptionsBlock>>,
  ];

  it("renders a fence only when its question, detail and descriptions match the reply's", () => {
    const questions = [storage, platforms, scope];
    const fence = (body: string) => inlineOptionsQuestionForFence(questions, body)?.id ?? null;
    const body =
      "id: 1\nlabel: 数据存哪\nquestion: 笔记数据存在哪里？\n  以后还能改吗？\ndetail: 断网就会丢。\n- 存本地 (recommended)\n  不需要账号。\n- 存云端";
    expect(fence(body)).toBe("1");
    expect(fence(body.replace("断网就会丢。", "别的说明"))).toBeNull();
    expect(fence(body.replace("不需要账号。", "别的结果"))).toBeNull();
  });

  it("writes each question on its line with the answer under it, and reads every kind back", () => {
    const cases: InlineOptionsAnswers[] = [
      { selections: { "1": ["存本地"], "2": ["Web", "iOS"], "3": ["全部客户端"] }, custom: {} },
      { selections: { "2": ["Android"] }, custom: { "1": "先存本地，以后再说" } },
      { selections: { "3": ["只改 web"] }, custom: { "2": "Only the CLI, for now" } },
    ];
    for (const answers of cases) {
      const answer = formatInlineOptionsAnswer([storage, platforms, scope], answers);
      const message = composeInlineOptionsMessage(answer, "Also add a README.");
      expect(inlineAnswersFromMessage([storage, platforms, scope], message)).toEqual(answers);
    }
    expect(formatInlineOptionsAnswer([storage, platforms, scope], cases[0]!)).toBe(
      "笔记数据存在哪里？ 以后还能改吗？\n→ 存本地\nWhich platforms first?\n→ Web, iOS\n范围：全部客户端",
    );
  });

  it("gives questions that share their text their answers in order, and none when it cannot tell", () => {
    const first = parseInlineOptionsBlock("id: a\nquestion: 改哪里？\n- web\n- 手机")!;
    const second = parseInlineOptionsBlock("id: b\nquestion: 改哪里？\n- web\n- 桌面")!;
    const both: InlineOptionsAnswers = { selections: { a: ["手机"], b: ["web"] }, custom: {} };
    const answer = formatInlineOptionsAnswer([first, second], both);
    expect(answer).toBe("改哪里？\n→ 手机\n改哪里？\n→ web");
    expect(inlineAnswersFromMessage([first, second], answer)).toEqual(both);
    const one = formatInlineOptionsAnswer([first, second], {
      selections: { b: ["web"] },
      custom: {},
    });
    expect(inlineAnswersFromMessage([first, second], one)).toEqual(NO_INLINE_OPTIONS_ANSWERS);
  });

  it("reads only answers before the typed text, and a question line taken as no label's answer", () => {
    const labelled = parseInlineOptionsBlock("id: 2\nlabel: Storage\n- EU\n- US")!;
    const asked = parseInlineOptionsBlock("id: 1\nquestion: Storage: EU or US?\n- EU\n- US")!;
    expect(
      inlineAnswersFromMessage([asked, labelled], "Storage: EU or US?\n→ US\nStorage: EU"),
    ).toEqual({ selections: { "1": ["US"], "2": ["EU"] }, custom: {} });
    expect(inlineAnswersFromMessage([asked], "Hi\n\nStorage: EU or US?\n→ US")).toEqual(
      NO_INLINE_OPTIONS_ANSWERS,
    );
  });
});

describe("read aloud beside a card", () => {
  const CARD = `\`\`\`options
id: 1
question: Where should notes live? 📦
detail: Now every edit goes to the server.
- Store locally (recommended)
  No account needed.
- Store in the cloud
\`\`\``;
  const LEAD = "下面几件事需要你来定 👇";

  it("keeps every offset and line, and leaves fences shown as code", () => {
    // Shown as code: an invalid block, one in a list item that is not valid, and one whose
    // language is not "options". A valid block in a list item is moved out and shown as a card.
    const code = "```options\nid: 2\n- Only one\n```";
    const listed = "1. Which?\n\n   ```options\n   id: 3\n   - Red\n   ```";
    const capital = "```Options\nid: 4\n- Left\n- Right\n```";
    const card =
      "2. Which size?\n\n   ```options\n   id: 5\n   label: Size\n   - S\n   - M\n   ```";
    const reply = `${LEAD}\n\n${CARD}\n\n${code}\n\n${listed}\n\n${capital}\n\n${card}\n`;
    const blanked = blankInlineOptionsCards(reply);
    expect(blanked).toHaveLength(reply.length);
    expect(blanked.split("\n").map((line) => line.length)).toEqual(
      reply.split("\n").map((line) => line.length),
    );
    expect(blanked.trim().startsWith(LEAD)).toBe(true);
    expect(blanked).not.toContain("Store");
    expect(blanked).toContain(`${code}\n\n${listed}\n\n${capital}\n\n2. Which size?\n\n `);
    expect(blanked).not.toContain("Size");
    expect(blankInlineOptionsCards(code)).toBe(code);
  });

  // A native view reports no text for a card, so a card word read aloud must place nothing.
  it.each([
    ["at the end of the reply", `${LEAD}\n\n${CARD}\n`, LEAD],
    [
      "with text and a list after it",
      `${LEAD}\n\n${CARD}\n\nIf you store locally first, you can move later.\n\n- 选好后点发送。\n`,
      `${LEAD}\nIf you store locally first, you can move later.\n• 选好后点发送。`,
    ],
  ])("highlights nothing for a card %s, and the text around it where it is", (_, reply, shown) => {
    const speech = readAloudSpeech(reply, true);
    const locate = readAloudShownText(blankInlineOptionsCards(reply), shown);
    const at = (spoken: string, from = 0) => {
      const start = speech.text.indexOf(spoken, from);
      return locate(readAloudPosition(speech, start, start + spoken.length)!);
    };
    for (const word of ["Where", "edit", "Store", "account", "cloud"])
      expect(at(word)).toEqual({ block: null, word: null });
    if (!shown.includes("If you")) return;
    const prose = speech.text.indexOf("If you");
    const store = shown.indexOf("store");
    expect(at("store", prose).word).toEqual({ start: store, end: store + "store".length });
    expect(at("选好后点发送").block).toEqual({
      start: shown.indexOf("•"),
      end: shown.length,
    });
    expect(readAloudTapAtShown(blankInlineOptionsCards(reply), shown, store)).toEqual({
      from: reply.indexOf("store locally first"),
      word: true,
    });
  });
});

describe("options blocks in list items on a native view", () => {
  const block = (id: string, label: string, indent = "") =>
    [`\`\`\`options`, `id: ${id}`, `label: ${label}`, "- 本地 (recommended)", "- 云端", "```"]
      .map((line) => indent + line)
      .join("\n");

  // What a native view replaces with a card: a code block in the document or a quote, none in a
  // list item. Also every paragraph's text and each list's first number, which must survive.
  const shownAs = (markdown: string) => {
    const cards: string[] = [];
    const text: string[] = [];
    const starts: Array<number | null> = [];
    const visit = (node: Nodes, inList: boolean) => {
      if (node.type === "code" && node.lang === "options" && !inList) cards.push(node.value);
      if (node.type === "code" && !node.lang) text.push(`indented code: ${node.value}`);
      if (node.type === "text") text.push(node.value);
      if (node.type === "list" && node.ordered) starts.push(node.start ?? null);
      if ("children" in node)
        for (const child of node.children) visit(child, inList || node.type === "listItem");
    };
    visit(parseMarkdownWithMath(markdown), false);
    return { cards, text, starts };
  };
  const nativeView = (markdown: string) => {
    const questions = parseInlineOptionsMessage(markdown)!.questions;
    const drawn = inlineOptionsNativeMarkdown(markdown, questions);
    const shown = inlineOptionsNativeQuestions(markdown, questions);
    return { questions, drawn, shown, cards: shownAs(drawn).cards };
  };
  const cardIds = (cards: ReadonlyArray<string>) =>
    cards.map((code) => parseInlineOptionsBlock(code)!.id);

  it.each([
    ["the only question", `1. 存哪？\n\n${block("1", "存储", "   ")}\n`],
    [
      "the last question, after a card",
      `1. 第一个问题\n\n${block("1", "存储")}\n\n2. 第二个问题\n\n${block("2", "平台", "   ")}\n`,
    ],
    [
      "not the last question",
      `- 先定存储\n\n${block("1", "存储", "  ")}\n\n- 再定平台\n\n${block("2", "平台")}\n`,
    ],
    [
      "in a nested list",
      `1. 外层\n   - 内层\n\n${block("1", "存储", "     ")}\n\n   - 下一项\n2. 外层二\n`,
    ],
    [
      "one of two in the same item",
      `- 两件事\n\n${block("1", "存储", "  ")}\n\n${block("2", "平台", "  ")}\n\n  选好后发送。\n- 完\n`,
    ],
  ])("shows a block in a list item as %s as a card, counted once", (_, reply) => {
    const { questions, drawn, shown, cards } = nativeView(reply);
    expect(shownAs(reply).cards.length).toBeLessThan(questions.length);
    expect(shown).toBe(questions);
    expect(cardIds(cards)).toEqual(questions.map((question) => question.id));
    expect(shownAs(drawn).text).toEqual(shownAs(reply).text);
  });

  it("keeps what follows the block, unindented, and later items' numbers", () => {
    const reply = [
      "1. 第一个问题",
      "2. 第二个问题",
      "",
      block("2", "平台", "   "),
      "",
      "   这一项里块后面的话",
      "",
      "     缩进多的一段",
      "3. 第三项",
      "   - 子项",
      "",
      "结尾",
    ].join("\n");
    expect(nativeView(reply).drawn).toBe(
      [
        "1. 第一个问题",
        "2. 第二个问题",
        "",
        block("2", "平台"),
        "",
        "这一项里块后面的话",
        "",
        "  缩进多的一段",
        "",
        "3. 第三项",
        "   - 子项",
        "",
        "结尾",
      ].join("\n"),
    );
    const before = shownAs(reply);
    const after = shownAs(nativeView(reply).drawn);
    expect(after.text).toEqual(before.text);
    expect(after.starts).toEqual([1, 3]);
  });

  it("keeps lists apart that would join once out of their nesting", () => {
    const bullets = `- a\n  - b\n\n${block("1", "存储", "    ")}\n  - c\n- d\n`;
    expect(nativeView(bullets).drawn).toBe(`- a\n  - b\n\n${block("1", "存储")}\n\n- c\n\n* d\n`);
    const ordered = `1. a\n   1. b\n\n${block("1", "存储", "      ")}\n   2. c\n2. d\n`;
    const drawn = nativeView(ordered).drawn;
    expect(drawn).toBe(`1. a\n   1. b\n\n${block("1", "存储")}\n\n2. c\n\n2) d\n`);
    expect(shownAs(drawn).starts).toEqual([1, 1, 2, 2]);
    expect(shownAs(drawn).text).toEqual(shownAs(ordered).text);
  });

  it("keeps numbers written as all 1s, a rule after the list, and text after an indented list", () => {
    const ones = `1. a\n\n${block("1", "存储", "   ")}\n1. b\n1. c\n`;
    expect(nativeView(ones).drawn).toBe(`1. a\n\n${block("1", "存储")}\n\n2. b\n1. c\n`);
    expect(shownAs(nativeView(ones).drawn).starts).toEqual([1, 2]);
    const rule = `- a\n\n${block("1", "存储", "  ")}\n\n  tail\n---\nafter\n`;
    const ruled = parseMarkdownWithMath(nativeView(rule).drawn).children.map((node) => node.type);
    expect(ruled).toEqual(["list", "code", "paragraph", "thematicBreak", "paragraph"]);
    const indented = `   - x\n\n${block("1", "存储", "     ")}\n   - y\n\n  para\n`;
    const drawn = parseMarkdownWithMath(nativeView(indented).drawn).children.map((n) => n.type);
    expect(drawn).toEqual(["list", "code", "list", "paragraph"]);
  });

  it("moves a block out of a list inside a quote to the quote", () => {
    const quoted = `> 1. q\n>\n${block("1", "存储", ">    ")}\n> 2. r\n`;
    const questions = parseInlineOptionsMessage(block("1", "存储"))!.questions;
    const drawn = inlineOptionsNativeMarkdown(quoted, questions);
    expect(drawn).toBe(`> 1. q\n>\n${block("1", "存储", "> ")}\n>\n> 2. r\n`);
    expect(cardIds(shownAs(drawn).cards)).toEqual(["1"]);
  });

  it.each([
    ["an ordinary code block", "- 看这段\n\n  ```ts\n  const a = 1;\n  ```\n"],
    [
      "an invalid block",
      `- 选\n\n  \`\`\`options\n  id: 9\n  - 只有一项\n  \`\`\`\n\n${block("1", "存储")}\n`,
    ],
    [
      "a block whose id another uses",
      `- 一\n\n${block("1", "存储", "  ")}\n- 二\n\n${block("1", "平台", "  ")}\n\n${block("2", "平台")}\n`,
    ],
    [
      "a block still streaming",
      `${block("2", "平台")}\n\n- 一\n\n  \`\`\`options\n  id: 1\n  label: 存储\n  - 本地`,
    ],
  ])("leaves %s where it is", (_, reply) => {
    const questions = parseInlineOptionsMessage(reply)?.questions ?? [];
    expect(inlineOptionsNativeMarkdown(reply, questions)).toBe(reply);
  });

  it("does not count a block the view leaves as code, and the rest still send", () => {
    const capital = "```Options\nid: 1\nlabel: 存储\n- 本地\n- 云端\n```";
    const reply = `${capital}\n\n- 再定平台\n\n${block("2", "平台", "  ")}\n`;
    const { questions, shown, cards } = nativeView(reply);
    expect(questions.map((question) => question.id)).toEqual(["1", "2"]);
    expect(shown.map((question) => question.id)).toEqual(["2"]);
    expect(cardIds(cards)).toEqual(["2"]);
    const answers = recommendedInlineAnswers(shown);
    expect(answeredInlineQuestionCount(shown, answers)).toBe(shown.length);
    expect(formatInlineOptionsAnswer(shown, answers)).toBe("平台：本地");
  });

  it("reads aloud around a card moved out of a list, highlighting none of its words", () => {
    const reply = [
      "- 先说存储",
      "",
      "  ```options",
      "  id: 1",
      "  question: Where should notes live?",
      "  - Store locally (recommended)",
      "  - Store in the cloud",
      "  ```",
      "",
      "  If you store locally first, you can move later.",
      "- 选好后点发送。",
      "",
    ].join("\n");
    const shown = "• 先说存储\nIf you store locally first, you can move later.\n• 选好后点发送。";
    const speech = readAloudSpeech(reply, true);
    const locate = readAloudShownText(blankInlineOptionsCards(reply), shown);
    const at = (spoken: string, from = 0) => {
      const start = speech.text.indexOf(spoken, from);
      return locate(readAloudPosition(speech, start, start + spoken.length)!);
    };
    for (const word of ["Where", "Store", "cloud"])
      expect(at(word)).toEqual({ block: null, word: null });
    const store = shown.indexOf("store");
    expect(at("store", speech.text.indexOf("If you")).word).toEqual({
      start: store,
      end: store + "store".length,
    });
    expect(at("选好后点发送").block).toEqual({
      start: shown.lastIndexOf("•"),
      end: shown.length,
    });
  });
});
