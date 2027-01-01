// fwai: whether only the owner can reach a thread and only they had a part in it, for what fwai Bot
// may do there and whether its cards show above it. The server judges its own threads by it, a
// client those of the owner's other computers.
import {
  linkOriginIsFenced,
  type OrchestrationV2ContextTransfer,
  type OrchestrationV2Run,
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

/** Another account's, or a group chat's. */
export const isOthersRun = (
  run: Pick<OrchestrationV2Run, "actingAccountId" | "originBotDeliveryId">,
) => run.actingAccountId !== undefined || run.originBotDeliveryId !== undefined;

/** Somebody else can reach a thread, or once had a part in what it holds: that stays so. */
export const othersHadPart = ({
  thread,
  runs,
  contextTransfers,
}: Pick<OrchestrationV2ThreadProjection, "thread" | "runs" | "contextTransfers">) =>
  !ownerAlone(thread) || tookOtherContext(thread.id, contextTransfers) || runs.some(isOthersRun);

/** A name another agent chose, on one line that reads in one direction, over a card of the user's. */
export const agentName = (name: string): string => {
  const chars = [
    ...name
      .replaceAll(/[\p{Cc}\p{Zl}\p{Zp}\p{Bidi_Control}]+/gu, " ")
      .replaceAll(/\s+/gu, " ")
      .trim(),
  ];
  return chars.length <= 80 ? chars.join("") : `${chars.slice(0, 79).join("").trimEnd()}…`;
};
