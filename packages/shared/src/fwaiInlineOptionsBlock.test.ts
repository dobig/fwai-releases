import { describe, expect, it } from "vite-plus/test";

import {
  inlineOptionsBlockSpeech,
  inlineOptionsHasQuestion,
  inlineOptionsHeading,
  parseInlineOptionsBlock,
} from "./fwaiInlineOptionsBlock.ts";

describe("parseInlineOptionsBlock with questions", () => {
  it("reads the question, detail and option descriptions over several lines", () => {
    const block = parseInlineOptionsBlock(`id: 1
label: 数据存哪
question: 笔记数据存在哪里？
detail: 现在每次编辑都直接发到服务器，断网就会丢。
  以后可以再改，但要做一次迁移。
- 存本地 (recommended)
  不需要账号，换设备看不到。
- 存云端
  多设备同步，要先登录。
  登录用现有账号。`);
    expect(block).toStrictEqual({
      id: "1",
      label: "数据存哪",
      question: "笔记数据存在哪里？",
      detail: "现在每次编辑都直接发到服务器，断网就会丢。\n以后可以再改，但要做一次迁移。",
      multiple: false,
      options: [
        { label: "存本地", recommended: true, description: "不需要账号，换设备看不到。" },
        {
          label: "存云端",
          recommended: false,
          description: "多设备同步，要先登录。\n登录用现有账号。",
        },
      ],
    });
    expect(inlineOptionsHasQuestion(block!)).toBe(true);
    expect(inlineOptionsHeading(block!)).toBe("笔记数据存在哪里？");
  });

  it("splits a field at its first colon, half or full width, in any case", () => {
    const block = parseInlineOptionsBlock(`ID: a
Label：Mode
QUESTION: Which mode: fast or safe？ Note：both work
- Fast
- Safe`);
    expect(block?.id).toBe("a");
    expect(block?.label).toBe("Mode");
    expect(block?.question).toBe("Which mode: fast or safe？ Note：both work");
  });

  it("continues a question with unknown lines, and with indented ones that look like fields or options", () => {
    const block = parseInlineOptionsBlock(`id: 1
question: |
  First line
  label: not a field
  - not an option
Note: still the question

multiple: true
detail: >-
  Why it matters
- A
- B`);
    expect(block).toMatchObject({
      label: "First line label: not a field - not an option Note: still the question",
      question: "First line\nlabel: not a field\n- not an option\nNote: still the question",
      detail: "Why it matters",
      multiple: true,
    });
  });

  it("describes an option with lines indented two past the first option, whatever they start with", () => {
    const block = parseInlineOptionsBlock(`id: 1
label: L
  - A
      - not an option
      label: not a field
  - B`);
    expect(block?.options).toStrictEqual([
      {
        label: "A",
        recommended: false,
        description: "- not an option\nlabel: not a field",
      },
      { label: "B", recommended: false },
    ]);
  });

  it("uses the label for a block without a question, and the question for one without a label", () => {
    const noQuestion = parseInlineOptionsBlock(`id: 1
label: Storage
detail: It can change later.
- Local
- Cloud`);
    expect(noQuestion?.question).toBeUndefined();
    expect(inlineOptionsHeading(noQuestion!)).toBe("Storage");
    expect(inlineOptionsHasQuestion(noQuestion!)).toBe(true);

    const noLabel = parseInlineOptionsBlock(`id: 1
question: Where should
  notes   live?
- Local
- Cloud`);
    expect(noLabel?.label).toBe("Where should notes live?");
    expect(noLabel?.question).toBe("Where should\nnotes   live?");
  });

  it("stays code when invalid", () => {
    const invalid = [
      // An unindented line that is no option after the options.
      "id: 1\nquestion: Q?\n- A\nnot an option\n- B",
      // No id, no label or question, fewer than two options, a repeated option.
      "question: Q?\n- A\n- B",
      "id: 1\ndetail: D\n- A\n- B",
      "id: 1\nquestion: Q?\n- A",
      "id: 1\nquestion: Q?\n- A\n  a\n- A",
      // A line no field continues, an unknown field, a repeated field, a bad multiple.
      "id: 1\nlabel: L\nstray\nquestion: Q?\n- A\n- B",
      "id: 1\nquestion: Q?\nid: 2\n- A\n- B",
      "id: 1\nquestion: Q?\nmultiple: maybe\n- A\n- B",
      // A field after the options.
      "id: 1\nquestion: Q?\n- A\n- B\nlabel: late",
    ];
    for (const code of invalid) expect(parseInlineOptionsBlock(code), code).toBeNull();
  });

  it("keeps a block the format before questions reads exactly as it read", () => {
    const code = "id: 1\nlabel: Platforms\nmultiple: true\n  - Web (recommended)\n  - iOS";
    expect(parseInlineOptionsBlock(code)).toStrictEqual({
      id: "1",
      label: "Platforms",
      multiple: true,
      options: [
        { label: "Web", recommended: true },
        { label: "iOS", recommended: false },
      ],
    });
    expect(inlineOptionsHasQuestion(parseInlineOptionsBlock(code)!)).toBe(false);
    expect(inlineOptionsBlockSpeech(code)).toBeNull();
    // Indented `- ` lines are options to the older format, which reads first.
    expect(
      parseInlineOptionsBlock("id: 1\nlabel: L\n- A\n  - B\n- C")?.options.map((o) => o.label),
    ).toEqual(["A", "B", "C"]);
  });
});

describe("inlineOptionsBlockSpeech", () => {
  it("reads the question, detail, options and descriptions with no field names", () => {
    const code = `id: 1
label: Storage
question: Where?
detail: It matters.
multiple: true
- Local (recommended)
  No account.
- Cloud`;
    const speech = inlineOptionsBlockSpeech(code)!;
    expect(speech.text).toBe("Where?\nIt matters.\nLocal\nNo account.\nCloud");
    const at = (text: string) => speech.sources[speech.text.indexOf(text)];
    expect(at("Where?")).toBe(code.indexOf("Where?"));
    expect(at("Local")).toBe(code.indexOf("Local"));
    expect(at("No account.")).toBe(code.indexOf("No account."));
    expect(speech.sources[speech.text.indexOf("\n")]).toBe(-1);
  });
});
