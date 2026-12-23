import type { EnvironmentCloudLinkStateResult } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { type FwaiConnectLinkSteps, runFwaiConnectLinkSteps } from "./connectLinkFlow";

const unlinked: EnvironmentCloudLinkStateResult = {
  linked: false,
  cloudUserId: null,
  relayUrl: null,
  relayIssuer: null,
  publishAgentActivity: true,
};

/** Steps that record what they did, over a link state they change as the real ones would. */
function steps(
  initial: EnvironmentCloudLinkStateResult,
  options: { canConfigure?: boolean; foreign?: boolean; token?: string | null } = {},
) {
  let state = initial;
  const done: Array<string> = [];
  const value: FwaiConnectLinkSteps = {
    canManage: () => true,
    canConfigure: () => options.canConfigure ?? true,
    accountToken: async () => (options.token === undefined ? "token" : options.token),
    readState: async () => state,
    isForeign: () => options.foreign ?? false,
    needsLink: (current) => !current.linked,
    unlink: async (token) => {
      done.push(`unlink:${token ?? "local"}`);
      state = { ...state, linked: false };
    },
    link: async () => {
      done.push("link");
      state = { ...state, linked: true };
    },
    setPublish: async (publish) => {
      done.push(`publish:${publish}`);
    },
    refresh: () => done.push("refresh"),
  };
  return { value, done };
}

describe("fwai Connect link from a client action", () => {
  it("links, keeps the push preference, and refreshes Settings", async () => {
    const { value, done } = steps(unlinked);
    await expect(runFwaiConnectLinkSteps(value, "enable")).resolves.toEqual({ linked: true });
    expect(done).toEqual(["link", "publish:true", "refresh"]);
  });

  it("disconnects with the account token without reading back, and refreshes Settings", async () => {
    const { value, done } = steps({ ...unlinked, linked: true });
    await expect(runFwaiConnectLinkSteps(value, "disconnect")).resolves.toEqual({
      linked: false,
    });
    expect(done).toEqual(["unlink:token", "refresh"]);
  });

  it("never drops a foreign link it cannot make again", async () => {
    const { value, done } = steps(
      { ...unlinked, linked: true },
      { foreign: true, canConfigure: false },
    );
    await expect(runFwaiConnectLinkSteps(value, "enable")).rejects.toThrow(
      "relay configuration permission",
    );
    expect(done).toEqual(["refresh"]);
  });

  it("replaces a foreign link when it may", async () => {
    const { value, done } = steps({ ...unlinked, linked: true }, { foreign: true });
    await runFwaiConnectLinkSteps(value, "enable");
    expect(done).toEqual(["unlink:local", "link", "publish:true", "refresh"]);
  });

  it("needs this app's account to link", async () => {
    const { value, done } = steps(unlinked, { token: null });
    await expect(runFwaiConnectLinkSteps(value, "enable")).rejects.toThrow("Sign in");
    expect(done).toEqual(["refresh"]);
  });
});
