import { describe, expect, it, vi } from "vite-plus/test";

vi.mock("../state/own-shared-runs", () => ({ useOwnSharedRuns: vi.fn() }));
vi.mock("../state/sharing", () => ({ useThreadCapabilities: vi.fn() }));
vi.mock("./fwaiThreadDetail", () => ({}));

import type { RunId } from "@t3tools/contracts";
import { fwaiThreadRouteAccess } from "./fwaiThreadRoute";

const owner = {
  sharedEnvironment: false,
  manageThread: true,
  respondToRuntime: true,
  sendMessages: true,
  answerQuestions: true,
  answerApprovals: true,
  terminal: true,
  files: true,
  git: true,
  settings: true,
};
const collaborator = {
  ...owner,
  sharedEnvironment: true,
  manageThread: false,
  respondToRuntime: false,
  answerApprovals: false,
  terminal: false,
  settings: false,
};
const run = (value: string) => value as RunId;

describe("fwaiThreadRouteAccess", () => {
  it("keeps the owner's thread as upstream", () => {
    const access = fwaiThreadRouteAccess(owner, null, true);
    expect(access).toMatchObject({
      holdQueue: true,
      ownerTools: true,
      canOperateThread: true,
      sharedThread: null,
      settings: true,
    });
    expect(access.canStopThread(true, null)).toBe(true);
    expect(access.canStopThread(false, run("any"))).toBe(true);
  });

  it("gives a collaborator the composer and its own runs only", () => {
    const access = fwaiThreadRouteAccess(collaborator, new Set([run("mine")]), true);
    expect(access).toMatchObject({
      holdQueue: false,
      ownerTools: false,
      canOperateThread: false,
      sharedThread: { canSendMessages: true, canAnswerQuestions: true, canAnswerApprovals: false },
      settings: false,
    });
    expect(access.canStopThread(false, run("mine"))).toBe(true);
    expect(access.canStopThread(false, run("owner"))).toBe(false);
    expect(access.canStopThread(true, run("mine"))).toBe(false);
  });

  it("gives nothing without the connection's operate scope", () => {
    expect(fwaiThreadRouteAccess(collaborator, null, false).sharedThread).toEqual({
      canSendMessages: false,
      canAnswerQuestions: false,
      canAnswerApprovals: false,
    });
  });
});
