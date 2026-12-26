// fwai: one plugin's navigation entry, the same id on every client (sidebar, phone tab bar).
import type { EnvironmentId } from "@t3tools/contracts";

export type FwaiPluginTabId = `plugin:${string}:${string}`;

const PLUGIN_ID = /^[a-z0-9][a-z0-9-]{0,62}$/;

export const fwaiPluginTabId = (environmentId: EnvironmentId, pluginId: string): FwaiPluginTabId =>
  `plugin:${environmentId}:${pluginId}`;

/** Plugin ids hold no colon, so the last one ends the environment id. */
export function parseFwaiPluginTab(
  tab: string,
): { readonly environmentId: EnvironmentId; readonly pluginId: string } | null {
  if (!tab.startsWith("plugin:")) return null;
  const rest = tab.slice("plugin:".length);
  const at = rest.lastIndexOf(":");
  if (at <= 0) return null;
  const pluginId = rest.slice(at + 1);
  if (!PLUGIN_ID.test(pluginId)) return null;
  return { environmentId: rest.slice(0, at) as EnvironmentId, pluginId };
}

export const isFwaiPluginTab = (tab: string): tab is FwaiPluginTabId =>
  parseFwaiPluginTab(tab) !== null;
