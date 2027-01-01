import { createNativeStackScreen } from "@react-navigation/native-stack";
import { msg } from "gt-react-native";
import { Platform } from "react-native";
import { initialWindowMetrics } from "react-native-safe-area-context";

import { pageRoute, sheetRoute } from "../features/layout/route-options";
import { DeleteAccountScreen } from "./account/DeleteAccountScreen";
import { BotJobSheet } from "./botJobs/BotJobSheet";
import { BotJobsSheet } from "./botJobs/BotJobsSheet";
import { ChatAddBotSheet } from "./chat/ChatAddBotSheet";
import { ChatBotCapSheet } from "./chat/ChatBotCapSheet";
import { ChatBotModelPickerSheet } from "./chat/ChatBotModel";
import { ChatBotSettingsSheet } from "./chat/ChatBotSettingsSheet";
import { ChatAddContactSheet, ChatContactRequestSheet } from "./chat/ChatContactRequestSheets";
import { ChatContactsScreen } from "./chat/ChatContactsScreen";
import { ChatConversationScreen } from "./chat/ChatConversationScreen";
import { ChatGroupInfoScreen } from "./chat/ChatGroupInfoScreen";
import { ChatGroupLinkSheet } from "./chat/ChatGroupLinkSheet";
import { ChatInvitationPreviewSheet } from "./chat/ChatInvitationPreviewSheet";
import { ChatInviteContactsSheet } from "./chat/ChatInviteContactsSheet";
import { ChatInviteRouteScreen } from "./chat/ChatInviteRouteScreen";
import { ChatScheduleHistorySheet } from "./chat/ChatScheduleHistorySheet";
import { ChatSearchSheet } from "./chat/ChatSearchSheet";
import { FwaiEnvironmentRenameRouteScreen } from "./fwaiEnvironmentRename";
import { ProviderInstanceSheet } from "./providers/ProviderInstanceSheet";
import { ThreadInviteRouteScreen } from "../features/threads/ThreadInviteRouteScreen";
import { ThreadLinkPickerSheet } from "../features/threads/ThreadLinkPickerSheet";
import { ThreadLinksSheet } from "../features/threads/ThreadLinksSheet";
import { ThreadCopySheet } from "./threadCopy/ThreadCopySheet";
import { FwaiPullsAndIssuesSettingsPage } from "./inbox/FwaiSettingsTabs";
import { FwaiPluginReviewSheet } from "./plugins/FwaiPluginReviewSheet";
import { FwaiPluginsSettingsPage } from "./plugins/FwaiPluginsSettingsPage";

function modelPickerDetent() {
  if (Platform.OS !== "ios" || Platform.isPad || !initialWindowMetrics) return 0.8;
  const { frame, insets } = initialWindowMetrics;
  const height = frame.height - insets.top - insets.bottom;
  return height <= 620 ? "full" : Math.max(0.8, 620 / height);
}

/** Settings pages of fwai's own, after upstream's (`FWAI_SETTINGS_PAGE_TARGETS`). */
export const FWAI_SETTINGS_PAGE_SCREENS = {
  /** Pull requests and Issues left the tab bar for this page. */
  SettingsFwaiPullsAndIssues: createNativeStackScreen({
    screen: FwaiPullsAndIssuesSettingsPage,
    linking: "settings/pull-requests-and-issues",
    options: pageRoute({ itemStyle: "standard" }),
  }),
  /** Plugins the environments already have: review, on and off, uninstall. */
  SettingsFwaiPlugins: createNativeStackScreen({
    screen: FwaiPluginsSettingsPage,
    linking: "settings/plugins",
    options: pageRoute({ itemStyle: "standard" }),
  }),
};

export const FWAI_SETTINGS_PAGE_TITLES = {
  SettingsFwaiPullsAndIssues: msg("Pull requests and issues"),
  SettingsFwaiPlugins: msg("Plugins"),
};

/**
 * Thread invite links, chat invite links, chat pages and Settings > an environment's rename
 * page, after the thread page.
 */
export const FWAI_THREAD_PAGE_SCREENS = {
  ChatContacts: createNativeStackScreen({
    screen: ChatContactsScreen,
    linking: "chat/contacts",
    options: pageRoute(),
  }),
  ChatConversation: createNativeStackScreen({
    screen: ChatConversationScreen,
    linking: "chat/:conversationId",
    options: pageRoute(),
  }),
  ChatGroupInfo: createNativeStackScreen({
    screen: ChatGroupInfoScreen,
    options: pageRoute(),
  }),
  ChatInvite: createNativeStackScreen({
    screen: ChatInviteRouteScreen,
    linking: "chat/invite/:token",
    options: pageRoute(),
  }),
  ThreadInvite: createNativeStackScreen({
    screen: ThreadInviteRouteScreen,
    linking: "invite/:token",
    options: pageRoute(),
  }),
  SettingsEnvironmentRename: createNativeStackScreen({
    screen: FwaiEnvironmentRenameRouteScreen,
    options: pageRoute({ itemStyle: "standard" }),
  }),
};

