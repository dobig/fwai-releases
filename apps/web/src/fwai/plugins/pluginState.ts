// fwai: the plugins of the account's own live environments. A shared environment's plugins are
// its owner's: they are never subscribed to, listed or opened here.
import {
  createFwaiPluginAtoms,
  FWAI_PLUGIN_LIST_INPUT,
} from "@t3tools/client-runtime/fwai/plugins/pluginAtoms";
import { isFwaiPluginOpenable } from "@t3tools/client-runtime/fwai/plugins/pluginState";
import { fwaiPluginTabId, type FwaiPluginTabId } from "@t3tools/client-runtime/fwai/plugins/tabs";
import type { EnvironmentId, FwaiPluginSummary } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { AsyncResult, Atom } from "effect/reactivity";

import { connectionAtomRuntime } from "../../connection/runtime";
import { FWAI_PLUGIN_SETTINGS_PATH } from "./fwaiPluginSettingsPath";
import { useLocalStorage } from "../../hooks/useLocalStorage";
import { readPreparedConnection } from "../../state/session";
import { environmentPresentations } from "../../state/presentation";
import { isSharedEnvironmentAtom } from "../../state/sharing";
import { liveShellEnvironmentIdsAtom } from "../../state/shell";

export const fwaiPlugins = createFwaiPluginAtoms(connectionAtomRuntime, {
  readPreparedConnection,
});

export interface FwaiPluginEntry {
  readonly environmentId: EnvironmentId;
  readonly plugin: FwaiPluginSummary;
  readonly tabId: FwaiPluginTabId;
  /** The plugin's name, with its environment's when another environment has one of that name. */
  readonly label: string;
}

/** Own live environments: where plugins can be listed, opened and managed. */
export const fwaiPluginEnvironmentIdsAtom = Atom.make((get): ReadonlyArray<EnvironmentId> =>
  [...get(liveShellEnvironmentIdsAtom)].filter(
    (environmentId) => !get(isSharedEnvironmentAtom(environmentId)),
  ),
).pipe(Atom.withLabel("fwai-plugins:environments"));

/** One environment's plugins; null until it answers or when it cannot (an older server). */
export const fwaiPluginListAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get): ReadonlyArray<FwaiPluginSummary> | null => {
    if (get(isSharedEnvironmentAtom(environmentId))) return [];
    const result = get(fwaiPlugins.state({ environmentId, input: FWAI_PLUGIN_LIST_INPUT }));
    return AsyncResult.isSuccess(result) ? result.value.plugins : null;
  }).pipe(Atom.withLabel(`fwai-plugins:list:${environmentId}`)),
);

/** Plugins a sidebar or palette can open, across every own live environment. */
export const fwaiOpenablePluginsAtom = Atom.make((get): ReadonlyArray<FwaiPluginEntry> => {
  const openable = get(fwaiPluginEnvironmentIdsAtom).flatMap((environmentId) =>
    (get(fwaiPluginListAtom(environmentId)) ?? [])
      .filter(isFwaiPluginOpenable)
      .map((plugin) => ({ environmentId, plugin, name: plugin.manifest?.name ?? plugin.id })),
  );
  const presentations = get(environmentPresentations.presentationsAtom);
  return openable.map(({ environmentId, plugin, name }) => {
    const repeated = openable.some(
      (other) => other.name === name && other.environmentId !== environmentId,
    );
    const environment = presentations.get(environmentId)?.entry.target.label ?? environmentId;
    return {
      environmentId,
      plugin,
      tabId: fwaiPluginTabId(environmentId, plugin.id),
      label: repeated ? `${name} · ${environment}` : name,
    };
  });
}).pipe(Atom.withLabel("fwai-plugins:openable"));

/** Settings → Plugins, showing this environment's plugins. */
export const fwaiPluginSettingsPath = (environmentId: EnvironmentId) =>
  ({ to: FWAI_PLUGIN_SETTINGS_PATH, search: { environment: environmentId } }) as const;

export const fwaiPluginPath = (environmentId: EnvironmentId, pluginId: string) =>
  ({
    to: "/plugins/$environmentId/$pluginId",
    params: { environmentId, pluginId },
  }) as const;

const HiddenPluginTabs = Schema.Array(Schema.String);
const NO_HIDDEN_PLUGIN_TABS: typeof HiddenPluginTabs.Type = [];

/** Plugin entries left out of the sidebar on this device. */
export function useHiddenFwaiPluginTabs() {
  return useLocalStorage("fwai.hiddenPluginTabs", NO_HIDDEN_PLUGIN_TABS, HiddenPluginTabs);
}
