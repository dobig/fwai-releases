import { useAtomValue } from "@effect/atom-react";
import { msg } from "gt-react-native";
import { AsyncResult } from "effect/reactivity";
import { Platform } from "react-native";
import {
  NAVIGATION_TAB_LABELS,
  effectiveHiddenNavigationTabs,
  enabledNavigationTabs,
  type BuiltinNavigationTab,
} from "./navigation-tab-order";
import { useFwaiPluginTabIds } from "../../../fwai/plugins/pluginState"; // fwai: plugins
import type { AppSymbolName } from "../../../components/ui/AppSymbol";
import { mobilePreferencesAtom } from "../../../state/preferences";
import { withVoiceTabHidden } from "../../voice-mode/voiceTabVisibility";
import { fwaiHiddenByHand, withFwaiTabsHidden } from "../../../fwai/inbox/inboxTabs"; // fwai: chat, Inbox
import { fwaiInboxOfferedAtom } from "../../../fwai/confirmCards/confirmCardsState"; // fwai: Inbox
import { focusTabEnabled } from "../../../fwai/focus/focusAvailability"; // fwai: Focus
import { chat } from "../../../state/chat"; // fwai: chat
import * as FwaiNavigation from "../../../fwai/chat/navigationSections"; // fwai: chat
import { PullRequestGlyph } from "../../pull-requests/pullRequestGlyphs";
import { useWorkspaceTabsSelector } from "./WorkspaceTabsContext";

export const WORKSPACE_TAB_LABELS = {
  ...NAVIGATION_TAB_LABELS,
  ...(Platform.OS === "ios"
    ? {
        threads: msg({ context: "navigation tab, list of chat threads" })`Chats`,
        pullRequests: msg({ context: "navigation tab, pull requests" })`PRs`,
      }
    : {}),
};

export const NAVIGATION_TAB_ICONS = {
  threads: "text.bubble",
  pullRequests: PullRequestGlyph.pullRequest,
  issues: "git.issue",
  workflows: "point.3.connected.trianglepath.dotted",
  usage: "chart.bar.xaxis",
  voice: "mic",
  messages: "bubble.left.and.bubble.right", // fwai: chat
  inbox: "tray", // fwai: notification center
  focus: "target", // fwai: Focus
} as const satisfies Readonly<Record<BuiltinNavigationTab, AppSymbolName>>;

export function useNavigationTabOrder() {
  const preferences = useAtomValue(mobilePreferencesAtom);
  const saved = AsyncResult.isSuccess(preferences)
    ? preferences.value.navigationTabOrder
    : undefined;
  const sections = FwaiNavigation.useNavigationSectionCount(); // fwai: chat
  const pluginTabs = useFwaiPluginTabIds(); // fwai: plugins
  return FwaiNavigation.resolveFwaiWorkspaceTabOrder(saved, sections, pluginTabs); // fwai: chat
}

export function useHiddenNavigationTabs() {
  const preferences = useAtomValue(mobilePreferencesAtom);
  const selected = useWorkspaceTabsSelector((state) => state.selectedTab) ?? "threads";
  const saved = AsyncResult.isSuccess(preferences) ? preferences.value : undefined;
  const chatEnabled = useAtomValue(chat.enabledAtom); // fwai: chat
  const pluginTabs = useFwaiPluginTabIds(); // fwai: plugins
  return effectiveHiddenNavigationTabs(
    withFwaiTabsHidden(
      withVoiceTabHidden(
        fwaiHiddenByHand(saved, pluginTabs), // fwai: Pull requests, Issues and Usage hidden by default
        saved?.voiceModeEnabled,
      ), // fwai: voice tab
      chatEnabled,
      useAtomValue(fwaiInboxOfferedAtom), // fwai: Inbox
      focusTabEnabled(saved), // fwai: Focus
    ), // fwai: chat
    selected,
    saved?.sharedSlotTab,
    pluginTabs, // fwai: plugins
  );
}

export function useEnabledNavigationTabs() {
  const order = useNavigationTabOrder();
  const hidden = useHiddenNavigationTabs();
  return enabledNavigationTabs(order, hidden, useFwaiPluginTabIds()); // fwai: plugins
}