/**
 * A thread's link groups, its "Link with…" picker and "Copy to another environment…", the group chat sheets, Settings >
 * Providers' add/edit provider instance sheet, Settings > fwai account's account deletion and a plugin's
 * review, after the agents sheet.
 */
export const FWAI_THREAD_SHEET_SCREENS = {
  // fwai Bot's jobs, from its window's bar, and one of them.
  BotJobs: createNativeStackScreen({
    screen: BotJobsSheet,
    options: sheetRoute({ detent: 0.85, androidMaxDetent: 0.95, itemStyle: "editor" }),
  }),
  BotJob: createNativeStackScreen({
    screen: BotJobSheet,
    // One height on Android: its answers bar is at the bottom, which a lower detent would cut off.
    options: sheetRoute({ detent: 0.92, androidMaxDetent: 0.92, itemStyle: "editor" }),
  }),
  ThreadLinks: createNativeStackScreen({
    screen: ThreadLinksSheet,
    options: sheetRoute({ detent: 0.55, androidMaxDetent: 0.95 }),
  }),
  ThreadLinkPicker: createNativeStackScreen({
    screen: ThreadLinkPickerSheet,
    options: sheetRoute({ detent: 0.95 }),
  }),
  ThreadCopy: createNativeStackScreen({
    screen: ThreadCopySheet,
    options: sheetRoute({ detent: 0.75, androidMaxDetent: 0.95 }),
  }),
  ChatInviteContacts: createNativeStackScreen({
    screen: ChatInviteContactsSheet,
    options: sheetRoute({ detent: 0.75, androidMaxDetent: 0.95 }),
  }),
  ChatGroupLink: createNativeStackScreen({
    screen: ChatGroupLinkSheet,
    options: sheetRoute({ detent: 0.75, androidMaxDetent: 0.95 }),
  }),
  ChatBotCap: createNativeStackScreen({
    screen: ChatBotCapSheet,
    options: sheetRoute({ detent: 0.75, androidMaxDetent: 0.95 }),
  }),
  ChatInvitationPreview: createNativeStackScreen({
    screen: ChatInvitationPreviewSheet,
    // A group invitation's push notification opens it.
    linking: "chat/invitations/:invitationId",
    options: sheetRoute({ detent: 0.65, androidMaxDetent: 0.95 }),
  }),
  ChatAddContact: createNativeStackScreen({
    screen: ChatAddContactSheet,
    options: sheetRoute({ detent: 0.55, androidMaxDetent: 0.95 }),
  }),
  ChatContactRequest: createNativeStackScreen({
    screen: ChatContactRequestSheet,
    // A contact request's push notification opens it.
    linking: "chat/contact-requests/:requestId",
    options: sheetRoute({ detent: 0.45, androidMaxDetent: 0.95 }),
  }),
  ChatSearch: createNativeStackScreen({
    screen: ChatSearchSheet,
    options: sheetRoute({ detent: 0.95 }),
  }),
  ChatScheduleHistory: createNativeStackScreen({
    screen: ChatScheduleHistorySheet,
    options: sheetRoute({ detent: 0.95 }),
  }),
  ChatAddBot: createNativeStackScreen({
    screen: ChatAddBotSheet,
    options: sheetRoute({ detent: 0.95 }),
  }),
  ChatBotSettings: createNativeStackScreen({
    screen: ChatBotSettingsSheet,
    options: sheetRoute({ detent: 0.85, androidMaxDetent: 0.95 }),
  }),
  // As the thread model sheet opens: at least 620pt for the list and its options.
  ChatBotModelPicker: createNativeStackScreen({
    screen: ChatBotModelPickerSheet,
    options: {
      ...sheetRoute({
        detent: modelPickerDetent(),
        header: "none",
        android: "card",
        spansRail: true,
      }),
      sheetExpandsWhenScrolledToEdge: false,
    },
  }),
  ProviderInstance: createNativeStackScreen({
    screen: ProviderInstanceSheet,
    options: sheetRoute({ detent: 0.95 }),
  }),
  FwaiDeleteAccount: createNativeStackScreen({
    screen: DeleteAccountScreen,
    options: sheetRoute({ detent: 0.75, androidMaxDetent: 0.95 }),
  }),
  FwaiPluginReview: createNativeStackScreen({
    screen: FwaiPluginReviewSheet,
    options: sheetRoute({ detent: "full" }),
  }),
};

export { FwaiAccountRouteScreen } from "./account/FwaiAccountRouteScreen";
