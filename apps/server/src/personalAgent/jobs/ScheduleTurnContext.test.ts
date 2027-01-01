import { assert, it } from "@effect/vitest";
import type { RunId } from "@t3tools/contracts";
import { QUIET_REPLY } from "@t3tools/shared/fwaiQuietReply";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as LinkTurnContext from "../../link/LinkTurnContext.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as PersonalAgentService from "../PersonalAgentService.ts";
import { WINDOW } from "./jobWorld.testkit.ts";
import * as ScheduleTurnContext from "./ScheduleTurnContext.ts";

it.effect("only a turn a schedule started in the window is told how to stay silent", () =>
  Effect.gen(function* () {
    const messages = [
      { id: "scheduled", scheduledTaskId: "inbox" },
      { id: "written", createdBy: "user" },
    ];
    const context = yield* Layer.build(
      ScheduleTurnContext.layer.pipe(
        Layer.provideMerge(LinkTurnContext.layer),
        Layer.provide(
          Layer.mergeAll(
            Layer.succeed(PersonalAgentService.PersonalAgentService, {
              currentWindow: Effect.succeed(WINDOW),
            } as unknown as PersonalAgentService.PersonalAgentService["Service"]),
            Layer.succeed(ProjectionStore.ProjectionStoreV2, {
              getRun: (_: string, runId: string) => Effect.succeed({ userMessageId: runId }),
              getThreadRecords: (_: string, __: unknown, filter: { messageIds: string[] }) =>
                Effect.succeed({
                  messages: messages.filter(({ id }) => filter.messageIds.includes(id)),
                }),
            } as unknown as ProjectionStore.ProjectionStoreV2["Service"]),
          ),
        ),
      ),
    );
    const { provider } = Context.get(context, LinkTurnContext.LinkTurnContext).contributions()[0]!;
    const told = (runId: string, threadId = WINDOW) =>
      Effect.map(
        provider.forTurn({ threadId, fresh: false, runId: runId as RunId }),
        (block) => block?.text ?? null,
      );
    assert.include(yield* told("scheduled"), QUIET_REPLY);
    assert.isNull(yield* told("written"));
    assert.isNull(yield* told("scheduled", "thread:other" as typeof WINDOW));
  }),
);
