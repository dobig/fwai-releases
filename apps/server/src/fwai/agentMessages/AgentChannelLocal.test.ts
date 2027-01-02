import { describe, expect, it } from "@effect/vitest";
import {
  AGENT_HANDLE_REQUEST,
  type AgentProposedAction,
  type AgentRequest,
  agentRequestAwaitsOwner,
} from "@t3tools/contracts";
import {
  type AgentRuleResult,
  decideRule,
  proposeRule,
  reportExecutionRule,
} from "@t3tools/shared/fwaiAgentRequestRules";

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

  it("triages after the owner's consent, until something is proposed", () => {
    const consent = (state: "pending" | "done", proposedAt: string | null) =>
      request({
        status: "accepted",
        proposal: proposedAt === null ? null : ({ proposedAt } as never),
        decision: { at: "2027-01-01T01:00:00.000Z", action: AGENT_HANDLE_REQUEST } as never,
        execution: { state, updatedAt: "2027-01-01T01:00:00.000Z" } as never,
      });
    const asked = "2027-01-01T00:30:00.000Z";
    expect(agentChannelStep(held(consent("pending", asked), false), true)).toBeNull();
    expect(agentChannelStep(held(consent("pending", asked), true), true)).toBe("execute");
    expect(agentChannelStep(held(consent("done", asked), true), true)).toBe("triage");
    expect(agentChannelStep(held(consent("done", asked), true), false)).toBeNull();
    expect(
      agentChannelStep(held(consent("done", "2027-01-01T02:00:00.000Z"), true), true),
    ).toBeNull();
  });
});

it("goes from the owner's consent on to a proposal, by the rules every relay already has", () => {
  const proposal = (action: AgentProposedAction, proposedAt: string) => ({
    summary: "s",
    action,
    draft: "",
    disclosure: [],
    suspicious: [],
    proposedAt,
  });
  const value = <A>(result: AgentRuleResult<A>): A => {
    if (!result.ok) throw new Error(result.refusal.message);
    return result.value;
  };
  const asked = value(
    proposeRule(
      request({}),
      proposal(AGENT_HANDLE_REQUEST, "2027-01-01T01:00:00.000Z"),
      "2027-01-01T01:00:00.000Z",
    ),
  );
  const accept = { decision: "accept", action: AGENT_HANDLE_REQUEST, text: "" } as const;
  const allowed = value(decideRule(asked, accept, "b", "2027-01-01T02:00:00.000Z"));
  if (allowed.kind !== "updated") throw new Error("forwarded");
  expect(allowed.request).toMatchObject({ status: "accepted", execution: { state: "pending" } });
  const recorded = value(
    reportExecutionRule(allowed.request, { state: "done" }, "2027-01-01T02:00:01.000Z"),
  );
  const answer = proposal({ kind: "answer" }, "2027-01-01T03:00:00.000Z");
  const answered = value(proposeRule(recorded, answer, "2027-01-01T03:00:00.000Z"));
  expect(agentRequestAwaitsOwner(recorded)).toBe(false);
  expect(agentRequestAwaitsOwner(answered)).toBe(true);
});

it("never leaves a proposal both unseen by the owner and unasked for again", () => {
  for (const proposedAt of ["T0", "T1", "T2"].map((at) => `2027-01-01T0${at[1]}:00:00.000Z`)) {
    const value = request({
      status: "accepted",
      proposal: { proposedAt } as never,
      decision: { at: "2027-01-01T01:00:00.000Z", action: AGENT_HANDLE_REQUEST } as never,
      execution: { state: "done", updatedAt: "2027-01-01T01:00:00.000Z" } as never,
    });
    expect([proposedAt, agentChannelStep(held(value, true), true) === "triage"]).toEqual([
      proposedAt,
      !agentRequestAwaitsOwner(value),
    ]);
  }
});
