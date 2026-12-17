import type { DesktopBridge } from "@t3tools/contracts";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  fwaiSecureStorageUnavailableText,
  noticeFwaiSessionNotPersisted,
  resetFwaiKeyringNoticeForTest,
} from "./fwaiKeyring";

function bridge(platform: string, available: boolean | undefined): DesktopBridge {
  return {
    getClientPlatform: () => platform,
    ...(available === undefined
      ? {}
      : { getFwaiSecureStorageAvailable: () => Promise.resolve(available) }),
  } as unknown as DesktopBridge;
}

describe("fwaiSecureStorageUnavailableText", () => {
  it("tells a Linux desktop to install a keyring", async () => {
    expect(await fwaiSecureStorageUnavailableText(bridge("linux", false))).toContain(
      "Install gnome-keyring (or KWallet)",
    );
  });

  it("keeps the generic text elsewhere", async () => {
    expect(await fwaiSecureStorageUnavailableText(bridge("darwin", false))).toBe(
      "Desktop secure storage is unavailable in this system context.",
    );
  });
});

describe("noticeFwaiSessionNotPersisted", () => {
  beforeEach(() => resetFwaiKeyringNoticeForTest());

  it("shows the keyring notice once when a Linux desktop cannot keep the session", async () => {
    const show = vi.fn();
    await noticeFwaiSessionNotPersisted(bridge("linux", false), show);
    await noticeFwaiSessionNotPersisted(bridge("linux", false), show);
    expect(show).toHaveBeenCalledTimes(1);
    expect(show.mock.calls[0]?.[0].description).toContain("no system keyring");
  });

  it("stays quiet when the keyring works, off Linux, or on older desktops", async () => {
    const show = vi.fn();
    await noticeFwaiSessionNotPersisted(bridge("linux", true), show);
    await noticeFwaiSessionNotPersisted(bridge("win32", false), show);
    await noticeFwaiSessionNotPersisted(bridge("linux", undefined), show);
    await noticeFwaiSessionNotPersisted(undefined, show);
    expect(show).not.toHaveBeenCalled();
  });
});
