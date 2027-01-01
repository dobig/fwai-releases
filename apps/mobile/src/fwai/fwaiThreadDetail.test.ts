import { describe, expect, it, vi } from "vite-plus/test";

vi.mock("react-native", () => ({
  AppState: { addEventListener: vi.fn(), currentState: "active" },
  Keyboard: { dismiss: vi.fn() },
}));
vi.mock("@react-navigation/native", () => ({ useNavigation: vi.fn() }));
vi.mock("./botJobs/botJobsState", () => ({ useIsBotJobsWindow: () => false }));
vi.mock("./botJobs/JobQuestions", () => ({ JobThreadQuestions: () => null }));
vi.mock("./fwaiThreadStatusBars", () => ({ FwaiThreadStatusBars: () => null }));
vi.mock("../features/threads/AgentRequestCards", () => ({ AgentRequestCards: () => null }));
vi.mock("../features/threads/thread-links", () => ({ useThreadLinkPeerCount: vi.fn() }));

import { fwaiSharedThreadAccess } from "./fwaiThreadDetail";

const onStopThread = () => {};

describe("fwaiSharedThreadAccess", () => {
  it("uses the owner's own permissions outside a shared thread", () => {
    expect(
      fwaiSharedThreadAccess({ canOperateThread: true, canStopThread: false, onStopThread }),
    ).toEqual({
      shared: false,
      viewOnly: false,
      canSendMessages: true,
      canAnswerQuestions: true,
      canAnswerApprovals: true,
      onStopThread,
      interactionLocked: undefined,
    });
  });

  it("follows the share in a colleague's thread", () => {
    const access = fwaiSharedThreadAccess({
      sharedThread: { canSendMessages: true, canAnswerQuestions: true, canAnswerApprovals: false },
      canOperateThread: true,
      canStopThread: false,
      onStopThread,
    });
    expect(access).toMatchObject({
      shared: true,
      viewOnly: false,
      canSendMessages: true,
      canAnswerApprovals: false,
    });
    expect(access.onStopThread).toBeUndefined();
  });

  it("locks the composer of a thread this account may only view", () => {
    const access = fwaiSharedThreadAccess({
      sharedThread: {
        canSendMessages: false,
        canAnswerQuestions: false,
        canAnswerApprovals: false,
      },
      canOperateThread: true,
      canStopThread: true,
      onStopThread,
    });
    expect(access.viewOnly).toBe(true);
    expect(access.interactionLocked).toBe(true);
    expect(access.onStopThread).toBe(onStopThread);
  });
});
