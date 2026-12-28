// fwai: what the agent's figure shows and says while it has something for the user.
import { useAtomMount, useAtomSet, useAtomValue } from "@effect/atom-react";
import { AGENT_ARRIVAL_MS } from "@t3tools/client-runtime/fwai/agent-unread-mark";
import { FWAI_BOT_NAME } from "@t3tools/contracts";
import { useGT } from "gt-react-native";
import { useEffect, useState } from "react";

import { agentUnread } from "../../state/personalAgent";

export interface AgentUnreadSign {
  /** A reply the user has not seen, or a request that waits for them. */
  readonly lit: boolean;
  /** What is arriving now, a new number for each; 0 once it has been shown. */
  readonly arriving: number;
}

/** Follows the agent while its figure is not there, so that what comes meanwhile is news. */
export const useFollowAgentUnread = () => useAtomMount(agentUnread.unreadAtom);

/** While what comes is `seen` where it comes, such as in the open conversation, it is no news later. */
export function useAgentArrivalsSeen(seen: boolean): void {
  const arriving = useAtomValue(agentUnread.arrivingAtom);
  const setShown = useAtomSet(agentUnread.shownArrivalAtom);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tells the figure, which is not here now, not to play it when it is back
  useEffect(() => {
    if (seen && arriving > 0) setShown(arriving);
  }, [arriving, seen, setShown]);
}

/** `onArrival` runs once for each message or request that comes. */
export function useAgentUnreadSign(onArrival: () => void): AgentUnreadSign {
  const { unread, waiting } = useAtomValue(agentUnread.unreadAtom);
  const arriving = useAtomValue(agentUnread.arrivingAtom);
  const setShown = useAtomSet(agentUnread.shownArrivalAtom);
  const [announced, setAnnounced] = useState(0);
  if (arriving > announced) {
    setAnnounced(arriving);
    onArrival();
  }
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a timer: an arrival is over once its motion has played
  useEffect(() => {
    if (arriving === 0) return;
    const timer = setTimeout(() => setShown(arriving), AGENT_ARRIVAL_MS);
    return () => clearTimeout(timer);
  }, [arriving, setShown]);
  return { lit: unread || waiting > 0, arriving };
}

/** The figure's name, with what it has for the user. */
export function useAgentFigureName(): string {
  const gt = useGT();
  const { unread, waiting } = useAtomValue(agentUnread.unreadAtom);
  if (waiting === 0) {
    return unread ? gt`${{ name: FWAI_BOT_NAME }}, new message` : FWAI_BOT_NAME;
  }
  return unread
    ? gt`${{ name: FWAI_BOT_NAME }}, new message, ${{ count: waiting }} waiting for you`
    : gt`${{ name: FWAI_BOT_NAME }}, ${{ count: waiting }} waiting for you`;
}
