import { RegistryContext, useAtomMount } from "@effect/atom-react";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import type { createThreadVisitTracker } from "@t3tools/client-runtime/state/thread-visits";
import type { EnvironmentId, ScopedThreadRef, ThreadId } from "@t3tools/contracts";
import { useFocusEffect, useNavigation } from "@react-navigation/native";
import { Atom } from "effect/reactivity";
import { useCallback, useContext } from "react";
import { AppState, Keyboard } from "react-native";

import { AgentRequestCards } from "../features/threads/AgentRequestCards";
import { useThreadLinkPeerCount } from "../features/threads/thread-links";
import { FwaiThreadStatusBars } from "./fwaiThreadStatusBars";

export { useIsBotJobsWindow } from "./botJobs/botJobsState";
export { JobThreadQuestions } from "./botJobs/JobQuestions";
export { useThreadEnd } from "./botJobs/windowPlace";
export { AgentRequestCards, FwaiThreadStatusBars as ThreadShareStatusBar };
export { sideChatReplyLanded as jumpLanded } from "./chat/sideChatReply";
export { whileInFront } from "./fwaiThreadVisits";
import { showInFront } from "./fwaiThreadVisits";

/** Set in a thread someone shared with this account, where at most the composer is usable. */
export interface FwaiSharedThread {
  readonly canSendMessages: boolean;
  readonly canAnswerQuestions: boolean;
  readonly canAnswerApprovals: boolean;
}

// A backgrounded app or locked screen is not looking at the open thread.
export const appAttentionAtom = Atom.make((get) => {
  const subscription = AppState.addEventListener("change", (state) =>
    get.setSelf(state === "active"),
  );
  get.addFinalizer(() => subscription.remove());
  return AppState.currentState === "active";
}).pipe(Atom.withLabel("mobile-thread-visit-tracker:app-attention"));

/** Counts the thread as viewed while this screen is in front; see `whileInFront`. */
export function ThreadVisits(props: {
  readonly tracker: ReturnType<typeof createThreadVisitTracker>;
  readonly threadRef: ScopedThreadRef | null;
}) {
  const registry = useContext(RegistryContext);
  const key = props.threadRef === null ? null : threadKey(props.threadRef);
  useAtomMount(props.tracker(props.threadRef));
  useFocusEffect(
    useCallback(() => (key === null ? undefined : showInFront(registry, key)), [key, registry]),
  );
  return null;
}

/** What the thread screen offers in a shared thread; the owner's own permissions otherwise. */
export function fwaiSharedThreadAccess(props: {
  readonly sharedThread?: FwaiSharedThread | null | undefined;
  readonly canOperateThread: boolean;
  readonly canStopThread: boolean;
  readonly onStopThread: () => void;
}) {
  const shared = props.sharedThread ?? null;
  const viewOnly = shared?.canSendMessages === false;
  return {
    shared: shared !== null,
    viewOnly,
    canSendMessages: shared ? shared.canSendMessages : props.canOperateThread,
    canAnswerQuestions: shared ? shared.canAnswerQuestions : props.canOperateThread,
    canAnswerApprovals: shared ? shared.canAnswerApprovals : props.canOperateThread,
    onStopThread: shared && !props.canStopThread ? undefined : props.onStopThread,
    /** Locks the composer of a thread this account may only view. */
    interactionLocked: viewOnly || undefined,
  };
}

/** The floating "linked" pill: how many threads this one is linked with (#21). */
export function useFwaiThreadLinks(environmentId: EnvironmentId, threadId: ThreadId) {
  const navigation = useNavigation();
  const count = useThreadLinkPeerCount(environmentId, threadId);
  return {
    count,
    linked:
      count > 0
        ? {
            count,
            onPress: () => {
              Keyboard.dismiss();
              navigation.navigate("ThreadLinks", { environmentId, threadId });
            },
          }
        : null,
  };
}
