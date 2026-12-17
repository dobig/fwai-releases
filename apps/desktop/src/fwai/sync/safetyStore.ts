// oxlint-disable effecttsgo/node-builtin-import -- Reads and writes the safety layer's JSON files in the desktop's sync directory.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { FwaiSyncEvent } from "@t3tools/contracts";
import * as Schema from "effect/Schema";

/** What the safety layer keeps across restarts. */
export interface SafetyStore {
  readonly loadEvents: () => ReadonlyArray<FwaiSyncEvent>;
  readonly saveEvents: (events: ReadonlyArray<FwaiSyncEvent>) => void;
  /** Bindings the app paused itself at quit, to check before syncing again. */
  readonly loadQuitPaused: () => ReadonlyArray<string>;
  readonly saveQuitPaused: (bindingIds: ReadonlyArray<string>) => void;
  readonly loadTree: (bindingId: string) => ReadonlyArray<string> | null;
  readonly saveTree: (bindingId: string, files: ReadonlyArray<string>) => void;
  readonly removeTree: (bindingId: string) => void;
}

const decodeEvents = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Array(FwaiSyncEvent)));
const decodeStrings = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Array(Schema.String)));

const writeAtomic = (path: string, content: string) => {
  NodeFS.mkdirSync(NodePath.dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${process.pid}.tmp`;
  NodeFS.writeFileSync(temporary, content, { mode: 0o600 });
  NodeFS.renameSync(temporary, path);
};

const read = <A>(path: string, decode: (input: string) => A): A | null => {
  try {
    return decode(NodeFS.readFileSync(path, "utf8"));
  } catch {
    return null;
  }
};

export const makeSafetyStore = (dir: string): SafetyStore => {
  const eventsPath = NodePath.join(dir, "events.json");
  const quitPath = NodePath.join(dir, "quit-paused.json");
  const treePath = (bindingId: string) =>
    NodePath.join(dir, `tree-${bindingId.replace(/[^a-z0-9]/g, "")}.json`);
  return {
    loadEvents: () => read(eventsPath, decodeEvents) ?? [],
    saveEvents: (events) => writeAtomic(eventsPath, `${JSON.stringify(events)}\n`),
    loadQuitPaused: () => read(quitPath, decodeStrings) ?? [],
    saveQuitPaused: (ids) => writeAtomic(quitPath, `${JSON.stringify(ids)}\n`),
    loadTree: (bindingId) => read(treePath(bindingId), decodeStrings),
    saveTree: (bindingId, files) => writeAtomic(treePath(bindingId), JSON.stringify(files)),
    removeTree: (bindingId) => NodeFS.rmSync(treePath(bindingId), { force: true }),
  };
};

export const memorySafetyStore = (): SafetyStore & {
  events: ReadonlyArray<FwaiSyncEvent>;
  quitPaused: ReadonlyArray<string>;
  trees: Map<string, ReadonlyArray<string>>;
} => {
  const store = {
    events: [] as ReadonlyArray<FwaiSyncEvent>,
    quitPaused: [] as ReadonlyArray<string>,
    trees: new Map<string, ReadonlyArray<string>>(),
    loadEvents: () => store.events,
    saveEvents: (events: ReadonlyArray<FwaiSyncEvent>) => {
      store.events = events;
    },
    loadQuitPaused: () => store.quitPaused,
    saveQuitPaused: (ids: ReadonlyArray<string>) => {
      store.quitPaused = ids;
    },
    loadTree: (id: string) => store.trees.get(id) ?? null,
    saveTree: (id: string, files: ReadonlyArray<string>) => void store.trees.set(id, files),
    removeTree: (id: string) => void store.trees.delete(id),
  };
  return store;
};
