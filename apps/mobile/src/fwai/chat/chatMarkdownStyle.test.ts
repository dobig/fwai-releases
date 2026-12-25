import { describe, expect, it, vi } from "vite-plus/test";

vi.mock("react-native", () => ({ StyleSheet: { hairlineWidth: 0.5 } }));

import type { NativeMarkdownTextStyle } from "../../native/SelectableMarkdownText.types";
import { chatMarkdownStyle } from "./chatMarkdownStyle";

const style: NativeMarkdownTextStyle = {
  color: "#body",
  strongColor: "#strong",
  mutedColor: "#muted",
  linkColor: "#link",
  inlineCodeColor: "#code",
  codeColor: "#code",
  codeBackgroundColor: "#codebg",
  codeBlockBackgroundColor: "#codebg",
  fileTextColor: "#code",
  quoteMarkerColor: "#quote",
  dividerColor: "#hr",
  fontSize: 16,
  lineHeight: 24,
  fontFamily: "Regular",
  headingFontFamily: "Bold",
  boldFontFamily: "Bold",
  monoFontFamily: "Mono",
};

describe("chatMarkdownStyle", () => {
  it("V2: styles every block in the theme's colours, so none falls back to the library's", () => {
    const light = chatMarkdownStyle(style, false, 1);
    for (const key of [
      "paragraph",
      "h1",
      "h4",
      "h6",
      "list",
      "blockquote",
      "table",
      "thematicBreak",
      "taskList",
      "codeBlock",
      "strong",
      "link",
      "code",
    ] as const) {
      expect(light[key], key).toBeDefined();
    }
    expect(light.list?.color).toBe("#body");
    expect(light.table?.headerTextColor).toBe("#strong");
    expect(light.blockquote?.color).toBe("#muted");
  });

  it("V2: colours code for the theme on screen", () => {
    const light = chatMarkdownStyle(style, false, 1).codeBlock?.syntaxColors;
    const dark = chatMarkdownStyle(style, true, 1).codeBlock?.syntaxColors;
    expect(light?.keyword).toBe("#cf222e");
    expect(dark?.keyword).toBe("#ff7b72");
  });
});
