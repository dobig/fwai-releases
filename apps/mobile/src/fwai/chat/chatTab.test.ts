import { describe, expect, it } from "vite-plus/test";

import { enabledNavigationTabs } from "../../features/layout/workspace/navigation-tab-order";
import { fwaiHiddenByHand, withFwaiTabsHidden } from "../inbox/inboxTabs";
import { withChatTabHidden } from "./chatTab";

describe("withChatTabHidden", () => {
  it("hides Messages while messages are off", () => {
    expect(withChatTabHidden(["voice"], false)).toEqual(["voice", "messages"]);
    const hidden = withFwaiTabsHidden([...fwaiHiddenByHand(undefined, []), "voice"], false, true);
    expect(enabledNavigationTabs(undefined, hidden, [])).toEqual(["threads", "inbox"]);
  });

  it("puts Messages after Threads once they are on", () => {
    expect(withChatTabHidden(["voice"], true)).toEqual(["voice"]);
    const hidden = withFwaiTabsHidden([...fwaiHiddenByHand(undefined, []), "voice"], true, true);
    expect(enabledNavigationTabs(undefined, hidden, [])).toEqual(["threads", "messages", "inbox"]);
  });
});
