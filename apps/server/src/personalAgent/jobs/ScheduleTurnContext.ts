// fwai: what a turn a schedule started in fwai Bot's window is told next to its prompt. The window's
// rules say it too, but a rule read long before the prompt loses to the habit of reporting.
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { QUIET_REPLY } from "@t3tools/shared/fwaiQuietReply";

import * as LinkTurnContext from "../../link/LinkTurnContext.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as PersonalAgentService from "../PersonalAgentService.ts";

const SCHEDULE_TURN_TEXT = [
  "A schedule started this turn; your user did not write and may be away. Work without comment: no line on what you are about to do.",
  `If there is nothing they need to know, your whole reply is exactly \`${QUIET_REPLY}\`. fwai hides such a turn. "No news", "nothing new" and "all is well" are nothing they need to know.`,
  "Otherwise tell them, as yourself. What failed is something they need to know.",
].join("\n");

const makeProvider = Effect.gen(function* () {
  const agents = yield* PersonalAgentService.PersonalAgentService;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  return {
    forTurn: Effect.fn("ScheduleTurnContext.forTurn")(
      function* ({ threadId, runId }) {
        if (runId === undefined || (yield* agents.currentWindow) !== threadId) return null;
        const run = yield* projections.getRun(threadId, runId);
        if (run === undefined) return null;
        const { messages } = yield* projections.getThreadRecords(threadId, ["messages"], {
          messageIds: [run.userMessageId],
        });
        return messages[0]?.scheduledTaskId === undefined
          ? null
          : { text: SCHEDULE_TURN_TEXT, commit: Effect.void };
      },
      (effect, input) =>
        Effect.catchCause(effect, (cause) =>
          Effect.logWarning("a scheduled turn could not be told how to stay silent", {
            threadId: input.threadId,
            cause,
          }).pipe(Effect.as(null)),
        ),
    ),
  } satisfies LinkTurnContext.LinkTurnContextProvider;
});

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const provider = yield* makeProvider;
    yield* (yield* LinkTurnContext.LinkTurnContext).contribute({
      key: "fwai_schedule",
      tag: "fwai_schedule",
      provider,
    });
  }),
);
