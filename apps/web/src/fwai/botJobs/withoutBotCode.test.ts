import { expect, it } from "vite-plus/test";

import { botCodePanels, botComposerPullRequests, botThreadBranch } from "./withoutBotCode";

it("opens no changes, issues or pull requests from the Bot's window, whatever is linked to it", () => {
  const linked = {
    diffAvailable: true,
    linkedItemsSurfaceAvailable: true,
    pullRequestPanelTarget: { number: 1 },
  };
  expect(botCodePanels(linked, false)).toBe(linked);
  expect(botCodePanels(linked, true)).toEqual({
    diffAvailable: false,
    linkedItemsSurfaceAvailable: false,
    pullRequestPanelTarget: null,
  });
});

it("holds the Bot's window to no branch, and suggests no pull requests there", () => {
  expect([botThreadBranch("old", true), botThreadBranch("old", false)]).toEqual([null, "old"]);
  const composer = {
    pullRequestProjectId: "shop",
    pullRequestRepository: "shop/web",
    threadPullRequests: [{ number: 1 }],
  };
  expect({ ...composer, ...botComposerPullRequests(false) }).toEqual(composer);
  expect({ ...composer, ...botComposerPullRequests(true) }).toEqual({
    pullRequestProjectId: null,
    pullRequestRepository: null,
    threadPullRequests: undefined,
  });
});
