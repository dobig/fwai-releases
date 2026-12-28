import { CHAT_COPY } from "@t3tools/client-runtime/state/chat"; // fwai: chat
import { BASE_NAVIGATION_SECTIONS } from "../../../fwai/chat/navigationSectionCount"; // fwai: chat
import { FWAI_INBOX_TAB_LABEL } from "../../../fwai/inbox/inboxCopy"; // fwai: notification center
import { FWAI_FOCUS_TAB_LABEL } from "../../../fwai/focus/focusCopy"; // fwai: Focus
import type { FwaiPluginTabId } from "@t3tools/client-runtime/fwai/plugins/tabs"; // fwai: plugins
import { msg, type Msg } from "gt-react-native";

/** `voice` is hidden unless voice mode is offered (iOS, and the relay has it). */
export const NAVIGATION_TAB_ORDER = [
  "threads",
  "focus", // fwai: Focus, hidden unless Labs turns it on in dev and Preview builds
  "messages", // fwai: chat, hidden unless messages and group chats are on
  "inbox", // fwai: notification center
  "pullRequests",
  "issues",
  "usage",
  "voice",
] as const;
/** Built, but left out of the tab bar while workflows are a soft launch on web. */
type UnlistedTab = "workflows";
export type BuiltinNavigationTab = (typeof NAVIGATION_TAB_ORDER)[number] | UnlistedTab; // fwai: plugins
/** fwai: plugin tabs come and go with the plugins of the account's environments. */
export type NavigationTab = BuiltinNavigationTab | FwaiPluginTabId;
/** fwai: the plugin tabs that exist now, in their default order; every resolver needs them. */
export type AvailablePluginTabs = readonly FwaiPluginTabId[];

const SHARED_SLOT_TABS = ["pullRequests", "issues"] as const;
export type SharedSlotTab = (typeof SHARED_SLOT_TABS)[number];

export function isSharedSlotTab(value: unknown): value is SharedSlotTab {
  return SHARED_SLOT_TABS.some((tab) => tab === value);
}

/**
 * Pull requests and issues share one slot in the tab bar. The open one holds it, or else the one
 * opened last; this returns the other, which the bar leaves out.
 */
export function sharedSlotAbsentee(
  selected: NavigationTab,
  last: unknown,
  hidden: readonly unknown[] = [],
): SharedSlotTab {
  let holder = isSharedSlotTab(selected) ? selected : last === "issues" ? last : "pullRequests";
  if (hidden.includes(holder)) holder = holder === "issues" ? "pullRequests" : "issues";
  return holder === "issues" ? "pullRequests" : "issues";
}

export function effectiveHiddenNavigationTabs(
  saved: readonly unknown[] | undefined,
  selected: NavigationTab,
  last: unknown,
  availablePluginTabs: AvailablePluginTabs, // fwai: plugins
) {
  const hidden = resolveHiddenNavigationTabs(saved, availablePluginTabs);
  return [...hidden, sharedSlotAbsentee(selected, last, hidden)];
}

export function navigationCustomizationAvailable(
  registeredSections: number = BASE_NAVIGATION_SECTIONS, // fwai: Voice, Messages: useNavigationSectionCount
) {
  return registeredSections > 4;
}

export const NAVIGATION_TAB_LABELS: Readonly<Record<BuiltinNavigationTab, string | Msg>> = {
  threads: msg({ context: "navigation tab, list of chat threads" })`Threads`,
  pullRequests: msg({ context: "navigation tab, pull requests" })`Pulls`,
  issues: msg({ context: "navigation tab, issues from an issue tracker" })`Issues`,
  workflows: msg({ context: "navigation tab, durable workflow runs" })`Workflows`,
  usage: msg({ context: "navigation tab, provider usage limits" })`Usage`,
  voice: msg({ context: "navigation tab, voice mode" })`Voice`, // fwai:
  messages: CHAT_COPY.messagesTab, // fwai: chat
  inbox: FWAI_INBOX_TAB_LABEL, // fwai: notification center
  focus: FWAI_FOCUS_TAB_LABEL, // fwai: Focus
};

