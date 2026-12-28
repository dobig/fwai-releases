import { describe, expect, it } from "@effect/vitest";
import type { AgentRequest } from "@t3tools/contracts";

import { agentChannelStep, type HandledRequest } from "./AgentChannelLocal.ts";
import { agentWorkKey, parseAgentWorkKey } from "../../personalAgent/agentWorkKey.ts";

const request = (overrides: Partial<AgentRequest>): AgentRequest =>
  ({
    id: "areq_1",
    organizationId: "org",
    from: { accountId: "a", environmentId: "env", threadId: "t", threadTitle: "" },
    toAccountId: "b",
    body: "q",
    context: null,
    status: "pending",
    proposal: null,
    decision: null,
    execution: null,
    reply: null,
    forwardedFrom: null,
    forwardedTo: null,
    createdAt: "2027-01-01T00:00:00.000Z",
    updatedAt: "2027-01-01T00:00:00.000Z",
    expiresAt: "2027-01-08T00:00:00.000Z",
    ...overrides,
  }) as AgentRequest;

const held = (value: AgentRequest, registered: boolean): HandledRequest => ({
  request: value,
  generation: 1,
  resetCount: 0,
  key: value.id,
  open: true,
  registered,
  fromOldPath: false,
});

describe("agent work keys", () => {
  it("keep the plain id until a reset, then carry the count", () => {
    expect(agentWorkKey("areq_1", 0)).toBe("areq_1");
    expect(agentWorkKey("areq_1", 2)).toBe("areq_1~2");
    expect(parseAgentWorkKey("areq_1~2")).toEqual({ requestId: "areq_1", resetCount: 2 });
    expect(parseAgentWorkKey("areq_1")).toEqual({ requestId: "areq_1", resetCount: 0 });
  });
});

describe("what a handled request needs next", () => {
  const approved = request({
    status: "accepted",
    decision: {
      by: "b",
      at: "2027-01-01T00:01:00.000Z",
      action: { kind: "start_thread", projectId: "p" as never },
      text: "ok",
      reason: null,
    },
    execution: {
      state: "pending",
      detail: null,
      result: null,
      updatedAt: "2027-01-01T00:01:00.000Z",
    },
  });

  it("runs an approval only once the relay holds it", () => {
    expect(agentChannelStep(held(approved, false), true)).toBeNull();
    expect(agentChannelStep(held(approved, true), false)).toBe("execute");
  });

  it("triages a new request only while the agent is on here", () => {
    expect(agentChannelStep(held(request({}), true), true)).toBe("triage");
    expect(agentChannelStep(held(request({}), true), false)).toBeNull();
  });
});
