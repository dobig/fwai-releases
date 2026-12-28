import { describe, expect, it } from "@effect/vitest";
import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2Run,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

import { deliveryReplyMessageId, deliveryRequestMessageId } from "./chatBotReplyTarget.ts";

// A topic's side chat holds several requests' runs; each group post is one run's answer.

const at = (iso: string) => DateTime.makeUnsafe(iso);

const run = (
  id: string,
  deliveryId: string,
  ordinal: number,
  status: OrchestrationV2Run["status"] = "completed",
) =>
  ({
    id,
    ordinal,
    status,
    botDeliveryId: deliveryId,
    activeAttemptId: null,
    startedAt: at("2026-12-20T09:00:00.000Z"),
  }) as unknown as OrchestrationV2Run;

const answer = (runId: string, text: string, updatedAt: string) =>
  ({
    id: `message-${runId}`,
    runId,
    role: "assistant",
    text,
    createdAt: at(updatedAt),
    updatedAt: at(updatedAt),
  }) as unknown as OrchestrationV2ConversationMessage;

const records = (
  runs: ReadonlyArray<OrchestrationV2Run>,
  messages: ReadonlyArray<OrchestrationV2ConversationMessage>,
) => ({ runs, messages, turnItems: [] as ReadonlyArray<OrchestrationV2TurnItem> });

describe("the side chat message a group reply came from", () => {
  const topic = records(
    [run("r1", "d-206", 1), run("r2", "d-207", 2), run("r3", "d-209", 3)],
    [
      answer("r1", "需要你：#868", "2026-12-24T08:00:05.000Z"),
      answer("r2", "需要你：#872", "2026-12-25T08:00:05.000Z"),
      answer("r3", "需要你：#881", "2026-12-26T08:00:05.000Z"),
    ],
  );

  it("is each request's own answer when the topic's requests share it", () => {
    expect(deliveryReplyMessageId(topic, "d-207", "2026-12-25T08:00:07.000Z")).toBe("message-r2");
    expect(deliveryReplyMessageId(topic, "d-209", "2026-12-26T08:00:07.000Z")).toBe("message-r3");
    expect(deliveryReplyMessageId(topic, "d-206", "2026-12-24T08:00:07.000Z")).toBe("message-r1");
  });

  it("is the progress or the result, whichever the group message was posted with", () => {
    const both = records(
      [run("r-progress", "d1", 1), run("r-result", "d1", 2)],
      [
        answer("r-progress", "Still building, an hour to go", "2026-12-25T08:30:00.000Z"),
        answer("r-result", "Built and released", "2026-12-25T10:00:00.000Z"),
      ],
    );
    expect(deliveryReplyMessageId(both, "d1", "2026-12-25T08:30:02.000Z")).toBe(
      "message-r-progress",
    );
    expect(deliveryReplyMessageId(both, "d1", "2026-12-25T10:00:03.000Z")).toBe("message-r-result");
  });

  it("is the latest answer when the client sends no time, as older clients do", () => {
    const both = records(
      [run("r-progress", "d1", 1), run("r-result", "d1", 2)],
      [
        answer("r-progress", "Still building", "2026-12-25T08:30:00.000Z"),
        answer("r-result", "Built", "2026-12-25T10:00:00.000Z"),
      ],
    );
    expect(deliveryReplyMessageId(both, "d1", undefined)).toBe("message-r-result");
  });

  it("is none when the request's runs gave no answer, so the request itself is the target", () => {
    const failed = records(
      [run("r1", "d1", 1, "failed"), run("r2", "d1", 2)],
      [answer("r-other", "Another request's answer", "2026-12-25T08:00:00.000Z")],
    );
    expect(deliveryReplyMessageId(failed, "d1", "2026-12-25T08:00:01.000Z")).toBeUndefined();
    expect(deliveryRequestMessageId("d1")).toBe("chat-bot:d1");
  });
});
