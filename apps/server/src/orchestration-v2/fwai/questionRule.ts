// fwai: what an agent does with a question of its task that it cannot answer. Below fwai Bot's window
// the user has every such question on a card already, in each thread above the one that asks, so
// asking them again would only make a second one.
import type { ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import { askPlace } from "../../personalAgent/jobs/askPlace.ts";
import { jobsLive } from "../../personalAgent/jobs/jobsLive.ts";
import { isAgentWindowThreadId } from "../../personalAgent/personalAgentPolicy.ts";
import type * as ProjectionStore from "../ProjectionStore.ts";

const ASK_THEM = "otherwise ask the user, then answer it.";
export const LEAVE_IT =
  "otherwise leave it to the user: fwai shows them this very question, and their answer goes straight to that task. Do not ask them yourself, not in other words either, and do not wait for their answer: go on with what else there is, or end your turn.";
export const LEAVE_IT_HERE =
  "otherwise leave it to your user: they have this very question on a card here, and their pick goes straight to that task. Do not print its options again and say nothing of the card: not that there is one, nor that it waits. Answer it for them only when they answered it in words.";

/** Upstream's rule wherever the question has no card: outside the Bot's work, or shared with others. */
export const questionRule = Effect.fn("fwai.questionRule")(function* (
  projections: Pick<
    ProjectionStore.ProjectionStoreV2["Service"],
    "findThread" | "getThreadRecords"
  >,
  parentThreadId: ThreadId,
  asker: ThreadId,
) {
  if (!jobsLive()) return ASK_THEM;
  const place = yield* askPlace(
    {
      findThread: projections.findThread,
      records: (id) => projections.getThreadRecords(id, ["runs", "contextTransfers"]),
      isJobThread: () => Effect.succeed(false),
      currentWindow: null,
    },
    asker,
  );
  if (place === null || place.apart) return ASK_THEM;
  return isAgentWindowThreadId(parentThreadId) ? LEAVE_IT_HERE : LEAVE_IT;
});
