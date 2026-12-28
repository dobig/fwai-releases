import {
  MessageId,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2Run,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import { subagentResultForRun } from "@t3tools/provider-core/server/subagentProjection";
import * as DateTime from "effect/DateTime";

// fwai: which message of a side chat a group reply came from, so its owner opens the side chat
// there. A topic's side chat holds every request of the topic, and a request can post more than
// once (its progress, then its result): each post is one of its runs' answers.

/** The message a group request's own dispatch put in its thread. */
export const deliveryRequestMessageId = (deliveryId: string) =>
  MessageId.make(`chat-bot:${deliveryId}`);

export interface DeliveryReplyRecords {
  readonly runs: ReadonlyArray<OrchestrationV2Run>;
  readonly messages: ReadonlyArray<OrchestrationV2ConversationMessage>;
  readonly turnItems: ReadonlyArray<OrchestrationV2TurnItem>;
}

/** The request's completed runs here, whose answers are what it posted to the group. */
export const deliveryAnswerRuns = (
  runs: ReadonlyArray<OrchestrationV2Run>,
  deliveryId: string,
): ReadonlyArray<OrchestrationV2Run> =>
  runs.filter((run) => run.botDeliveryId === deliveryId && run.status === "completed");

/**
 * The answer, of the request's runs, given closest to `sentAt` (the group message's time); the
 * latest one without it. Undefined when none of them answered.
 */
export function deliveryReplyMessageId(
  records: DeliveryReplyRecords,
  deliveryId: string,
  sentAt: string | undefined,
): MessageId | undefined {
  const sentAtMs = sentAt === undefined ? undefined : Date.parse(sentAt);
  const answers = deliveryAnswerRuns(records.runs, deliveryId).flatMap((run) => {
    const { messageId } = subagentResultForRun(
      { messages: records.messages, turnItems: records.turnItems, providerTurns: [] },
      run,
    );
    const message =
      messageId === null ? undefined : records.messages.find((item) => item.id === messageId);
    if (message === undefined) return [];
    return [{ messageId: message.id, at: DateTime.toEpochMillis(message.updatedAt) }];
  });
  const latestFirst = answers.toSorted((left, right) => right.at - left.at);
  if (sentAtMs === undefined || Number.isNaN(sentAtMs)) return latestFirst[0]?.messageId;
  // The later of two equally close answers: a post goes out after its answer.
  return latestFirst.reduce<(typeof answers)[number] | undefined>(
    (best, answer) =>
      best === undefined || Math.abs(answer.at - sentAtMs) < Math.abs(best.at - sentAtMs)
        ? answer
        : best,
    undefined,
  )?.messageId;
}
