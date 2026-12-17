import { describe, expect, it } from "vite-plus/test";

import { isFwaiTrustedSender, trustFwaiSender } from "./trustedSenders.ts";

describe("trustFwaiSender", () => {
  it("trusts only the main frame of a registered, live renderer", () => {
    const mainFrame = {};
    let destroyed = false;
    const untrust = trustFwaiSender({ id: 7, mainFrame, isDestroyed: () => destroyed });

    expect(isFwaiTrustedSender({ sender: { id: 7 }, senderFrame: mainFrame })).toBe(true);
    expect(isFwaiTrustedSender({ sender: { id: 7 }, senderFrame: {} })).toBe(false);
    expect(isFwaiTrustedSender({ sender: { id: 8 }, senderFrame: mainFrame })).toBe(false);

    destroyed = true;
    expect(isFwaiTrustedSender({ sender: { id: 7 }, senderFrame: mainFrame })).toBe(false);
    destroyed = false;
    untrust();
    expect(isFwaiTrustedSender({ sender: { id: 7 }, senderFrame: mainFrame })).toBe(false);
  });
});
