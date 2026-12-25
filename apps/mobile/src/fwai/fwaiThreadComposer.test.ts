import { describe, expect, it, vi } from "vite-plus/test";

const snapshot = vi.hoisted(() => ({ text: "" }));
vi.mock("../features/sharing/threadShareSheetState", () => ({ openThreadShareSheet: vi.fn() }));
vi.mock("../state/sharing", () => ({ useCanShareThread: vi.fn() }));
vi.mock("../state/use-composer-drafts", () => ({ getComposerDraftSnapshot: () => snapshot }));

import { runFwaiTeamCommand } from "./fwaiThreadComposer";

const input = (runTeamCommand: (prompt: string) => Promise<boolean> | null) => ({
  composerMenu: { runTeamCommand },
  draftMessage: "/share bob",
  hasAttachments: false,
  inFlight: new Set<string>(),
  threadKey: "env:thread",
  composerDraftKey: "draft" as never,
  onChangeDraftMessage: vi.fn(),
});

describe("runFwaiTeamCommand", () => {
  it("keeps the thread in flight and clears the draft once the command succeeds", async () => {
    snapshot.text = "/share bob";
    const run = input(() => Promise.resolve(true));
    const pending = runFwaiTeamCommand(run);
    expect(run.inFlight.has("env:thread")).toBe(true);
    await pending;
    expect(run.inFlight.size).toBe(0);
    expect(run.onChangeDraftMessage).toHaveBeenCalledWith("");
  });

  it("keeps a draft edited meanwhile", async () => {
    snapshot.text = "/share bob and more";
    const run = input(() => Promise.resolve(true));
    await runFwaiTeamCommand(run);
    expect(run.onChangeDraftMessage).not.toHaveBeenCalled();
  });

  it("sends ordinary messages and messages with attachments to the agent", () => {
    expect(runFwaiTeamCommand(input(() => null))).toBeNull();
    const runTeamCommand = vi.fn(() => Promise.resolve(true));
    expect(runFwaiTeamCommand({ ...input(runTeamCommand), hasAttachments: true })).toBeNull();
    expect(runTeamCommand).not.toHaveBeenCalled();
  });
});
