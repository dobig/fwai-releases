import type { ScopedThreadRef } from "@t3tools/contracts";

import {
  FwaiChildThreadConfirmCards,
  FwaiThreadConfirmCards,
} from "./confirmCards/FwaiConfirmCards";
import { FwaiLocalExecApprovals } from "./localExec/FwaiLocalExecApprovals";
import { ThreadShareStatusBar } from "../features/sharing/ThreadShareStatusBar";
import { ChatBotThreadBar } from "./chat/chatBotThread";
import { FwaiLocalTargetBar } from "./localTarget/FwaiLocalTargetBar";
import { FwaiPluginReviewCards } from "./plugins/FwaiPluginReviewCards";

/**
 * Above the thread composer: local commands and confirm cards waiting for approval (its child
 * threads' cards too), plugins its agent submitted for review, its sharing, the group it works for as an AI, and in a cloud environment
 * the computer that runs its local commands.
 */
export function FwaiThreadStatusBars(props: { readonly threadRef: ScopedThreadRef | null }) {
  return (
    <>
      <FwaiLocalExecApprovals threadRef={props.threadRef} />
      <FwaiThreadConfirmCards threadRef={props.threadRef} />
      <FwaiChildThreadConfirmCards threadRef={props.threadRef} />
      <FwaiPluginReviewCards threadRef={props.threadRef} />
      <ThreadShareStatusBar threadRef={props.threadRef} />
      <ChatBotThreadBar threadRef={props.threadRef} />
      <FwaiLocalTargetBar threadRef={props.threadRef} />
    </>
  );
}
