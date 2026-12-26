// fwai: what a client knows of one environment's plugins, folded from `fwai.plugins.subscribe`.
// The stream starts with a snapshot and then sends changes; after a reconnect it starts over with
// a new snapshot, so whatever changed while offline is found by comparing states, not events.
import type {
  FwaiPluginEvent,
  FwaiPluginKvEntry,
  FwaiPluginSummary,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts";
import { isListedThreadLineage } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

export interface FwaiPluginState {
  readonly plugins: ReadonlyArray<FwaiPluginSummary>;
  /** The watched plugin's entries; null when the subscription names no plugin. */
  readonly kv: ReadonlyMap<string, FwaiPluginKvEntry> | null;
  /** The watched plugin's keys deleted since the snapshot, with each delete's revision. */
  readonly kvDeleted: ReadonlyMap<string, number>;
  /**
   * Per plugin, the newest KV revision the snapshot covers. A key the snapshot lacks was deleted by
   * then, so an event at or below it is one the snapshot already holds.
   */
  readonly kvFloor: ReadonlyMap<string, number>;
}

const NO_REVISIONS: ReadonlyMap<string, number> = new Map();

export function reduceFwaiPluginEvent(
  state: FwaiPluginState | null,
  event: FwaiPluginEvent,
): FwaiPluginState | null {
  switch (event._tag) {
    case "snapshot": {
      if (event.kv === undefined) {
        return { plugins: event.plugins, kv: null, kvDeleted: NO_REVISIONS, kvFloor: NO_REVISIONS };
      }
      // The server lists plugins before entries, so an entry can be newer than its plugin's kvSeq.
      const newestEntry = event.kv.reduce((newest, entry) => Math.max(newest, entry.revision), -1);
      return {
        plugins: event.plugins,
        kv: new Map(event.kv.map((entry) => [entry.key, entry])),
        kvDeleted: NO_REVISIONS,
        kvFloor: new Map(
          event.plugins.map((plugin) => [plugin.id, Math.max(plugin.kvSeq, newestEntry)]),
        ),
      };
    }
    case "plugin": {
      if (state === null) return null;
      const at = state.plugins.findIndex((plugin) => plugin.id === event.plugin.id);
      const plugins =
        at === -1
          ? [...state.plugins, event.plugin]
          : state.plugins.map((plugin, index) => (index === at ? event.plugin : plugin));
      return { ...state, plugins };
    }
    case "removed":
      if (state === null) return null;
      return { ...state, plugins: state.plugins.filter((plugin) => plugin.id !== event.pluginId) };
    case "kv": {
      if (state === null || state.kv === null) return state;
      // Events that reach the stream between its subscription and the snapshot read can be older
      // than the snapshot; none may roll a key back or bring a deleted one back.
      const seen =
        state.kv.get(event.key)?.revision ??
        state.kvDeleted.get(event.key) ??
        state.kvFloor.get(event.pluginId) ??
        -1;
      if (event.revision <= seen) return state;
      const kv = new Map(state.kv);
      const kvDeleted = new Map(state.kvDeleted);
      if (event.deleted === true || event.entry === undefined) {
        kv.delete(event.key);
        kvDeleted.set(event.key, event.revision);
      } else {
        kv.set(event.key, event.entry);
        kvDeleted.delete(event.key);
      }
      return { ...state, kv, kvDeleted };
    }
  }
}

/** A plugin a client may open: enabled, with an approved revision that still loads. */
export const isFwaiPluginOpenable = (plugin: FwaiPluginSummary): boolean =>
  plugin.enabled &&
  plugin.activeRevision !== null &&
  plugin.manifest !== null &&
  plugin.integrityError === null;

export interface FwaiPluginKvChange {
  readonly key: string;
  readonly revision: number;
  readonly deleted: boolean;
  readonly entry?: FwaiPluginKvEntry;
}

/**
 * What a plugin's storage listeners hear between two states of its subscription: each set and each
 * delete, including the keys a reconnect's snapshot no longer has.
 */
export function diffFwaiPluginKv(
  pluginId: string,
  previous: FwaiPluginState | null,
  next: FwaiPluginState,
): ReadonlyArray<FwaiPluginKvChange> {
  if (previous?.kv == null || next.kv === null) return [];
  const changes: Array<FwaiPluginKvChange> = [];
  for (const key of previous.kv.keys()) {
    if (next.kv.has(key)) continue;
    const revision = next.kvDeleted.get(key) ?? next.kvFloor.get(pluginId) ?? 0;
    changes.push({ key, revision, deleted: true });
  }
  for (const [key, entry] of next.kv) {
    const before = previous.kv.get(key);
    if (
      before === undefined ||
      before.revision !== entry.revision ||
      before.updatedAt !== entry.updatedAt
    ) {
      changes.push({ key, revision: entry.revision, deleted: false, entry });
    }
  }
  return changes;
}

export interface FwaiPluginThreadEntry {
  readonly id: string;
  readonly projectId: string;
  readonly title: string;
  readonly updatedAt: string;
}

export interface FwaiPluginThreadChange {
  readonly threadId: string;
  readonly removed: boolean;
  readonly thread?: FwaiPluginThreadEntry;
}

type ShellFields = Pick<
  OrchestrationV2ThreadShell,
  "id" | "projectId" | "title" | "lineage" | "archivedAt" | "updatedAt"
> & { readonly fwaiScheduledTaskId?: unknown };

/** A thread `threads.list` lists: no subagent, side chat, scheduled task or archived thread. */
export const isFwaiPluginThread = (shell: {
  readonly lineage: OrchestrationV2ThreadShell["lineage"];
  readonly archivedAt: unknown;
  readonly fwaiScheduledTaskId?: unknown;
}): boolean =>
  isListedThreadLineage(shell.lineage) &&
  shell.archivedAt == null &&
  shell.fwaiScheduledTaskId == null;

export function fwaiPluginThreadEntries(
  shells: ReadonlyArray<ShellFields>,
): ReadonlyMap<string, FwaiPluginThreadEntry> {
  const entries = new Map<string, FwaiPluginThreadEntry>();
  for (const shell of shells) {
    if (!isFwaiPluginThread(shell)) continue;
    entries.set(shell.id, {
      id: shell.id,
      projectId: shell.projectId,
      title: shell.title,
      updatedAt: DateTime.formatIso(shell.updatedAt),
    });
  }
  return entries;
}

export function diffFwaiPluginThreads(
  previous: ReadonlyMap<string, FwaiPluginThreadEntry> | null,
  next: ReadonlyMap<string, FwaiPluginThreadEntry>,
): ReadonlyArray<FwaiPluginThreadChange> {
  if (previous === null) return [];
  const changes: Array<FwaiPluginThreadChange> = [];
  for (const id of previous.keys()) {
    if (!next.has(id)) changes.push({ threadId: id, removed: true });
  }
  for (const [id, thread] of next) {
    const before = previous.get(id);
    if (
      before === undefined ||
      before.title !== thread.title ||
      before.updatedAt !== thread.updatedAt ||
      before.projectId !== thread.projectId
    ) {
      changes.push({ threadId: id, removed: false, thread });
    }
  }
  return changes;
}
