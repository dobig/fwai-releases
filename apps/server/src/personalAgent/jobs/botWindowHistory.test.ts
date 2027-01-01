import { ThreadId, TurnItemId } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";

import { planDeferredWorkGroups } from "../../orchestration-v2/threadHistoryPaging.ts";
import { jobsGoLive } from "./jobsLive.ts";

const WINDOW = ThreadId.make("personal-agent-00000000-0000-4000-8000-000000000001");

/** The replies of a long turn that a client gets only when the user opens the turn. */
const heldBack = (threadId: ThreadId) => {
  const rows = Array.from({ length: 17 }, (_, position) => {
    const type: "user_message" | "command_execution" | "assistant_message" =
      position === 0
        ? "user_message"
        : position % 2 === 1
          ? "command_execution"
          : "assistant_message";
    const run = {
      runId: "r",
      runStatus: "completed",
      status: "completed" as const,
      ordinal: position,
    };
    return {
      position,
      visibility: "local" as const,
      sourceThreadId: threadId,
      sourceItemId: TurnItemId.make(`item-${position}`),
      item: { type, ...run, text: `Step ${position}.` },
    };
  });
  return planDeferredWorkGroups(rows, { mode: "turn", inlineLimit: 1 })
    .flatMap((group) => group.rows)
    .filter(({ item }) => item.type === "assistant_message").length;
};

it("the Bot's window gets every word at once while it keeps jobs, other threads as before", () => {
  const before = heldBack(WINDOW);
  expect(before).toBeGreaterThan(0);
  const off = jobsGoLive();
  expect([heldBack(WINDOW), heldBack(ThreadId.make("plain"))]).toEqual([0, before]);
  off();
});
