import type { ReactNode } from "react";
import { type NavigationTab } from "./navigation-tab-order";
import { NativeStackScreenOptions } from "../../../native/StackHeader";
import { UsageRouteScreen } from "../../usage/UsageRouteScreen";
import { VoiceModeScreen } from "../../voice-mode/VoiceModeScreen";
import { WorkflowsScreen } from "../../workflows/WorkflowsScreen";
import { FwaiChatTab } from "../../../fwai/chat/FwaiChatTab"; // fwai: chat
import { FwaiInboxTab } from "../../../fwai/inbox/FwaiInboxTab"; // fwai: notification center
import { FwaiFocusTab } from "../../../fwai/focus/FwaiFocusTab"; // fwai: Focus
import type { FwaiPageTab } from "../../../fwai/chat/chatTab"; // fwai: chat, Inbox, Focus
import { isFwaiPluginTab } from "@t3tools/client-runtime/fwai/plugins/tabs"; // fwai: plugins
import { FwaiPluginTab } from "../../../fwai/plugins/FwaiPluginTab"; // fwai: plugins

export function WorkspaceExtraTab(props: {
  readonly tab: Extract<NavigationTab, "usage" | "voice" | "workflows" | FwaiPageTab>; // fwai: chat, Inbox, Focus
  readonly headerTrailing?: ReactNode;
}) {
  return (
    <>
      <NativeStackScreenOptions options={{ headerSearchBarOptions: undefined }} />
      {isFwaiPluginTab(props.tab) ? (
        <FwaiPluginTab tab={props.tab} /> // fwai: plugins
      ) : props.tab === "messages" ? (
        <FwaiChatTab /> // fwai: chat
      ) : props.tab === "inbox" ? (
        <FwaiInboxTab /> // fwai: notification center
      ) : props.tab === "focus" /* fwai: Focus */ ? (
        <FwaiFocusTab /> // fwai: Focus
      ) : props.tab === "voice" ? (
        <VoiceModeScreen />
      ) : props.tab === "workflows" ? (
        <WorkflowsScreen />
      ) : (
        <UsageRouteScreen workspace headerTrailing={props.headerTrailing} />
      )}
    </>
  );
}
