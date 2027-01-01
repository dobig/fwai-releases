// fwai: whether fwai Bot's jobs run on this server. Texts, hooks and gates outside the jobs' own
// layer ask it on each use, so closed they leave everything as it was before jobs existed.
import type { OrchestrationV2TurnItem } from "@t3tools/contracts";

import { isAgentWindowThreadId } from "../personalAgentPolicy.ts";

let live = 0;

/** Set while the jobs' watcher runs; the returned function takes it away again. */
export const jobsGoLive = () => {
  live += 1;
  return () => {
    live -= 1;
  };
};

export const jobsLive = () => live > 0;

/**
 * Clients get every word the Bot says in its window. Which of them a turn folds is up to them: a
 * question with options stays in view, and planning a page reads no more than 400 characters.
 */
export const staysInBotWindow = (threadId: string) => jobsLive() && isAgentWindowThreadId(threadId);

/** A message in its window that no person wrote, such as a schedule's prompt: clients leave it out. */
export const hiddenInBotWindow = (threadId: string, item: OrchestrationV2TurnItem) =>
  item.type === "user_message" &&
  item.context?.guest === undefined &&
  (item.scheduledTaskId !== undefined ||
    item.createdBy === "agent" ||
    item.linkedSender !== undefined ||
    item.idleCompaction !== undefined) &&
  staysInBotWindow(threadId);