function isNavigationTab(
  value: unknown,
  availablePluginTabs: AvailablePluginTabs, // fwai: plugins
): value is NavigationTab {
  return (
    NAVIGATION_TAB_ORDER.some((tab) => tab === value) ||
    availablePluginTabs.some((tab) => tab === value) // fwai: plugins
  );
}

/** Complete older preferences without losing their order or retaining removed sections. */
export function resolveNavigationTabOrder(
  saved: readonly unknown[] | undefined,
  availablePluginTabs: AvailablePluginTabs, // fwai: plugins, appended until the user moves them
): readonly NavigationTab[] {
  if (!saved?.length)
    return availablePluginTabs.length === 0
      ? NAVIGATION_TAB_ORDER
      : [...NAVIGATION_TAB_ORDER, ...availablePluginTabs]; // fwai: plugins
  return [
    ...new Set([
      ...saved.filter((tab) => isNavigationTab(tab, availablePluginTabs)),
      ...NAVIGATION_TAB_ORDER,
      ...availablePluginTabs, // fwai: plugins
    ]),
  ];
}

export function moveNavigationTab(
  saved: readonly unknown[] | undefined,
  tab: NavigationTab,
  position: number,
  availablePluginTabs: AvailablePluginTabs, // fwai: plugins
): readonly NavigationTab[] {
  const order = [...resolveNavigationTabOrder(saved, availablePluginTabs)];
  const from = order.indexOf(tab);
  const to = Math.max(0, Math.min(order.length - 1, position));
  order.splice(from, 1);
  order.splice(to, 0, tab);
  return order;
}

export function resolveHiddenNavigationTabs(
  saved: readonly unknown[] | undefined,
  availablePluginTabs: AvailablePluginTabs, // fwai: plugins
): readonly NavigationTab[] {
  return [...new Set(saved?.filter((tab) => isNavigationTab(tab, availablePluginTabs)) ?? [])];
}

export function toggleNavigationTabVisibility(
  saved: readonly unknown[] | undefined,
  tab: NavigationTab,
  availablePluginTabs: AvailablePluginTabs, // fwai: plugins
) {
  const hidden = resolveHiddenNavigationTabs(saved, availablePluginTabs);
  return hidden.includes(tab) ? hidden.filter((candidate) => candidate !== tab) : [...hidden, tab];
}

export function enabledNavigationTabs(
  saved: readonly unknown[] | undefined,
  hidden: readonly unknown[] | undefined,
  availablePluginTabs: AvailablePluginTabs, // fwai: plugins
) {
  const excluded = resolveHiddenNavigationTabs(hidden, availablePluginTabs);
  return resolveNavigationTabOrder(saved, availablePluginTabs).filter(
    (tab) => !excluded.includes(tab),
  );
}

export function visibleNavigationTabs(
  saved: readonly unknown[] | undefined,
  hidden: readonly unknown[] | undefined,
  availablePluginTabs: AvailablePluginTabs, // fwai: plugins
  capacity = 4,
) {
  return enabledNavigationTabs(saved, hidden, availablePluginTabs).slice(0, capacity);
}

export function overflowNavigationTabs(
  saved: readonly unknown[] | undefined,
  hidden: readonly unknown[] | undefined,
  availablePluginTabs: AvailablePluginTabs, // fwai: plugins
) {
  return enabledNavigationTabs(saved, hidden, availablePluginTabs).slice(4);
}

export function selectedNavigationTab(
  saved: readonly unknown[] | undefined,
  selected: NavigationTab,
  settingsOpen: boolean,
  hidden: readonly unknown[] | undefined,
  availablePluginTabs: AvailablePluginTabs, // fwai: plugins
  capacity = 4,
): NavigationTab | "settings" {
  return settingsOpen ||
    !visibleNavigationTabs(saved, hidden, availablePluginTabs, capacity).includes(selected)
    ? "settings"
    : selected;
}

export function resolveSelectedNavigationTab(
  saved: readonly unknown[] | undefined,
  hidden: readonly unknown[] | undefined,
  selected: NavigationTab,
  availablePluginTabs: AvailablePluginTabs, // fwai: plugins
) {
  const enabled = enabledNavigationTabs(saved, hidden, availablePluginTabs);
  return enabled.includes(selected) ? selected : enabled[0];
}
