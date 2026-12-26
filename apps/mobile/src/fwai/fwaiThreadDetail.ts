import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { useNavigation } from "@react-navigation/native";
import { Atom } from "effect/reactivity";
import { AppState, Keyboard } from "react-native";

import { AgentRequestCards } from "../features/threads/AgentRequestSections";
import { useThreadLinkPeerCount } from "../features/threads/thread-links";
import { FwaiThreadStatusBars } from "./fwaiThreadStatusBars";

export { AgentRequestCards, FwaiThreadStatusBars as ThreadShareStatusBar };
export { sideChatReplyLanded as jumpLanded } from "./chat/sideChatReply";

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
