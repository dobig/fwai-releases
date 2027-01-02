// fwai: a failed move wakes its agent as the run whose request the user accepted: that
// run's account, ceiling, group chat request and unattended mark, and its owner client.
import type { ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import { wakeSourceFields } from "../../orchestration-v2/fwai/fwaiFields.ts";
import type * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";

export const handoffWakeFields = Effect.fn("fwai.handoffWakeFields")(function* (
  threads: Pick<ThreadManagement.ThreadManagementService["Service"], "getThreadRecords">,
  threadId: ThreadId,
  handoffId: string,
) {
  // Unreadable, the wake is not sent rather than sent as the owner: its caller drops the error.
  const records = yield* threads.getThreadRecords(threadId, ["turnItems", "runs"], {
    turnItemTypes: ["handoff_request"],
    messageRoles: [],
  });
  const asked = records.turnItems.find(
    (item) => item.type === "handoff_request" && item.acceptedHandoffId === handoffId,
  );
  return wakeSourceFields(
    asked?.runId == null ? undefined : records.runs.find((run) => run.id === asked.runId),
  );
});
