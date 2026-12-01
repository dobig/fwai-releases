import { describe, expect, it } from "vite-plus/test";

import { detectComposerTrigger, parseComposerTeamCommand } from "../composer-logic";

describe("team commands", () => {
  it("suggests targets for the rest of a /share or /link line, spaces included", () => {
    expect(detectComposerTrigger("/share ", 7)).toEqual({
      kind: "share-target",
      query: "",
      rangeStart: 7,
      rangeEnd: 7,
    });
    const text = "/link Release notes";
    expect(detectComposerTrigger(text, text.length)).toEqual({
      kind: "link-target",
      query: "Release notes",
      rangeStart: "/link ".length,
      rangeEnd: text.length,
    });
  });

  it("only treats /share at the start of the message as the command", () => {
    expect(detectComposerTrigger("/share", 6)?.kind).toBe("slash-command");
    expect(detectComposerTrigger("please /share bob", 17)).toBeNull();
  });

  it("parses a whole /share or /link message", () => {
    expect(parseComposerTeamCommand("  /share  bob ")).toEqual({ command: "share", name: "bob" });
    expect(parseComposerTeamCommand("/LINK Release notes")).toEqual({
      command: "link",
      name: "Release notes",
    });
    expect(parseComposerTeamCommand("/share")).toEqual({ command: "share", name: "" });
    expect(parseComposerTeamCommand("/shared bob")).toBeNull();
    expect(parseComposerTeamCommand("please /share bob")).toBeNull();
  });
});

describe("/ask", () => {
  it("picks a colleague while the name is typed, then leaves the request to the text", () => {
    expect(detectComposerTrigger("/ask al", 7)).toEqual({
      kind: "ask-target",
      query: "al",
      rangeStart: "/ask ".length,
      rangeEnd: 7,
    });
    const text = "/ask alice what does introspection return?";
    expect(detectComposerTrigger(text, text.length)?.kind).not.toBe("ask-target");
    expect(detectComposerTrigger("please /ask alice", 17)?.kind).not.toBe("ask-target");
  });
});
