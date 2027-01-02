// fwai: fwai Bot's window as its tour sees it: whether it is on screen, and what really happens in
// it, for which the tour makes way.
import { useAtomValue } from "@effect/atom-react";
import { createAgentWindowNewsAtom } from "@t3tools/client-runtime/fwai/guides/agentWindowNews";
import type { EnvironmentId, ScopedThreadRef, ThreadId } from "@t3tools/contracts";
import { useParams } from "@tanstack/react-router";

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

/** The window, while it is the page; only where its Bot keeps jobs. */
export function useAgentWindowHere(): ScopedThreadRef | null {
  const { environmentId, threadId } = useParams({
    strict: false,
    select: (params: Record<string, unknown>) => ({
      environmentId: (params.environmentId ?? "") as EnvironmentId,
      threadId: (params.threadId ?? "") as ThreadId,
    }),
  });
  const ref = { environmentId, threadId };
  return useIsBotJobsWindow(threadId === "" ? null : ref) ? ref : null;
}
