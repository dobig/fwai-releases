import { describe, expect, it } from "vite-plus/test";

import { assistantHomeDecision, createAssistantHomeLaunch } from "./assistantHome";

const ready = {
  mode: "general",
  account: "signedIn",
  hasAgent: true,
  agentRead: true,
  computer: "connected",
  timedOut: false,
} as const;

describe("assistantHomeDecision", () => {
  it.each([
    ["an assistant that is on", {}, "assistant"],
    ["professional mode", { mode: "professional" }, "newChat"],
    // Before the saved settings load the mode reads as general; a professional user must not move.
    ["settings still loading", { mode: "loading" }, "wait"],
    ["no assistant", { hasAgent: false }, "newChat"],
    ["an answer still on its way", { hasAgent: false, agentRead: false }, "wait"],
    ["no answer in time", { hasAgent: false, agentRead: false, timedOut: true }, "newChat"],
    ["its computer still connecting", { computer: "pending" }, "wait"],
    ["its computer out of reach", { computer: "unavailable" }, "newChat"],
    ["no account", { account: "signedOut", hasAgent: false, agentRead: false }, "newChat"],
  ] as const)("with %s", (_label, change, expected) => {
    expect(assistantHomeDecision({ ...ready, ...change })).toBe(expected);
  });
});

describe("createAssistantHomeLaunch", () => {
  it("never replaces a page the app was opened on, nor a later visit to /", () => {
    const link = createAssistantHomeLaunch("/studio/thread-1");
    link.visited("/");
    expect(link.pending()).toBe(false);

    const index = createAssistantHomeLaunch("/");
    index.settle("newChat");
    index.visited("/draft/1");
    index.visited("/");
    expect(index.held()).toBe(false);
  });

  it("still opens on the assistant after pairing or the Welcome page", () => {
    const launch = createAssistantHomeLaunch("/pair");
    launch.visited("/welcome");
    launch.visited("/");
    expect(launch.pending()).toBe(true);
  });

  it("holds the launch until the assistant's thread shows", () => {
    const launch = createAssistantHomeLaunch("/");
    launch.settle("assistant");
    expect(launch.held()).toBe(true);
    launch.visited("/studio/personal-agent");
    expect(launch.held()).toBe(false);
  });
});
