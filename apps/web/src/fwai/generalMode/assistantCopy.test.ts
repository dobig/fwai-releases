import {
  receivedRequestStatusCopy,
  sentRequestStatusCopy,
} from "@t3tools/client-runtime/fwai/agent-request-copy";
import { AGENT_HANDLE_REQUEST, type AgentRequest } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";

import { proposalSummaryCopy, wasHandledByAgent } from "./assistantCopy";

const m = ((text: string) => `translated: ${text}`) as never;
const request = (action: object | null, decided: object | null = null, summary = "Its own words") =>
  ({
    proposal: action === null ? null : { action, summary },
    decision: decided === null ? null : { action: decided },
  }) as unknown as AgentRequest;
const answer = { kind: "answer" };

it("shows what the agent said, and never the server's question whether it may start", () => {
  expect(proposalSummaryCopy(request(answer), m)).toBe("Its own words");
  const handedBack = "fwai Bot could not prepare an answer. You can answer it yourself.";
  expect(proposalSummaryCopy(request(answer, null, handedBack), m)).toBe(
    `translated: ${handedBack}`,
  );
  for (const decided of [null, AGENT_HANDLE_REQUEST, { kind: "decline" }]) {
    expect(proposalSummaryCopy(request(AGENT_HANDLE_REQUEST, decided), m)).toBeNull();
  }
});

it("leads to the agent's thread only where there is one", () => {
  expect(wasHandledByAgent(request(AGENT_HANDLE_REQUEST))).toBe(false);
  expect(wasHandledByAgent(request(AGENT_HANDLE_REQUEST, { kind: "decline" }))).toBe(false);
  expect(wasHandledByAgent(request(AGENT_HANDLE_REQUEST, AGENT_HANDLE_REQUEST))).toBe(true);
  expect(wasHandledByAgent(request(answer))).toBe(true);
  expect(wasHandledByAgent(request(null))).toBe(true);
});

it("a withdrawal waiting for the computer: cancelling to the sender, withdrawn to the recipient", () => {
  const cancelling = { status: "pending", progress: "received", cancelling: true } as AgentRequest;
  expect(sentRequestStatusCopy(cancelling)).toBe("Cancelling");
  expect(sentRequestStatusCopy(cancelling, true)).toBe("Cancels once their computer is online");
  const withdrawn = {
    status: "pending",
    proposal: null,
    submitted: { commandId: "acmd_1", kind: "cancel", at: "t", expiresAt: "t" },
  } as unknown as AgentRequest;
  expect(receivedRequestStatusCopy(withdrawn)).toBe("Withdrawn by the sender");
  expect(receivedRequestStatusCopy(withdrawn, true)).toBe("Withdrawn by the sender");
});
