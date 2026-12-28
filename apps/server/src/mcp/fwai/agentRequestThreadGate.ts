// fwai: a colleague request's thread holds the colleague's words, and the agent's window runs with
// its owner's full authority, so the window and everything it delegated never reach one: a call
// naming such a thread is refused whatever the tool, and thread lists and searches leave them out.
import * as Effect from "effect/Effect";
import type * as Option from "effect/Option";
import { McpSchema } from "effect/ai";

import type * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import {
  descendsFromAgentWindow,
  projectedParentOf,
} from "../../personalAgent/agentWindowFamily.ts";
import { isRequestThreadId } from "../../personalAgent/personalAgentPolicy.ts";
import { threadIdsIn, toolSuccess, withoutEntries } from "./collaboratorGate.ts";

type Projections = Option.Option<ProjectionStore.ProjectionStoreV2["Service"]>;

const REFUSAL =
  "A colleague's request is handled in its own thread, which this window and its tasks cannot reach. Your user reads and decides it on its request card.";

const LISTS: ReadonlySet<string> = new Set(["t3_thread_list", "t3_thread_search"]);

const structuredOf = (result: unknown) =>
  typeof result === "object" && result !== null && "structuredContent" in result
    ? result.structuredContent
    : undefined;

const failed = (result: unknown) =>
  typeof result === "object" && result !== null && "isError" in result && result.isError === true;

const aboutRequestThread = (subjects: ReadonlyArray<string | null>) =>
  subjects.some((id) => id !== null && isRequestThreadId(id));

export const agentRequestThreadCall = Effect.fnUntraced(function* <A, E, R>(
  name: string,
  payload: unknown,
  callerThreadId: string | undefined,
  projections: Projections,
  handle: (payload: unknown) => Effect.Effect<A, E, R>,
) {
  if (callerThreadId === undefined) return yield* handle(payload);
  if (threadIdsIn(payload).some(isRequestThreadId)) {
    if (yield* descendsFromAgentWindow(projectedParentOf(projections), callerThreadId)) {
      return new McpSchema.CallToolResult({
        isError: true,
        content: [{ type: "text", text: REFUSAL }],
      });
    }
    return yield* handle(payload);
  }
  const result = yield* handle(payload);
  if (!LISTS.has(name) || failed(result)) return result;
  const structured = structuredOf(result);
  // The lineage is read only for a list that holds one.
  let holdsOne = false;
  const cut = withoutEntries(structured, (subjects) => {
    const about = aboutRequestThread(subjects);
    holdsOne ||= about;
    return !about;
  });
  if (
    !holdsOne ||
    !(yield* descendsFromAgentWindow(projectedParentOf(projections), callerThreadId))
  )
    return result;
  return toolSuccess(cut);
});
