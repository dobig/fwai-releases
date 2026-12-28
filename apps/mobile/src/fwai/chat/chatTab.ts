import { type FwaiPluginTabId, isFwaiPluginTab } from "@t3tools/client-runtime/fwai/plugins/tabs";
import type { NavigationTab } from "../../features/layout/workspace/navigation-tab-order";
import { BASE_NAVIGATION_SECTIONS } from "./navigationSectionCount";

/** fwai: the Messages tab shows only while messages and group chats are on. */
export function withChatTabHidden(
  hidden: ReadonlyArray<NavigationTab>,
  chatEnabled: boolean,
): ReadonlyArray<NavigationTab> {
  return chatEnabled || hidden.includes("messages") ? hidden : [...hidden, "messages"];
}

export type FwaiPageTab = "messages" | "inbox" | "focus" | FwaiPluginTabId;

/** fwai: tabs that are one page with no list search, beside upstream's usage and workflows. */
export function isFwaiPageTab(tab: string): tab is FwaiPageTab {
  return tab === "messages" || tab === "inbox" || tab === "focus" || isFwaiPluginTab(tab);
}

/**
 * fwai: the sections the tab bar can hold besides Settings: upstream's Threads, the shared pull
 * request and issue slot, and Usage, with Inbox, and Voice and Messages while they are on.
 */
export function countNavigationSections(input: {
  readonly voiceEnabled: boolean;
  readonly chatEnabled: boolean;
  readonly inboxEnabled?: boolean;
  readonly focusEnabled?: boolean;
}): number {
  return (
    BASE_NAVIGATION_SECTIONS -
    (input.inboxEnabled === false ? 1 : 0) +
    (input.focusEnabled === true ? 1 : 0) +
    (input.voiceEnabled ? 1 : 0) +
    (input.chatEnabled ? 1 : 0)
  );
}
