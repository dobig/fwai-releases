import type { ScopedThreadRef } from "@t3tools/contracts";
import { View } from "react-native";

import {
  FwaiChildThreadConfirmCards,
  FwaiThreadConfirmCards,
} from "./confirmCards/FwaiConfirmCards";
import { FwaiLocalExecApprovals } from "./localExec/FwaiLocalExecApprovals";
import { ThreadShareStatusBar } from "../features/sharing/ThreadShareStatusBar";
import { BotJobsBar } from "./botJobs/BotJobsBar";
import { ChatBotThreadBar } from "./chat/chatBotThread";
import { FwaiLocalTargetBar } from "./localTarget/FwaiLocalTargetBar";
import { FwaiPluginReviewCards } from "./plugins/FwaiPluginReviewCards";
import { tourSpot } from "./guides/tourSpots";
import { statusBarsHeight } from "./statusBarsHeight";

/**
 * Above the thread composer: what of fwai Bot's jobs waits, local commands and confirm cards waiting for approval (its child
 * threads' cards too), plugins its agent submitted for review, its sharing, the group it works for as an AI, and in a cloud environment
 * the computer that runs its local commands.
 */
export function FwaiThreadStatusBars(props: { readonly threadRef: ScopedThreadRef | null }) {
  return (
    <View
      ref={tourSpot("composer")}
      collapsable={false}
      onLayout={({ nativeEvent }) => {
        statusBarsHeight.value = nativeEvent.layout.height;
      }}
    >
      <BotJobsBar threadRef={props.threadRef} />
      <FwaiLocalExecApprovals threadRef={props.threadRef} />
      <FwaiThreadConfirmCards threadRef={props.threadRef} />
      <FwaiChildThreadConfirmCards threadRef={props.threadRef} />
      <FwaiPluginReviewCards threadRef={props.threadRef} />
      <ThreadShareStatusBar threadRef={props.threadRef} />
      <ChatBotThreadBar threadRef={props.threadRef} />
      <FwaiLocalTargetBar threadRef={props.threadRef} />
    </View>
  );
}
