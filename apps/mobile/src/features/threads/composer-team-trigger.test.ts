import { describe, expect, it } from "vite-plus/test";

import { detectMobileComposerTrigger, parseComposerLinkCommand } from "./composer-team-trigger";

describe("detectMobileComposerTrigger", () => {
  it("picks a colleague while the /ask name is typed, then hands the request back", () => {
    expect(detectMobileComposerTrigger("/ask al", 7)).toEqual({
      kind: "ask-target",
      query: "al",
      rangeStart: 5,
      rangeEnd: 7,
    });
    expect(detectMobileComposerTrigger("/ask ", 5)?.kind).toBe("ask-target");
    expect(detectMobileComposerTrigger("/ask alice what", 15)).toBeNull();
  });

  it("keeps the /link picker open across a title with spaces", () => {
    expect(detectMobileComposerTrigger("/link Release notes", 19)).toEqual({
      kind: "link-target",
      query: "Release notes",
      rangeStart: 6,
      rangeEnd: 19,
    });
  });

  it("only treats the commands as such at the start of the message", () => {
    expect(detectMobileComposerTrigger("please /ask alice", 17)?.kind).not.toBe("ask-target");
    expect(detectMobileComposerTrigger("see /link x", 11)?.kind).not.toBe("link-target");
  });

  it("falls back to the shared triggers", () => {
    expect(detectMobileComposerTrigger("/as", 3)?.kind).toBe("slash-command");
    expect(detectMobileComposerTrigger("fix @src", 8)?.kind).toBe("path");
  });
});

describe("parseComposerLinkCommand", () => {
  it("reads what follows /link, and nothing else", () => {
    expect(parseComposerLinkCommand("/link [Release notes] owns docs")).toBe(
      "[Release notes] owns docs",
    );
    expect(parseComposerLinkCommand("/link")).toBe("");
    expect(parseComposerLinkCommand("/linked")).toBeNull();
    expect(parseComposerLinkCommand("link this")).toBeNull();
  });
});
