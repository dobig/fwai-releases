import { describe, expect, it, vi } from "vite-plus/test";

import type { ComposerCommandItem } from "../components/chat/ComposerCommandMenu";
import type { ComposerTrigger } from "../composer-logic";
import {
  type FwaiComposerEditor,
  fwaiAskOrigin,
  fwaiRuntimeModeOffered,
  selectFwaiComposerItem,
  submitFwaiComposerCommand,
} from "./fwaiComposer";

function harness(value: string) {
  let prompt = value;
  const editor = {
    applyPromptReplacement: vi.fn((start: number, end: number, replacement: string) => {
      prompt = prompt.slice(0, start) + replacement + prompt.slice(end);
      return true;
    }),
    setHighlightedItemId: vi.fn(),
    dismissTrigger: vi.fn(),
  } satisfies FwaiComposerEditor;
  const commands = {
    teamCommands: { rememberPick: vi.fn(), run: vi.fn((_: string) => null) },
    askCommand: { rememberPick: vi.fn(), run: vi.fn((_: string) => null) },
  };
  return {
    editor,
    commands: commands as unknown as Parameters<typeof selectFwaiComposerItem>[0],
    raw: commands,
    prompt: () => prompt,
  };
}

const trigger = (kind: ComposerTrigger["kind"], value: string, start: number): ComposerTrigger => ({
  kind,
  query: value.slice(start),
  rangeStart: start,
  rangeEnd: value.length,
});

describe("selectFwaiComposerItem", () => {
  it("puts the picked colleague after /ask", () => {
    const value = "/ask al";
    const h = harness(value);
    const item = { id: "a", type: "ask-target", accountId: "acc", label: "alice", description: "" };
    expect(
      selectFwaiComposerItem(
        h.commands,
        item as ComposerCommandItem,
        { value },
        trigger("ask-target", value, 5),
        h.editor,
      ),
    ).toBe(true);
    expect(h.prompt()).toBe("/ask alice ");
    expect(h.raw.askCommand.rememberPick).toHaveBeenCalledWith(item);
  });

  it("brackets a picked link target so its title can be told apart", () => {
    const value = "/link Fi";
    const h = harness(value);
    const item = { id: "l", type: "link-target", candidate: {}, label: "Fix bug", description: "" };
    selectFwaiComposerItem(
      h.commands,
      item as unknown as ComposerCommandItem,
      { value },
      trigger("link-target", value, 6),
      h.editor,
    );
    expect(h.prompt()).toBe("/link [Fix bug] ");
    expect(h.raw.teamCommands.rememberPick).toHaveBeenCalledWith(item);
  });

  it("dismisses the share picker after a pick so Enter sends", () => {
    const value = "/share bo";
    const h = harness(value);
    const item = { id: "s", type: "share-target", target: {}, label: "bob", description: "" };
    selectFwaiComposerItem(
      h.commands,
      item as unknown as ComposerCommandItem,
      { value },
      trigger("share-target", value, 7),
      h.editor,
    );
    expect(h.prompt()).toBe("/share bob");
    expect(h.editor.dismissTrigger).toHaveBeenCalledWith(
      expect.objectContaining({ query: "bob", rangeStart: 7, rangeEnd: 10 }),
    );
  });

  it("completes /share, /link and /ask from the slash menu", () => {
    for (const command of ["share", "link", "ask"] as const) {
      const value = `/${command.slice(0, 2)}`;
      const h = harness(value);
      const item = { id: command, type: "slash-command", command, label: "", description: "" };
      expect(
        selectFwaiComposerItem(
          h.commands,
          item as ComposerCommandItem,
          { value },
          trigger("slash-command", value, 0),
          h.editor,
        ),
      ).toBe(true);
      expect(h.prompt()).toBe(`/${command} `);
    }
  });

  it("leaves other items to upstream", () => {
    const value = "/mo";
    const h = harness(value);
    const item = { id: "m", type: "slash-command", command: "model", label: "", description: "" };
    expect(
      selectFwaiComposerItem(
        h.commands,
        item as ComposerCommandItem,
        { value },
        trigger("slash-command", value, 0),
        h.editor,
      ),
    ).toBe(false);
    expect(h.editor.applyPromptReplacement).not.toHaveBeenCalled();
  });
});

describe("submitFwaiComposerCommand", () => {
  it("sends the command and clears the prompt once it succeeds", async () => {
    const h = harness("/ask alice hi");
    let resolve!: (clear: boolean) => void;
    h.raw.askCommand.run.mockReturnValueOnce(
      new Promise<boolean>((r) => {
        resolve = r;
      }) as never,
    );
    const sent = submitFwaiComposerCommand(h.commands, {
      prompt: "/ask alice hi",
      hasContext: false,
      currentPrompt: h.prompt,
      applyPromptReplacement: h.editor.applyPromptReplacement,
    });
    expect(sent).toBe(true);
    resolve(true);
    await vi.waitFor(() => expect(h.prompt()).toBe(""));
  });

  it("falls back to the team commands and skips prompts with attachments or no command", () => {
    const h = harness("/share bob");
    h.raw.teamCommands.run.mockReturnValueOnce(Promise.resolve(false) as never);
    const input = {
      prompt: "/share bob",
      currentPrompt: h.prompt,
      applyPromptReplacement: h.editor.applyPromptReplacement,
    };
    expect(submitFwaiComposerCommand(h.commands, { ...input, hasContext: true })).toBe(false);
    expect(h.raw.teamCommands.run).not.toHaveBeenCalled();
    expect(submitFwaiComposerCommand(h.commands, { ...input, hasContext: false })).toBe(true);
    expect(submitFwaiComposerCommand(h.commands, { ...input, hasContext: false })).toBe(false);
  });
});

describe("fwaiRuntimeModeOffered", () => {
  it("lets a collaborator without approvals only tighten the mode", () => {
    const offered = fwaiRuntimeModeOffered(
      { answerQuestions: true, answerApprovals: false },
      "auto-accept-edits",
    );
    expect(offered({ mode: "approval-required" })).toBe(true);
    expect(offered({ mode: "auto-accept-edits" })).toBe(true);
    expect(offered({ mode: "full-access" })).toBe(false);
    const owner = fwaiRuntimeModeOffered(
      { answerQuestions: true, answerApprovals: true },
      "approval-required",
    );
    expect(owner({ mode: "full-access" })).toBe(true);
  });
});

describe("fwaiAskOrigin", () => {
  it("has no origin without a project", () => {
    expect(fwaiAskOrigin(null, {} as never)).toBeNull();
    expect(fwaiAskOrigin(undefined, {} as never)).toBeNull();
  });
});
