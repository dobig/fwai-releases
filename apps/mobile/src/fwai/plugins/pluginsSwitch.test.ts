import { isFwaiPluginOpenable } from "@t3tools/client-runtime/fwai/plugins/pluginState";
import type { EnvironmentId, FwaiPluginSummary } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { resolveSelectedNavigationTab } from "../../features/layout/workspace/navigation-tab-order";
import {
  type FwaiPluginTabCache,
  fwaiLivePluginTabEntries,
  fwaiLivePlugins,
  fwaiPluginEntryTabId,
  mergeFwaiPluginTabs,
} from "./pluginTabsModel";

const studio = "env-studio" as EnvironmentId;
const todoTab = `plugin:${studio}:todo` as const;
const todo = {
  id: "todo",
  sourceKind: "upload",
  sourceRef: null,
  enabled: true,
  activeRevision: "rev-1",
  manifest: { id: "todo", name: "Todo", version: "1.0.0", permissions: [] },
  approvedPermissions: [],
  approvedCsp: null,
  pendingRevision: null,
  pendingManifest: null,
  kvSeq: 0,
  integrityError: null,
  installedAt: "2026-12-26T00:00:00.000Z",
  updatedAt: "2026-12-26T00:00:00.000Z",
} as unknown as FwaiPluginSummary;
const recorded: FwaiPluginTabCache = [{ environmentId: studio, pluginId: "todo", name: "Todo" }];

/** One connected environment through the steps `pluginState.ts` wires into the bar. */
function bar(input: {
  readonly pluginsEnabled: boolean | undefined;
  readonly snapshot: ReadonlyArray<FwaiPluginSummary> | null;
  readonly cached: FwaiPluginTabCache;
}) {
  let subscribed = false;
  const plugins = fwaiLivePlugins(
    input.pluginsEnabled === undefined ? undefined : { fwaiPluginsEnabled: input.pluginsEnabled },
    () => {
      subscribed = true;
      return input.snapshot;
    },
  );
  const live = new Map(
    plugins === null ? [] : [[studio, fwaiLivePluginTabEntries(studio, plugins)]],
  );
  const entries = mergeFwaiPluginTabs({ cached: input.cached, live, paired: new Set([studio]) });
  return {
    subscribed,
    entries,
    tabs: entries.map(fwaiPluginEntryTabId),
    /** What `FwaiPluginTab` mounts its WebView for. */
    open: plugins?.find((plugin) => plugin.id === "todo" && isFwaiPluginOpenable(plugin)),
  };
}

describe("plugin tabs and Labs → Plugins", () => {
  it("off, shows no plugin tab and clears the recorded ones, without subscribing", () => {
    const off = bar({ pluginsEnabled: false, snapshot: [todo], cached: recorded });
    expect(off.tabs).toEqual([]);
    expect(off.entries).toEqual([]);
    expect(off.subscribed).toBe(false);
  });

  it("on, shows the environment's plugins as tabs", () => {
    const on = bar({ pluginsEnabled: true, snapshot: [todo], cached: [] });
    expect(on.tabs).toEqual([todoTab]);
    expect(on.entries).toEqual(recorded);
  });

  it("turned off while the plugin is open, stops the page and selects Chats", () => {
    const on = bar({ pluginsEnabled: true, snapshot: [todo], cached: [] });
    expect(on.open).toBeDefined();
    expect(resolveSelectedNavigationTab(undefined, [], todoTab, on.tabs)).toBe(todoTab);

    // The settings push and the server's empty snapshot arrive in either order.
    const off = bar({ pluginsEnabled: false, snapshot: [todo], cached: on.entries });
    expect(off.open).toBeUndefined();
    expect(off.tabs).toEqual([]);
    expect(off.entries).toEqual([]);
    expect(resolveSelectedNavigationTab(undefined, [], todoTab, off.tabs)).toBe("threads");
    expect(bar({ pluginsEnabled: true, snapshot: [], cached: on.entries }).tabs).toEqual([]);
  });

  it("keeps the recorded tabs while the environment has not answered", () => {
    expect(bar({ pluginsEnabled: undefined, snapshot: null, cached: recorded }).tabs).toEqual([
      todoTab,
    ]);
    expect(bar({ pluginsEnabled: true, snapshot: null, cached: recorded }).tabs).toEqual([todoTab]);
  });
});
