import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { AtomRegistry } from "effect/reactivity";
import { describe, expect, it } from "vite-plus/test";

import {
  formatInlineOptionsAnswer,
  inlineOptionsQuestionForFence,
  inlineOptionsStatus,
  inlineSelectionsFromMessage,
  parseInlineOptionsBlock,
  parseInlineOptionsMessage,
  recommendedInlineSelections,
  toggleInlineOption,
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

  it("writes one line per answered question that reads back to the same picks", () => {
    const selections = { "1": ["存本地"], "2": ["Web", "Android"] };
    const answer = formatInlineOptionsAnswer([storage, platforms], selections);
    expect(answer).toBe("1. 数据存哪：存本地\n2. Platforms: Web, Android");
    expect(
      inlineSelectionsFromMessage([storage, platforms], `${answer}\n\nAlso add a README.`),
    ).toEqual(selections);
    expect(inlineSelectionsFromMessage([storage, platforms], "sounds good, go local")).toEqual({});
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
      const selections = { "3": picked };
      const answer = formatInlineOptionsAnswer([conflicts], selections);
      expect(inlineSelectionsFromMessage([conflicts], answer)).toEqual(selections);
    }
    // An unknown part is skipped, not glued onto the next option.
    expect(inlineSelectionsFromMessage([conflicts], "3. 冲突怎么办：别的、记录冲突日志")).toEqual({
      "3": ["记录冲突日志"],
    });
  });

  it("puts a partial answer before the composer text, separated by a blank line", () => {
    const registry = AtomRegistry.make();
    const store = makeInlineOptionsStore(registry);
    const ref = { environmentId: EnvironmentId.make("env"), threadId: ThreadId.make("thread") };
    const timeline: InlineOptionsTimelineMessage[] = [
      { role: "user", messageId: "u1", streaming: false, text: "plan it" },
      { role: "assistant", messageId: "a1", streaming: false },
    ];
    store.setSelections(ref, "a1", [storage, platforms], { "2": ["iOS"] });
    expect(store.composeForSend(ref, timeline, "  Keep it small.  ")).toBe(
      "2. Platforms: iOS\n\nKeep it small.",
    );
    // Once the user has replied, the reply is closed and its picks no longer ride along.
    const replied = [
      ...timeline,
      { role: "user" as const, messageId: "u2", streaming: false, text: "x" },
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
    store.setSelections(ref, "a1", [storage, platforms], { "1": ["存云端"] });
    expect(store.hasPicks(ref, timeline)).toBe(true);
    // Queued in the outbox or optimistic on screen: the reply is closed, so a second send while
    // the first is on its way carries no picks again.
    const sending = withPendingInlineOptionsMessages(timeline, [
      { messageId: "u2", text: "1. 数据存哪：存云端" },
    ]);
    expect(inlineOptionsStatus(sending, "a1")).toEqual({
      kind: "readonly",
      answer: "1. 数据存哪：存云端",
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
      selections: { "1": ["存本地"] },
      sending: false,
    });
    // A lone single choice sends on every click: clicking the kept pick tries again.
    store.pick(ref, "a1", [question!], question!, "存本地");
    await Promise.resolve();
    expect(sends).toBe(2);
    expect(registry.get(store.draftAtom(ref))?.selections).toEqual({ "1": ["存本地"] });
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
  });
  const assistant = (messageId: string, streaming = false): InlineOptionsTimelineMessage => ({
    role: "assistant",
    messageId,
    streaming,
  });

  it("answers only the newest finished reply, and reads back the reply that follows it", () => {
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
