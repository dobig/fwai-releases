// fwai: the list of open jobs in each of the Bot's turns: whole when it changed, or when the
// conversation no longer holds the last one (a new session, another provider, a compaction), and
// one line otherwise. The Bot reads the list; it never has to remember. In the turn that answers the
// user, what they had been asked last before they wrote goes with it, every time (`jobMeant.ts`).
import type { ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as LinkTurnContext from "../../link/LinkTurnContext.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as PersonalAgentService from "../PersonalAgentService.ts";
import * as JobAsks from "./JobAsks.ts";
import * as JobService from "./JobService.ts";
import { asksText } from "./jobText.ts";

interface Sent {
  readonly content: string;
  readonly revision: number;
  /** Null when they could not be read: the next turn gets the whole list. */
  readonly compactions: number | null;
}

const makeJobTurnProvider = Effect.gen(function* () {
  const jobs = yield* JobService.JobService;
  const asks = yield* JobAsks.JobAsks;
  const agents = yield* PersonalAgentService.PersonalAgentService;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  // In memory: after a restart a window gets the whole list once more.
  const sent = new Map<ThreadId, Sent>();

  const compactionsOf = (threadId: ThreadId) =>
    projections.getThreadRecords(threadId, ["turnItems"], { turnItemTypes: ["compaction"] }).pipe(
      Effect.map(({ turnItems }) => turnItems.length),
      Effect.orElseSucceed(() => null),
    );

  return {
    forTurn: Effect.fn("JobTurnContext.forTurn")(
      function* ({ threadId, fresh, runId }) {
        if ((yield* agents.currentWindow) !== threadId) return null;
        const list = yield* jobs.list;
        const cards = asksText(yield* asks.recent);
        const withCards = (text: string) => (cards === "" ? text : `${text}\n${cards}`);
        const { revision } = list;
        const text = withCards(list.text);
        const content = withCards(list.content);
        const compactions = yield* compactionsOf(threadId);
        const held = fresh ? undefined : sent.get(threadId);
        const known =
          held !== undefined &&
          held.content === content &&
          compactions !== null &&
          held.compactions === compactions;
        const facts =
          runId === undefined
            ? null
            : yield* jobs.askedFacts(runId).pipe(Effect.orElseSucceed(() => null));
        const listed = known ? `No change to the jobs since rev ${held.revision}.` : text;
        return {
          text: facts === null ? listed : `${listed}\n\n${facts}`,
          commit: Effect.sync(() => {
            sent.set(threadId, {
              content,
              compactions,
              revision: known ? held.revision : revision,
            });
          }),
        };
      },
      (effect, input) =>
        Effect.catchCause(effect, (cause) =>
          Effect.logWarning("the jobs could not be listed for a turn", {
            threadId: input.threadId,
            cause,
          }).pipe(Effect.as(null)),
        ),
    ),
  } satisfies LinkTurnContext.LinkTurnContextProvider;
});

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const provider = yield* makeJobTurnProvider;
    yield* (yield* LinkTurnContext.LinkTurnContext).contribute({
      key: "fwai_jobs",
      tag: "fwai_jobs",
      provider,
    });
  }),
);
