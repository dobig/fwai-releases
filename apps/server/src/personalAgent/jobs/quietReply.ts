// fwai: takes out of what fwai Bot writes in its window what is not for its user, before it is stored:
// the mark for "nothing to say" (`fwaiQuietReply.ts`), whose turn clients leave out and nobody is
// notified of, and the numbers of questions.
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { withoutQuietReply } from "@t3tools/shared/fwaiQuietReply";

import { isAgentWindowThreadId } from "../personalAgentPolicy.ts";
import { jobsLive } from "./jobsLive.ts";

const NUMBER = String.raw`i\d+(?:\.\d+)?`;
const NUMBERED = new RegExp(
  String.raw`[ \t]*[(（\[【]?\s*\x60?\bid:\s*${NUMBER}(?:\s*[,，、]\s*${NUMBER})*\x60?\s*[)）\]】]?`,
  "giu",
);
/** The numbers of questions ("id: i12"), which only the options blocks need. */
export const withoutNumbers = (text: string): string => {
  if (!/\bid:\s*i\d/iu.test(text)) return text;
  let fence: string | null = null;
  return text
    .split("\n")
    .flatMap((line) => {
      const mark = /^\s*(\x60{3,}|~{3,})/u.exec(line)?.[1];
      if (fence !== null) {
        if (mark?.startsWith(fence) === true) fence = null;
        return [line];
      }
      if (mark !== undefined) {
        fence = mark;
        return [line];
      }
      const said = line.replaceAll(NUMBERED, "");
      return said.trim() === "" && line.trim() !== "" ? [] : [said];
    })
    .join("\n");
};
const forUser = (text: string, streaming: boolean) =>
  withoutNumbers(withoutQuietReply(text, streaming));

export const withoutQuietReplies = (
  event: ProviderAdapter.ProviderAdapterEvent,
): ProviderAdapter.ProviderAdapterEvent => {
  if (!jobsLive()) return event;
  if (event.type === "message.updated") {
    const { message } = event;
    if (message.role !== "assistant" || !isAgentWindowThreadId(message.threadId)) return event;
    const text = forUser(message.text, message.streaming);
    return text === message.text ? event : { ...event, message: { ...message, text } };
  }
  if (event.type === "turn_item.updated") {
    const item = event.turnItem;
    if (item.type !== "assistant_message" || !isAgentWindowThreadId(item.threadId)) return event;
    const text = forUser(item.text, item.streaming);
    return text === item.text ? event : { ...event, turnItem: { ...item, text } };
  }
  return event;
};

/**
 * A thread that only runs checks is put away after one that found nothing. The Bot's window is
 * where its user talks to it: a check there leaves it as it was.
 */
export const staysAfterQuietRun = (threadId: string): boolean =>
  jobsLive() && isAgentWindowThreadId(threadId);
