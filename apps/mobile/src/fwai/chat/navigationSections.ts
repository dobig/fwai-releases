import { useAtomValue } from "@effect/atom-react";
import { AsyncResult, type Atom } from "effect/reactivity";

import { voiceModeAvailable } from "../../features/voice-mode/availability";
import { chat } from "../../state/chat";
import { mobilePreferencesAtom } from "../../state/preferences";
import {
  NAVIGATION_TAB_ORDER,
  navigationCustomizationAvailable,
  resolveNavigationTabOrder,
  type AvailablePluginTabs,
  type NavigationTab,
} from "../../features/layout/workspace/navigation-tab-order";
import { fwaiPluginTabIdsAtom } from "../plugins/pluginState";
import { FWAI_MOBILE_TABS_HIDDEN_BY_DEFAULT } from "../../fwaiFeatures";
import { countNavigationSections } from "./chatTab";
import { fwaiCloudConfigured } from "../fwaiCloud";
import { focusTabEnabled } from "../focus/focusAvailability";
import { withFocusPlaced } from "../focus/focusTabs";

function focusOffered(preferences: Atom.Type<typeof mobilePreferencesAtom>): boolean {
  return focusTabEnabled(AsyncResult.isSuccess(preferences) ? preferences.value : undefined);
}

function voiceOffered(preferences: Atom.Type<typeof mobilePreferencesAtom>): boolean {
  return (
    voiceModeAvailable() &&
    AsyncResult.isSuccess(preferences) &&
    preferences.value.voiceModeEnabled === true
  );
}

/** The section count from the values it depends on, for atoms that read them with `get`. */
export function navigationSectionsFrom(
  preferences: Atom.Type<typeof mobilePreferencesAtom>,
  chatEnabled: boolean,
): number {
  return countNavigationSections({
    voiceEnabled: voiceOffered(preferences),
    chatEnabled,
    inboxEnabled: fwaiCloudConfigured(),
    focusEnabled: focusOffered(preferences),
  });
}

/** fwai: the section count, subscribed to Voice and Messages, for components and hooks. */
export function useNavigationSectionCount(): number {
  return navigationSectionsFrom(
    useAtomValue(mobilePreferencesAtom),
    useAtomValue(chat.enabledAtom),
  );
}

/**
 * fwai: upstream lets the tabs be arranged only when more sections exist than a phone's bar holds.
 * Ours always are: Pull requests, Issues and Usage start hidden and are shown from there.
 */
export function fwaiNavigationCustomizable(sections: number): boolean {
  return (
    FWAI_MOBILE_TABS_HIDDEN_BY_DEFAULT.length > 0 || navigationCustomizationAvailable(sections)
  );
}

/**
 * An order saved before Inbox existed gets it right after Messages, where the default order has it,
 * or at the end when the order has no Messages either.
 */
export function withInboxPlaced(saved: readonly unknown[] | undefined) {
  if (!saved?.length || saved.includes("inbox")) return saved;
  const messages = saved.indexOf("messages");
  if (messages < 0) return [...saved, "inbox"];
  return [...saved.slice(0, messages + 1), "inbox", ...saved.slice(messages + 1)];
}

/** Upstream's `resolveWorkspaceTabOrder` with the section count Voice and Messages make. */
export function resolveFwaiWorkspaceTabOrder(
  saved: readonly unknown[] | undefined,
  sections: number,
  availablePluginTabs: AvailablePluginTabs,
): readonly NavigationTab[] {
  return fwaiNavigationCustomizable(sections)
    ? resolveNavigationTabOrder(withFocusPlaced(withInboxPlaced(saved)), availablePluginTabs)
    : [...NAVIGATION_TAB_ORDER, ...availablePluginTabs];
}

/**
 * The tabs Navigation tabs lists: all but Voice, Messages and Focus while their switches are off,
 * and Inbox in a stage without cloud environments.
 */
export function listedNavigationTabs(
  order: ReadonlyArray<NavigationTab>,
  input: {
    readonly voiceOffered: boolean;
    readonly chatEnabled: boolean;
    readonly inboxEnabled?: boolean;
    readonly focusEnabled?: boolean;
  },
): ReadonlyArray<NavigationTab> {
  return order.filter(
    (tab) =>
      (tab !== "voice" || input.voiceOffered) &&
      (tab !== "messages" || input.chatEnabled) &&
      (tab !== "inbox" || input.inboxEnabled !== false) &&
      (tab !== "focus" || input.focusEnabled === true),
  );
}

/** fwai: the tabs Navigation tabs lists, in the saved order. */
export function useListedNavigationTabs(): ReadonlyArray<NavigationTab> {
  const preferences = useAtomValue(mobilePreferencesAtom);
  const chatEnabled = useAtomValue(chat.enabledAtom);
  const saved = AsyncResult.isSuccess(preferences)
    ? preferences.value.navigationTabOrder
    : undefined;
  const sections = navigationSectionsFrom(preferences, chatEnabled);
  const pluginTabs = useAtomValue(fwaiPluginTabIdsAtom);
  return listedNavigationTabs(resolveFwaiWorkspaceTabOrder(saved, sections, pluginTabs), {
    voiceOffered: voiceOffered(preferences),
    chatEnabled,
    inboxEnabled: fwaiCloudConfigured(),
    focusEnabled: focusOffered(preferences),
  });
}

/**
 * The order the Navigation tabs page moves tabs in, by their position in its list: the listed tabs
 * first, so a list position is an order position, then the rest in their order.
 */
export function tabOrderFor(
  sections: number,
  listed: ReadonlyArray<NavigationTab>,
  availablePluginTabs: AvailablePluginTabs,
) {
  return (saved: readonly unknown[] | undefined): readonly NavigationTab[] => {
    const order = resolveFwaiWorkspaceTabOrder(saved, sections, availablePluginTabs);
    return [
      ...order.filter((tab) => listed.includes(tab)),
      ...order.filter((tab) => !listed.includes(tab)),
    ];
  };
}

/** Hiding this tab would leave the bar with none: the last listed tab that is shown. */
export function isLastShownTab(
  listed: ReadonlyArray<NavigationTab>,
  hidden: ReadonlyArray<NavigationTab>,
  tab: NavigationTab,
): boolean {
  const shown = listed.filter((candidate) => !hidden.includes(candidate));
  return shown.length === 1 && shown[0] === tab;
}
