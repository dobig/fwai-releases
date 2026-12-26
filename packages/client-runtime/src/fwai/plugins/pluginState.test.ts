import type { EnvironmentId, FwaiPluginKvEntry, FwaiPluginSummary } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { diffFwaiPluginKv, reduceFwaiPluginEvent } from "./pluginState.ts";
import { fwaiPluginTabId, isFwaiPluginTab, parseFwaiPluginTab } from "./tabs.ts";

const plugin = (kvSeq: number) => ({ id: "board", kvSeq }) as FwaiPluginSummary;
const entry = (key: string, revision: number): FwaiPluginKvEntry => ({
  key,
  value: { revision },
  revision,
  updatedAt: `2026-12-24T00:00:0${revision}.000Z`,
  updatedBy: "plugin",
  schemaValid: true,
});
const kvEvent = (key: string, revision: number, deleted?: true) =>
  ({
    _tag: "kv",
    pluginId: "board",
    key,
    revision,
    ...(deleted === undefined ? { entry: entry(key, revision) } : { deleted }),
  }) as const;

describe("plugin KV state", () => {
  it("drops a deleted key live and finds the keys a reconnect's snapshot no longer has", () => {
    const first = reduceFwaiPluginEvent(null, {
      _tag: "snapshot",
      plugins: [plugin(5)],
      kv: [entry("todos", 1), entry("done", 2), entry("notes", 3)],
    })!;

    const live = reduceFwaiPluginEvent(first, kvEvent("notes", 6, true))!;
    expect(diffFwaiPluginKv("board", first, live)).toEqual([
      { key: "notes", revision: 6, deleted: true },
    ]);
    // An event older than the entry it names changes nothing.
    expect(reduceFwaiPluginEvent(live, kvEvent("todos", 0, true))).toBe(live);

    // Offline, an agent deleted `done` and rewrote `todos`; the new session's snapshot says so.
    const reconnected = reduceFwaiPluginEvent(live, {
      _tag: "snapshot",
      plugins: [plugin(9)],
      kv: [entry("todos", 8)],
    })!;
    expect(diffFwaiPluginKv("board", live, reconnected)).toEqual([
      { key: "done", revision: 9, deleted: true },
      { key: "todos", revision: 8, deleted: false, entry: entry("todos", 8) },
    ]);
  });

  it("never brings a deleted key back with a late, older write", () => {
    const first = reduceFwaiPluginEvent(null, {
      _tag: "snapshot",
      plugins: [plugin(5)],
      kv: [entry("notes", 1)],
    })!;
    const deleted = reduceFwaiPluginEvent(first, kvEvent("notes", 6, true))!;
    expect(reduceFwaiPluginEvent(deleted, kvEvent("notes", 4))).toBe(deleted);

    // Written and deleted before the snapshot was read, its write is delivered after it.
    const late = reduceFwaiPluginEvent(null, { _tag: "snapshot", plugins: [plugin(7)], kv: [] })!;
    expect(reduceFwaiPluginEvent(late, kvEvent("draft", 6))).toBe(late);
    expect(reduceFwaiPluginEvent(late, kvEvent("draft", 8))!.kv!.has("draft")).toBe(true);
  });
});

describe("plugin tab ids", () => {
  it("round-trips an environment id that holds colons and rejects anything else", () => {
    const environmentId = "relay:org:env-1" as EnvironmentId;
    const tab = fwaiPluginTabId(environmentId, "todo-board");
    expect(tab).toBe("plugin:relay:org:env-1:todo-board");
    expect(parseFwaiPluginTab(tab)).toEqual({ environmentId, pluginId: "todo-board" });
    for (const other of ["threads", "plugin:env-1", "plugin:env-1:Bad_Id", "plugin::todo"]) {
      expect(isFwaiPluginTab(other)).toBe(false);
    }
  });
});
