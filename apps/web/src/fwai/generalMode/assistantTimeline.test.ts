import type { AgentRequest } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import type { MessagesTimelineRow } from "../../components/chat/MessagesTimeline.logic";
import { type AssistantSaidRow, withAssistantRows } from "./assistantTimeline";

const said = (id: string, createdAt: string, status: AgentRequest["status"]): AssistantSaidRow => ({
  kind: "fwai-assistant",
  id,
  createdAt,
  request: { id, status, proposal: null, decision: null } as unknown as AgentRequest,
});

const userMessage = {
  kind: "message",
  id: "message",
  createdAt: "2026-01-02T00:00:00Z",
  message: { role: "user" },
} as unknown as MessagesTimelineRow;

describe("withAssistantRows", () => {
  it("shows a request that still waits even when its part of the history is not loaded", () => {
    const rows = [
      said("answered", "2026-01-01T00:00:00Z", "replied"),
      said("waiting", "2026-01-01T01:00:00Z", "pending"),
      said("new", "2026-01-03T00:00:00Z", "pending"),
    ];
    // The first row stays the history's own: loading earlier turns is keyed on it.
    expect(withAssistantRows([userMessage], rows, true).map((row) => row.id)).toEqual([
      "message",
      "waiting",
      "new",
    ]);
    expect(withAssistantRows([userMessage], rows, false).map((row) => row.id)).toEqual([
      "fwai-assistant:greeting",
      "answered",
      "waiting",
      "message",
      "new",
    ]);
  });
});
