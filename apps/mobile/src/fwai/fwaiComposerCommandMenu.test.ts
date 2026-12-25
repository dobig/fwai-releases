import { describe, expect, it, vi } from "vite-plus/test";
import { ProviderDriverKind } from "@t3tools/contracts";

vi.mock("react-native", () => ({ Alert: { alert: vi.fn() } }));
vi.mock("../state/queries", () => ({
  useComposerPathSearch: () => ({ entries: [], isPending: false }),
  useComposerPullRequestSearch: () => ({ entries: [], isPending: false, error: null }),
}));
vi.mock("../state/use-composer-drafts", () => ({
  getComposerDraftSnapshot: vi.fn(),
  setComposerDraftContext: vi.fn(),
  useComposerDraftSelection: vi.fn(),
}));
vi.mock("../lib/uuid", () => ({ uuidv4: () => "context-id" }));
vi.mock("../features/threads/use-composer-team-commands", () => ({
  useComposerTeamCommands: vi.fn(),
}));
vi.mock("../state/server", () => ({
  serverEnvironment: {
    providersValueAtom: vi.fn(),
    refreshProviders: Symbol("refreshProviders"),
  },
}));

import type { ComposerCommandItem } from "../features/threads/ComposerCommandPopover";
import {
  buildComposerSlashCommandItems,
  resolveComposerCommandSelection,
} from "../features/threads/use-composer-command-menu";
import { fwaiSelectComposerItem } from "./fwaiComposerCommandMenu";

describe("team slash commands", () => {
  const codex = { driver: ProviderDriverKind.make("codex"), slashCommands: [] };
  const labels = (input: { readonly query: string; readonly atMessageStart: boolean }) =>
    buildComposerSlashCommandItems({
      ...input,
      hasThread: true,
      teamCommands: { share: true, ask: true, link: false },
      selectedProviderStatus: codex,
    }).map((item) => item.label);

  it("offers only the commands available here, at the start of a message", () => {
    expect(labels({ query: "", atMessageStart: true })).toEqual(["/model", "/share", "/ask"]);
    expect(labels({ query: "as", atMessageStart: true })).toEqual(["/ask"]);
    expect(labels({ query: "as", atMessageStart: false })).toEqual([]);
  });

  it("starts the command so its picker opens", () => {
    const item = buildComposerSlashCommandItems({
      query: "ask",
      atMessageStart: true,
      hasThread: true,
      teamCommands: { share: false, ask: true, link: true },
      selectedProviderStatus: codex,
    })[0];
    if (!item) throw new Error("Expected /ask");
    expect(
      resolveComposerCommandSelection({
        draftMessage: "/ask",
        trigger: { rangeStart: 0, rangeEnd: 4 },
        item,
      }),
    ).toEqual({ text: "/ask ", cursor: 5 });
  });
});

describe("fwaiSelectComposerItem", () => {
  const editor = () => ({ rememberPick: vi.fn(), replaceTrigger: vi.fn(), onShare: vi.fn() });

  it("puts a picked colleague after /ask and brackets a picked thread after /link", () => {
    const ask = editor();
    const colleague = { id: "a", type: "ask-target", accountId: "acc", label: "alice" };
    expect(
      fwaiSelectComposerItem(
        colleague as unknown as ComposerCommandItem,
        { kind: "ask-target", rangeStart: 5, rangeEnd: 7 },
        ask,
      ),
    ).toBe(true);
    expect(ask.rememberPick).toHaveBeenCalledWith(colleague);
    expect(ask.replaceTrigger).toHaveBeenCalledWith(5, 7, "alice ");

    const link = editor();
    fwaiSelectComposerItem(
      { id: "l", type: "link-target", label: "Fix bug" } as unknown as ComposerCommandItem,
      { kind: "link-target", rangeStart: 6, rangeEnd: 8 },
      link,
    );
    expect(link.replaceTrigger).toHaveBeenCalledWith(6, 8, "[Fix bug] ");
  });

  it("ignores a stale pick and a link group outside the trigger", () => {
    const stale = editor();
    expect(
      fwaiSelectComposerItem(
        { id: "a", type: "ask-target", label: "alice" } as unknown as ComposerCommandItem,
        { kind: "path", rangeStart: 0, rangeEnd: 1 },
        stale,
      ),
    ).toBe(true);
    const group = { id: "g", type: "link-group", label: "group:x", replaceFrom: 20 };
    fwaiSelectComposerItem(
      group as unknown as ComposerCommandItem,
      { kind: "link-target", rangeStart: 6, rangeEnd: 10 },
      stale,
    );
    expect(stale.replaceTrigger).not.toHaveBeenCalled();
  });

  it("opens the share sheet for /share and leaves other items to upstream", () => {
    const share = editor();
    const command = (name: string) =>
      ({
        id: name,
        type: "slash-command",
        command: name,
        label: `/${name}`,
      }) as ComposerCommandItem;
    const trigger = { kind: "slash-command" as const, rangeStart: 0, rangeEnd: 3 };
    expect(fwaiSelectComposerItem(command("share"), trigger, share)).toBe(true);
    expect(share.onShare).toHaveBeenCalledOnce();
    expect(share.replaceTrigger).toHaveBeenCalledWith(0, 3, "");
    expect(fwaiSelectComposerItem(command("model"), trigger, editor())).toBe(false);
    expect(
      fwaiSelectComposerItem(command("share"), trigger, { ...editor(), onShare: undefined }),
    ).toBe(false);
  });
});
