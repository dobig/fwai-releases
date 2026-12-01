import type { OrchestrationV2RuntimeRequest, RunId, ThreadId } from "@t3tools/contracts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Effect from "effect/Effect";

import type { ProjectionStoreV2 } from "../ProjectionStore.ts";

/** Names the collaborator whose message started the run on a pending request (#20). */
export const withRequester = Effect.fn("ProviderEventIngestor.withRequester")(function* (
  projections: ProjectionStoreV2["Service"],
  input: {
    readonly threadId: ThreadId;
    readonly runId?: RunId;
    readonly event: ProviderAdapter.ProviderAdapterV2Event;
  },
  request: OrchestrationV2RuntimeRequest,
) {
  const sameThread =
    input.event.type !== "runtime_request.updated" ||
    input.event.threadId === undefined ||
    input.event.threadId === input.threadId;
  if (request.status !== "pending" || input.runId === undefined || !sameThread) return request;
  const message = yield* projections
    .getRunMessage(input.threadId, input.runId)
    .pipe(Effect.orElseSucceed(() => undefined));
  return message?.authorAccountId === undefined
    ? request
    : { ...request, requestedByAccountId: message.authorAccountId };
});
