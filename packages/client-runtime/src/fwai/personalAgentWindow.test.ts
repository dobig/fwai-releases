import { type AgentRequest, EnvironmentId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { agentOutcome, agentOutcomeIsBehind, agentOutcomeRequestId } from "./agentOutcomeNotice.ts";
import { findPersonalAgentWindow, pickedRuntimeMode } from "./personalAgentWindow.ts";

const laptop = EnvironmentId.make("laptop");
const desktop = EnvironmentId.make("desktop");
const shared = EnvironmentId.make("shared");
const windowId = (digit: string) =>
  ThreadId.make(`personal-agent-0000000${digit}-0000-4000-8000-000000000000`);

const shell = (environmentId: EnvironmentId, id: ThreadId, day: number, archived = false) => ({
  environmentId,
  id,
  createdAt: `2026-12-0${day}T00:00:00.000Z`,
  updatedAt: `2026-12-1${day}T00:00:00.000Z`,
  archivedAt: archived ? "2026-12-20T00:00:00.000Z" : null,
  deletedAt: null,
});

describe("the conversation a turned-off agent leaves", () => {
  const find = (
    shells: ReadonlyArray<ReturnType<typeof shell>>,
    waiting: ReadonlyArray<string> = [],
  ) =>
    findPersonalAgentWindow(shells, {
      isOwnEnvironment: (environmentId) => environmentId !== shared,
      tasksWait: ({ threadId }) => waiting.includes(threadId),
    })?.threadId ?? null;

  it("is the newest window in an own environment, never an archived or a shared one", () => {
    expect(find([])).toBeNull();
    expect(
      find([
        shell(laptop, windowId("1"), 1),
        shell(laptop, windowId("2"), 2),
        shell(laptop, windowId("3"), 3, true),
        shell(shared, windowId("4"), 4),
        shell(laptop, ThreadId.make("personal-agent-req-areq_1"), 5),
      ]),
    ).toBe(windowId("2"));
  });

  it("is, among computers, the one whose tasks wait, else the one used last", () => {
    const both = [shell(laptop, windowId("1"), 1), shell(desktop, windowId("2"), 2)];
    expect(find(both)).toBe(windowId("2"));
    expect(find(both, [windowId("1")])).toBe(windowId("1"));
  });
});

it("ignores a picked mode in the agent's window only", () => {
  expect(pickedRuntimeMode(windowId("1"), "approval-required")).toBeUndefined();
  expect(pickedRuntimeMode("thread", "approval-required")).toBe("approval-required");
  expect(pickedRuntimeMode("thread", null)).toBeUndefined();
});

describe("a colleague's answer under its notice", () => {
  const item = (messageId: string, threadId: string = windowId("1"), type = "notification") => ({
    type,
    threadId,
    id: `turn-item:message:${encodeURIComponent(messageId)}`,
  });

  it("is found by the notice's id, in the agent's window", () => {
    expect(agentOutcomeRequestId(item("personal-agent:wake:areq_1:replied"))).toBe("areq_1");
    expect(agentOutcomeRequestId(item("personal-agent:wake:areq_1:rejected"))).toBe("areq_1");
    for (const other of [
      item("personal-agent:access:areq_1:x"),
      item("personal-agent:wake:areq_1:replied", "thread"),
      item("personal-agent:wake:areq_1:replied", windowId("1"), "user_message"),
      { type: "notification", threadId: windowId("1"), id: "turn-item:message:%" },
    ]) {
      expect(agentOutcomeRequestId(other)).toBeNull();
    }
  });

  it("is the reply or the decline reason, once the sent requests hold it", () => {
    const request = (overrides: Partial<AgentRequest>) =>
      ({ status: "pending", reply: null, decision: null, ...overrides }) as AgentRequest;
    expect(agentOutcomeIsBehind(request({}), true)).toBe(true);
    const replied = request({ status: "replied", reply: { text: "Two plans.", at: "t" } });
    expect(agentOutcomeIsBehind(replied, true)).toBe(false);
    expect(agentOutcome(replied)).toEqual({ kind: "reply", text: "Two plans." });
    const declined = request({
      status: "rejected",
      decision: { by: "bob", at: "t", action: { kind: "decline" }, text: "", reason: " Busy. " },
    });
    expect(agentOutcome(declined)).toEqual({ kind: "declined", text: "Busy." });
    expect(agentOutcome(request({ status: "rejected" }))).toBeNull();
    expect(agentOutcome(undefined)).toBeNull();
  });
});
