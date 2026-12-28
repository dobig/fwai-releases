// fwai: whether only the owner can reach a thread, for what the personal agent's window may do there.
import {
  linkOriginIsFenced,
  type OrchestrationV2ContextTransfer,
  type OrchestrationV2ThreadProjection,
  type ThreadId,
} from "@t3tools/contracts";

/** The owner's alone: no share on offer or live, guest link, group, or link with less access. */
export const ownerAlone = (thread: OrchestrationV2ThreadProjection["thread"]) =>
  (thread.shares ?? []).every((share) => share.status === "rejected") &&
  thread.guestShare == null &&
  thread.fwaiGroupBot === undefined &&
  thread.originBotDeliveryId === undefined &&
  (thread.linkOrigin === undefined || !linkOriginIsFenced(thread.linkOrigin));

/** Another thread's conversation was merged into this one, whoever wrote it. */
export const tookOtherContext = (
  threadId: ThreadId,
  transfers: ReadonlyArray<Pick<OrchestrationV2ContextTransfer, "type" | "targetThreadId">>,
) =>
  transfers.some(
    (transfer) => transfer.type === "merge_back" && transfer.targetThreadId === threadId,
  );
