// fwai: the Bot's option cards while it keeps jobs. A question stays until it is answered, in the
// chat, in the job's own thread or in the list: the user talking of something else closes nothing.
import {
  FWAI_JOB_ANSWER_ID,
  type FwaiJobSummary,
  type FwaiJobWindowQuestion,
} from "@t3tools/contracts";

import type { InlineOptionsTimelineMessage } from "../inlineOptions/inlineOptions.ts";

/** A question of one of the window's replies as the jobs hold it, with its job. */
export interface WindowQuestion extends FwaiJobWindowQuestion {
  readonly job?: { readonly id: number; readonly name: string };
}

/** The questions of the window's replies that the jobs hold or held, by reply. */
export function windowQuestionsByReply(
  jobs: Iterable<FwaiJobSummary>,
  settled: ReadonlyArray<FwaiJobWindowQuestion> = [],
): ReadonlyMap<string, ReadonlyArray<WindowQuestion>> {
  const byReply = new Map<string, Array<WindowQuestion>>();
  const add = (question: WindowQuestion) =>
    byReply.set(question.messageId, [...(byReply.get(question.messageId) ?? []), question]);
  for (const { id, name, windowQuestions = [] } of jobs) {
    const job = { id: Number(id.slice(1)), name };
    for (const question of windowQuestions) add({ ...question, job });
  }
  for (const question of settled) add(question);
  return byReply;
}

/**
 * The window's messages with each reply whose questions are on record marked to stay open until
 * they are answered. Every open question is on record, so a reply that is not has none left, or
 * has only just been written: it takes an answer as in any other thread, while it is the latest.
 */
export const keepJobQuestions = (
  timeline: ReadonlyArray<InlineOptionsTimelineMessage>,
  byReply: ReadonlyMap<string, ReadonlyArray<WindowQuestion>>,
): ReadonlyArray<InlineOptionsTimelineMessage> =>
  timeline.map((message) => {
    // Sent for the user from an answer the record has: it is about that question alone.
    if (message.messageId.startsWith(FWAI_JOB_ANSWER_ID)) return { ...message, recorded: true };
    const keptOpen = byReply.get(message.messageId);
    return message.asks === true && keptOpen !== undefined ? { ...message, keptOpen } : message;
  });
