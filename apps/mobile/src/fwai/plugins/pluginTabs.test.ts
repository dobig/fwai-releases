import { describe, expect, it } from "vite-plus/test";

import {
  enabledNavigationTabs,
  moveNavigationTab,
  resolveNavigationTabOrder,
  resolveSelectedNavigationTab,
  toggleNavigationTabVisibility,
} from "../../features/layout/workspace/navigation-tab-order";
import { mergeFwaiPluginTabs, type FwaiPluginTabEntry } from "./pluginTabsModel";

const todo = "plugin:env-1:todo" as const;
const board = "plugin:env-2:board" as const;

describe("plugin tabs in the tab order", () => {
  it("follows the built-in tabs until moved, and keeps a saved place", () => {
    expect(resolveNavigationTabOrder(undefined, [todo]).at(-1)).toBe(todo);
    const moved = moveNavigationTab(undefined, todo, 1, [todo, board]);
    expect(moved.slice(0, 2)).toEqual(["threads", todo]);
    expect(resolveNavigationTabOrder(moved, [todo, board]).slice(0, 2)).toEqual(["threads", todo]);
  });

  it("hides and shows a plugin tab like a built-in one", () => {
    const hidden = toggleNavigationTabVisibility(undefined, todo, [todo]);
    expect(hidden).toEqual([todo]);
    expect(enabledNavigationTabs(undefined, hidden, [todo])).not.toContain(todo);
    expect(toggleNavigationTabVisibility(hidden, todo, [todo])).toEqual([]);
  });

  it("drops a removed plugin from the order, the hidden list and the selection", () => {
    const saved = moveNavigationTab(undefined, todo, 0, [todo]);
    expect(resolveNavigationTabOrder(saved, [])).not.toContain(todo);
    expect(enabledNavigationTabs(saved, [todo], [])).not.toContain(todo);
    expect(resolveSelectedNavigationTab(saved, [], todo, [])).toBe("threads");
    expect(resolveSelectedNavigationTab(saved, [], todo, [todo])).toBe(todo);
  });
});

describe("the recorded plugin tabs", () => {
  const entry = (environmentId: string, pluginId: string, name = pluginId): FwaiPluginTabEntry => ({
    environmentId,
    pluginId,
    name,
  });
  const cached = [entry("env-1", "todo"), entry("env-2", "board")];

  it("keeps an offline environment's tabs where they were", () => {
    const live = new Map([["env-2", [entry("env-2", "board", "Board 2"), entry("env-2", "new")]]]);
    expect(mergeFwaiPluginTabs({ cached, live, paired: new Set(["env-1", "env-2"]) })).toEqual([
      entry("env-1", "todo"),
      entry("env-2", "board", "Board 2"),
      entry("env-2", "new"),
    ]);
  });

  it("drops a plugin its environment no longer offers, and an unpaired environment's", () => {
    const live = new Map([["env-1", []]]);
    expect(mergeFwaiPluginTabs({ cached, live, paired: new Set(["env-1", "env-2"]) })).toEqual([
      entry("env-2", "board"),
    ]);
    expect(mergeFwaiPluginTabs({ cached, live: new Map(), paired: new Set(["env-1"]) })).toEqual([
      entry("env-1", "todo"),
    ]);
  });

  it("keeps everything until the environment list has loaded", () => {
    expect(mergeFwaiPluginTabs({ cached, live: new Map(), paired: null })).toEqual(cached);
  });
});
