// The consent the server asks for is shown in the app's own words, before and after the decision.
import { AGENT_HANDLE_REQUEST, type AgentRequest } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";

import { render } from "../../../test/render";
import { AssistantRequestMessage } from "./AssistantSaid";

const SERVER_TEXT = "The server's English";
const decision = (kind: "allow" | "decline") => ({
  by: "alice",
  at: "2027-01-01T01:00:00.000Z",
  action: kind === "allow" ? AGENT_HANDLE_REQUEST : { kind: "decline" },
  text: "",
  reason: null,
});

it.each([
  ["waiting", { status: "pending" }, /Let fwai Bot handle this/u],
  [
    "allowed",
    {
      status: "accepted",
      decision: decision("allow"),
      execution: { state: "done", updatedAt: "2027-01-01T01:00:00.000Z" },
    },
    /working on it/u,
  ],
  ["declined", { status: "rejected", decision: decision("decline") }, /Not answered/u],
])("never shows the server's own text: %s", async (_label, change, said) => {
  const request = {
    id: "areq_1",
    from: { accountId: "bob", environmentId: "e", threadId: "t", threadTitle: "" },
    body: "Which services use it?",
    decision: null,
    execution: null,
    reply: null,
    forwardedFrom: null,
    proposal: {
      summary: SERVER_TEXT,
      action: AGENT_HANDLE_REQUEST,
      draft: "",
      disclosure: [],
      suspicious: [],
      proposedAt: "2027-01-01T00:00:00.000Z",
    },
    ...change,
  } as unknown as AgentRequest;
  await using screen = await render(<AssistantRequestMessage request={request} />);
  await expect.element(screen.getByText(said)).toBeVisible();
  await expect.element(screen.getByText(SERVER_TEXT)).not.toBeInTheDocument();
});
