import { describe, expect, it } from "vite-plus/test";
import {
  workspaceSelectionsIn,
  workspaceTabNavigationState,
} from "../features/layout/workspace/workspace-tab-navigation";
import { FWAI_IOS_CHATS_REOPENS_LAST_THREAD } from "../fwaiFeatures";

const home = { key: "home", name: "Home" };
const thread = {
  key: "thread",
  name: "Thread",
  params: { environmentId: "env", threadId: "thread-a" },
};
const available = { thread: () => true, pullRequest: () => true, issue: () => true };

describe("fwai: Chats tab on a phone", () => {
  it("opens the thread list, not the last chat, when returning from another tab", () => {
    expect(FWAI_IOS_CHATS_REOPENS_LAST_THREAD).toBe(false);
    const shown = workspaceSelectionsIn([home, thread], {});
    // Which tab the phone came from does not matter: the hook in AdaptiveWorkspaceLayout's
    // openWorkspaceTab ANDs the switch into `fromAnotherTab` before any of upstream's checks.
    const back = workspaceTabNavigationState({ routes: [home] }, "threads", shown, {
      columns: false,
      fromAnotherTab: FWAI_IOS_CHATS_REOPENS_LAST_THREAD && true,
      check: available,
    });
    expect(back.routes.map((route) => route.name)).toEqual(["Home"]);
  });
});
