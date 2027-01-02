// fwai: the plugins of the account's own environments, as the phone shows them. The phone views
// them, and reviews, turns on and off and uninstalls the ones its environments already have; it
// never installs from a file or a URL. A shared environment's plugins are its owner's, so they are
// never subscribed to, kept or shown here.
import { useAtomValue } from "@effect/atom-react";
import { isSharedEnvironmentEntry } from "@t3tools/client-runtime/connection";
import {
  createFwaiPluginAtoms,
  FWAI_PLUGIN_LIST_INPUT,
} from "@t3tools/client-runtime/fwai/plugins/pluginAtoms";
import type { FwaiPluginTabId } from "@t3tools/client-runtime/fwai/plugins/tabs";
import type { EnvironmentId, FwaiPluginSummary } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/reactivity";
import { Platform } from "react-native";

import { environmentCatalog } from "../../connection/catalog";
import { connectionAtomRuntime } from "../../connection/runtime";
import { appAtomRegistry } from "../../state/atom-registry";
import { mobilePreferencesAtom } from "../../state/preferences";
import { connectedEnvironmentIdsAtom, environmentPresentations } from "../../state/presentation";
import { environmentSession } from "../../state/session";
import { expoViewConfigOf, fwaiNativePluginTabsSupported } from "./fwaiNativePluginTabs";
import {
  type FwaiPluginTab,
  type FwaiPluginTabCache,
  type FwaiPluginTabEntry,
  fwaiLivePluginTabEntries,
  fwaiLivePlugins,
  fwaiPluginTabsOf,
  mergeFwaiPluginTabs,
  sameFwaiPluginTabs,
} from "./pluginTabsModel";

export const fwaiPlugins = createFwaiPluginAtoms(connectionAtomRuntime, {
  readPreparedConnection: (environmentId) =>
    Option.getOrNull(
      appAtomRegistry.get(environmentSession.preparedConnectionValueAtom(environmentId)),
    ),
});

/** The account's own paired environments; null until the environment list has loaded. */
export const ownEnvironmentIdsAtom = Atom.make((get): ReadonlySet<string> | null => {
  const catalog = get(environmentCatalog.catalogValueAtom);
  if (!catalog.isReady) return null;
  const ids = new Set<string>();
  for (const [environmentId, entry] of catalog.entries) {
    if (!isSharedEnvironmentEntry(entry)) ids.add(environmentId);
  }
  const previous = Option.getOrNull(get.self<ReadonlySet<string> | null>());
  return previous !== null && previous.size === ids.size && [...ids].every((id) => previous.has(id))
    ? previous
    : ids;
}).pipe(Atom.withLabel("fwai-plugins:own-environments"));

/** An own, connected environment's plugins; null while it has not answered. */
export const fwaiLivePluginsAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get): ReadonlyArray<FwaiPluginSummary> | null => {
    if (get(ownEnvironmentIdsAtom)?.has(environmentId) !== true) return null;
    if (!get(connectedEnvironmentIdsAtom).includes(environmentId)) return null;
    return fwaiLivePlugins(
      get(environmentPresentations.serverConfigsAtom).get(environmentId)?.settings,
      () => {
        const result = get(fwaiPlugins.state({ environmentId, input: FWAI_PLUGIN_LIST_INPUT }));
        return AsyncResult.isSuccess(result) ? result.value.plugins : null;
      },
    );
  }).pipe(Atom.withLabel(`fwai-plugins:live:${environmentId}`)),
);

const cachedPluginTabsAtom = Atom.make((get): FwaiPluginTabCache => {
  const preferences = get(mobilePreferencesAtom);
  return (AsyncResult.isSuccess(preferences) ? preferences.value.fwaiPluginTabs : undefined) ?? [];
});

/**
 * The plugin tabs to show, live where the environment answers and recorded elsewhere. It is also
 * what `FwaiPluginTabsRecorder` keeps.
 */
export const fwaiPluginTabEntriesAtom = Atom.make((get): FwaiPluginTabCache => {
  const paired = get(ownEnvironmentIdsAtom);
  const live = new Map<string, ReadonlyArray<FwaiPluginTabEntry>>();
  for (const environmentId of get(connectedEnvironmentIdsAtom)) {
    const plugins = get(fwaiLivePluginsAtom(environmentId));
    if (plugins === null) continue;
    live.set(environmentId, fwaiLivePluginTabEntries(environmentId, plugins));
  }
  const next = mergeFwaiPluginTabs({ cached: get(cachedPluginTabsAtom), live, paired });
  const previous = Option.getOrNull(get.self<FwaiPluginTabCache>());
  return previous !== null && sameFwaiPluginTabs(previous, next) ? previous : next;
}).pipe(Atom.withLabel("fwai-plugins:tab-entries"));

const pluginTabsSupported = fwaiNativePluginTabsSupported(Platform.OS, expoViewConfigOf());

export const fwaiPluginTabsAtom = Atom.make((get): ReadonlyArray<FwaiPluginTab> => {
  if (!pluginTabsSupported) return [];
  const catalog = get(environmentCatalog.catalogValueAtom);
  return fwaiPluginTabsOf(
    get(fwaiPluginTabEntriesAtom),
    (environmentId) =>
      catalog.entries.get(environmentId as EnvironmentId)?.target.label ?? environmentId,
  );
}).pipe(Atom.withLabel("fwai-plugins:tabs"));

/** The `availablePluginTabs` every tab order resolver takes. */
export const fwaiPluginTabIdsAtom = Atom.make((get): ReadonlyArray<FwaiPluginTabId> => {
  const next = get(fwaiPluginTabsAtom).map((tab) => tab.tabId);
  const previous = Option.getOrNull(get.self<ReadonlyArray<FwaiPluginTabId>>());
  return previous !== null &&
    previous.length === next.length &&
    previous.every((id, index) => id === next[index])
    ? previous
    : next;
}).pipe(Atom.withLabel("fwai-plugins:tab-ids"));

export function useFwaiPluginTabIds(): ReadonlyArray<FwaiPluginTabId> {
  return useAtomValue(fwaiPluginTabIdsAtom);
}

export function useFwaiPluginTabs(): ReadonlyArray<FwaiPluginTab> {
  return useAtomValue(fwaiPluginTabsAtom);
}
