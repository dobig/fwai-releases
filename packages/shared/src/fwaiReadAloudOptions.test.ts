import { DEFAULT_READ_ALOUD_SETTINGS } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { readAloudPosition, readAloudSpeech } from "./readAloud.ts";

const REPLY = `Two things.

\`\`\`options
id: 1
label: Storage
question: Where should notes
  live?
detail: It can change later.
- Local (recommended)
  No account needed.
- Cloud
\`\`\`

- In a list:

  \`\`\`options
  id: 2
  label: Platforms
  multiple: true
  - Web
  - iOS
  \`\`\`
`;

describe("read aloud of a reply's options", () => {
  it("reads a block with a question by default, without its field names", () => {
    expect(DEFAULT_READ_ALOUD_SETTINGS.skipCodeBlocks).toBe(true);
    const { text } = readAloudSpeech(REPLY, DEFAULT_READ_ALOUD_SETTINGS.skipCodeBlocks);
    expect(text).toBe(
      [
        "Two things.",
        "Where should notes live?",
        "It can change later.",
        "Local.",
        "No account needed.",
        "Cloud.",
        "In a list:",
      ].join("\n"),
    );
  });

  it("reads a block without a question as code: skipped, or as written", () => {
    const { text } = readAloudSpeech(REPLY, false);
    expect(text).toContain("Cloud.\nIn a list:\nid: 2.\nlabel: Platforms.");
    expect(text).not.toContain("id: 1");
    expect(text).not.toContain("question:");
  });

  it("places each word read where the reply has it, and nowhere for an added mark", () => {
    const speech = readAloudSpeech(REPLY, true);
    const word = (find: string) => {
      const at = speech.text.indexOf(find);
      return readAloudPosition(speech, at, at + find.length)?.word;
    };
    expect(word("live?")).toMatchObject({ start: REPLY.indexOf("live?") });
    expect(word("Local")).toMatchObject({ start: REPLY.indexOf("Local (recommended)") });
    expect(word("No account")).toMatchObject({ start: REPLY.indexOf("No account") });
  });

  it("does not place a later line inside one it could not find", () => {
    // The tab is read as spaces, so that line is not found as written; "- A" is in it too.
    const reply =
      "Intro.\n\n  ```options\n  id: 1\n  question: Pick\n\tmore - A here\n  - A\n  - B\n  ```\n";
    const speech = readAloudSpeech(reply, true);
    expect(speech.text).toBe("Intro.\nPick more - A here.\nA.\nB.");
    const at = speech.text.indexOf("\nA.") + 1;
    expect(readAloudPosition(speech, at, at + 1)?.word.start).toBe(reply.indexOf("  - A\n") + 4);
  });

  it("places the words of a block inside a quote too", () => {
    const quoted = "> ```options\n> id: 1\n> question: Why?\n> - A\n> - B\n> ```\n";
    const speech = readAloudSpeech(quoted, true);
    expect(speech.text).toBe("Why?\nA.\nB.");
    expect(readAloudPosition(speech, 0, 4)?.word.start).toBe(quoted.indexOf("Why?"));
  });
});
