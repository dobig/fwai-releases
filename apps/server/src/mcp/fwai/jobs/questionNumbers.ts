// fwai: beside an agent's question that fwai Bot reads to pass on: the number its job has it under,
// which the options block in the window carries (`fwaiJobCards.ts`), so the two are one question.
import type { ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as JobService from "../../../personalAgent/jobs/JobService.ts";
import { jobsLive } from "../../../personalAgent/jobs/jobsLive.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import { isCurrentAgentWindow } from "../currentAgentWindow.ts";

/** Spread into what `t3_pending_request` reads. */
export const questionNumberFields = {
  /** One per question, in order: the `id` of its options block, should the user decide it. */
  blockIds: Schema.optional(Schema.Array(Schema.String)),
};

export const questionNumbersFor = Effect.fn("fwai.mcp.jobs.questionNumbersFor")(function* (
  threadId: ThreadId | undefined,
  requestId: string,
) {
  const jobs = yield* Effect.serviceOption(JobService.JobService);
  const { thread } = yield* McpInvocationContext.McpInvocationContext;
  if (!jobsLive() || threadId === undefined || Option.isNone(jobs)) return {};
  if (!(yield* isCurrentAgentWindow(thread?.threadId))) return {};
  // Reading the question matters more than its number.
  const blockIds = yield* jobs.value
    .questionNumbers(threadId, requestId)
    .pipe(Effect.orElseSucceed(() => []));
  return blockIds.length === 0 ? {} : { blockIds };
});
