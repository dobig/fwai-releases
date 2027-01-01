// fwai: fwai Bot's window as its tour sees it on the phone: whether it is on screen, and what really
// happens in it.
import { useAtomValue } from "@effect/atom-react";
import { createAgentWindowNewsAtom } from "@t3tools/client-runtime/fwai/guides/agentWindowNews";
import type { EnvironmentId, ScopedThreadRef, ThreadId } from "@t3tools/contracts";

import {
  agentWork,
  agentWorkApprovalsAtom,
  personalAgentChildQuestionsAtom,
} from "../../state/personalAgent";
import { environmentThreadDetails, environmentThreadShells } from "../../state/threads";
import { useIsBotJobsWindow } from "../botJobs/botJobsState";
import { botWindow } from "../botJobs/botWindowState";
import { jobAsks } from "../botJobs/taskAsksState";

const newsAtom = createAgentWindowNewsAtom({
  threadShellAtom: (ref) => environmentThreadShells.threadShellAtom(ref),
  threadStatusAtom: (ref) => environmentThreadDetails.statusAtom(ref),
  jobAsksAtom: (ref) => jobAsks.placedAtom(ref),
  cardsAtoms: [personalAgentChildQuestionsAtom, agentWorkApprovalsAtom, agentWork.cardsAtom],
  rowsAtom: (ref) => botWindow.shownRowsAtom(ref),
});
export const useAgentWindowNews = (ref: ScopedThreadRef | null) => useAtomValue(newsAtom(ref));

export interface PhoneRoute {
  readonly name: string;
  readonly params?: object | undefined;
}

/** The thread a page shows; the workbench's sheets lie over the page they were opened from. */
export function threadOfRoute(route: PhoneRoute | undefined): ScopedThreadRef | null {
  if (route?.name !== "Thread") return null;
  const { environmentId, threadId } = (route.params ?? {}) as Record<string, unknown>;
  const one = (value: unknown) => (Array.isArray(value) ? value[0] : value);
  const ids = { environmentId: one(environmentId), threadId: one(threadId) };
  return typeof ids.environmentId === "string" && typeof ids.threadId === "string"
    ? { environmentId: ids.environmentId as EnvironmentId, threadId: ids.threadId as ThreadId }
    : null;
}

/** The window, while it is the page on screen; only where its Bot keeps jobs. */
export function useAgentWindowHere(route: PhoneRoute | undefined): ScopedThreadRef | null {
  const ref = threadOfRoute(route);
  return useIsBotJobsWindow(ref) ? ref : null;
}
