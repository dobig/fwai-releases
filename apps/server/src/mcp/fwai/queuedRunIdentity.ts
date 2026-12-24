// fwai: a run that acts for an account or a group chat request edits, steers with or starts only
// its own queued messages, so it cannot turn a message queued for someone else into its own work.
import { RunId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import type * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import type * as McpInvocationContext from "../McpInvocationContext.ts";

const QUEUED_RUN_IDENTITY_REFUSAL =
  "This run can edit, steer with or start only messages queued by its own account and request.";

const ACTIONS: ReadonlySet<unknown> = new Set([
  "edit",
  "promote_to_steer",
  "start_now",
  "retry_prepare",
]);

/** Compared as the tool's schema will decode it: ids trim. */
const trimmed = (value: unknown) =>
  typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;

/** Why the caller's `t3_queue` call is refused, if it is. */
export const queuedRunRefusal = Effect.fn("fwai.queuedRunRefusal")(function* (
  name: string,
  args: Record<string, unknown> | undefined,
  scope: McpInvocationContext.McpInvocationScope | undefined,
  projections: Option.Option<ProjectionStore.ProjectionStoreV2["Service"]>,
) {
  if (name !== "t3_queue" || !ACTIONS.has(args?.action)) return undefined;
  const caller = scope?.fwaiRun;
  if (caller?.actingAccountId === undefined && caller?.originBotDeliveryId === undefined) {
    return undefined;
  }
  const threadId = trimmed(args?.threadId) ?? scope?.thread?.threadId;
  const runId = trimmed(args?.queuedRunId);
  // The handler asks for what is missing.
  if (threadId === undefined || runId === undefined) return undefined;
  if (Option.isNone(projections)) return QUEUED_RUN_IDENTITY_REFUSAL;
  const run = yield* projections.value
    .getRun(ThreadId.make(threadId), RunId.make(runId))
    .pipe(Effect.option);
  if (Option.isNone(run)) return QUEUED_RUN_IDENTITY_REFUSAL;
  // Not found: the handler says so.
  if (run.value === undefined) return undefined;
  return run.value.actingAccountId !== caller.actingAccountId ||
    run.value.originBotDeliveryId !== caller.originBotDeliveryId
    ? QUEUED_RUN_IDENTITY_REFUSAL
    : undefined;
});
