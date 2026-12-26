// fwai: which plugin tabs the phone's bar holds. The phone only views plugins its own environments
// run; it keeps a small record of them so the bar stays put through a cold start or an offline
// environment, and drops an entry as soon as its environment says the plugin is gone.
import { isFwaiPluginOpenable } from "@t3tools/client-runtime/fwai/plugins/pluginState";
import { type FwaiPluginTabId, fwaiPluginTabId } from "@t3tools/client-runtime/fwai/plugins/tabs";
import { type EnvironmentId, FwaiPluginIconId, type FwaiPluginSummary } from "@t3tools/contracts";
import * as Schema from "effect/Schema";

export const FwaiPluginTabEntry = Schema.Struct({
  environmentId: Schema.String,
  pluginId: Schema.String,
  name: Schema.String,
  icon: Schema.optionalKey(FwaiPluginIconId),
});
export type FwaiPluginTabEntry = typeof FwaiPluginTabEntry.Type;

export const FwaiPluginTabCache = Schema.Array(FwaiPluginTabEntry);
export type FwaiPluginTabCache = typeof FwaiPluginTabCache.Type;
export const isFwaiPluginTabCache = Schema.is(FwaiPluginTabCache);

const fwaiPluginTabEntryOf = (
  environmentId: EnvironmentId,
  plugin: FwaiPluginSummary,
): FwaiPluginTabEntry => ({
  environmentId,
  pluginId: plugin.id,
  name: plugin.manifest?.name ?? plugin.id,
  ...(plugin.manifest?.icon === undefined ? {} : { icon: plugin.manifest.icon }),
});

/**
 * An environment's plugins for the bar. With Labs → Plugins off it answers none, so its recorded
 * tabs go too, and nothing is subscribed; a server older than the switch reads as off. Otherwise
 * it is what the subscription answered, null before. `settings` is undefined until known.
 */
export function fwaiLivePlugins(
  settings: { readonly fwaiPluginsEnabled?: boolean } | undefined,
  subscribed: () => ReadonlyArray<FwaiPluginSummary> | null,
): ReadonlyArray<FwaiPluginSummary> | null {
  return settings !== undefined && settings.fwaiPluginsEnabled !== true ? [] : subscribed();
}

/** The tabs of the plugins an environment answered with: the ones that open. */
export const fwaiLivePluginTabEntries = (
  environmentId: EnvironmentId,
  plugins: ReadonlyArray<FwaiPluginSummary>,
): ReadonlyArray<FwaiPluginTabEntry> =>
  plugins.filter(isFwaiPluginOpenable).map((plugin) => fwaiPluginTabEntryOf(environmentId, plugin));

export const fwaiPluginEntryTabId = (entry: FwaiPluginTabEntry): FwaiPluginTabId =>
  fwaiPluginTabId(entry.environmentId as EnvironmentId, entry.pluginId);

/**
 * The plugin tabs to show, which is also the record to keep. An environment that answers now
 * replaces its entries; one that cannot keeps what was recorded. Entries keep their place, and
 * new plugins follow. `paired` is null until the environment list has loaded, which keeps all.
 */
export function mergeFwaiPluginTabs(input: {
  readonly cached: FwaiPluginTabCache;
  readonly live: ReadonlyMap<string, ReadonlyArray<FwaiPluginTabEntry>>;
  readonly paired: ReadonlySet<string> | null;
}): FwaiPluginTabCache {
  const kept = (environmentId: string) => input.paired === null || input.paired.has(environmentId);
  const result: Array<FwaiPluginTabEntry> = [];
  const placed = new Set<string>();
  const place = (entry: FwaiPluginTabEntry) => {
    const id = fwaiPluginEntryTabId(entry);
    if (placed.has(id)) return;
    placed.add(id);
    result.push(entry);
  };
  for (const entry of input.cached) {
    if (!kept(entry.environmentId)) continue;
    const live = input.live.get(entry.environmentId);
    if (live === undefined) {
      place(entry);
      continue;
    }
    const current = live.find((candidate) => candidate.pluginId === entry.pluginId);
    if (current !== undefined) place(current);
  }
  for (const [environmentId, entries] of input.live) {
    if (!kept(environmentId)) continue;
    for (const entry of entries) place(entry);
  }
  return result;
}

export const sameFwaiPluginTabs = (a: FwaiPluginTabCache, b: FwaiPluginTabCache): boolean =>
  a.length === b.length &&
  a.every((entry, index) => {
    const other = b[index];
    return (
      other !== undefined &&
      entry.environmentId === other.environmentId &&
      entry.pluginId === other.pluginId &&
      entry.name === other.name &&
      entry.icon === other.icon
    );
  });

export interface FwaiPluginTab extends FwaiPluginTabEntry {
  readonly tabId: FwaiPluginTabId;
  /** The plugin's name, with its environment's when another environment has one of that name. */
  readonly label: string;
}

export function fwaiPluginTabsOf(
  entries: FwaiPluginTabCache,
  environmentLabel: (environmentId: string) => string,
): ReadonlyArray<FwaiPluginTab> {
  return entries.map((entry) => {
    const repeated = entries.some(
      (other) => other.name === entry.name && other.environmentId !== entry.environmentId,
    );
    return {
      ...entry,
      tabId: fwaiPluginEntryTabId(entry),
      label: repeated ? `${entry.name} · ${environmentLabel(entry.environmentId)}` : entry.name,
    };
  });
}
