// fwai: how a client adopts preferences its environments push, and reports what it has in effect
// (dobig/fwai_code#631). Web, desktop and mobile share this; each applies values its own way.
import {
  type EnvironmentId,
  type FwaiClientPreferenceBlock,
  type FwaiClientPreferencesPush,
  type FwaiClientPreferencesReport,
  fwaiClientPreferenceProblem,
  WS_METHODS,
} from "@t3tools/contracts";
import type { Atom } from "effect/reactivity";

import type * as EnvironmentRegistry from "../connection/registry.ts";
import { createEnvironmentRpcCommand } from "../state/runtime.ts";

/** Reports what this client has in effect to one environment. */
export function createFwaiClientPreferencesReportCommand<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry.EnvironmentRegistry | R, E>,
) {
  return createEnvironmentRpcCommand(runtime, {
    label: "environment-data:fwai-client-preferences:report",
    tag: WS_METHODS.clientPreferencesReport,
  });
}

/** For each adopted key, the push time adopted last. Keys are `block/key`. */
export type FwaiAdoptedClientPreferences = Readonly<Record<string, string>>;

export const isFwaiAdoptedClientPreferences = (
  value: unknown,
): value is FwaiAdoptedClientPreferences =>
  typeof value === "object" &&
  value !== null &&
  !Array.isArray(value) &&
  Object.values(value).every((setAt) => typeof setAt === "string");

const adoptedKey = (block: string, key: string) => `${block}/${key}`;

export type FwaiClientPreferenceValues = Partial<
  Record<FwaiClientPreferenceBlock, Readonly<Record<string, unknown>>>
>;

export interface FwaiClientPreferencesAdoption {
  /** Values to apply now, by block; a block with nothing new is left out. */
  readonly values: FwaiClientPreferenceValues;
  /** What to store once they are applied. */
  readonly adopted: FwaiAdoptedClientPreferences;
}

/**
 * What a client has not adopted yet from its own environments' pushes. Each key's newest push wins
 * across environments, and applies once: a value adopted before stays as the client now has it,
 * so a local change outlives the push it replaced until the next push of that key. A value this
 * client cannot take is marked adopted without applying it, so it is not tried again.
 */
export function fwaiClientPreferencesToAdopt(input: {
  readonly pushes: Iterable<FwaiClientPreferencesPush | undefined>;
  readonly blocks: ReadonlyArray<FwaiClientPreferenceBlock>;
  readonly adopted: FwaiAdoptedClientPreferences;
}): FwaiClientPreferencesAdoption | null {
  const newest = new Map<
    string,
    { block: FwaiClientPreferenceBlock; key: string; value: unknown; setAt: string }
  >();
  for (const push of input.pushes) {
    if (push === undefined) continue;
    for (const block of input.blocks) {
      for (const [key, entry] of Object.entries(push[block] ?? {})) {
        const id = adoptedKey(block, key);
        if (entry.setAt <= (newest.get(id)?.setAt ?? input.adopted[id] ?? "")) continue;
        newest.set(id, { block, key, value: entry.value, setAt: entry.setAt });
      }
    }
  }
  if (newest.size === 0) return null;
  const values: Partial<Record<FwaiClientPreferenceBlock, Record<string, unknown>>> = {};
  const adopted: Record<string, string> = { ...input.adopted };
  for (const [id, { block, key, value, setAt }] of newest) {
    adopted[id] = setAt;
    if (fwaiClientPreferenceProblem(block, key, value) !== null) continue;
    (values[block] ??= {})[key] = value;
  }
  return { values, adopted };
}

/**
 * `adopted` after the client set `keys` (`block/key`) itself, as a tool asked: each is marked
 * adopted up to its newest push, so no push made before replays over it later. Null when no mark
 * changes.
 */
export function fwaiAdoptedAfterOwnWrite(input: {
  readonly pushes: Iterable<FwaiClientPreferencesPush | undefined>;
  readonly keys: Iterable<string>;
  readonly adopted: FwaiAdoptedClientPreferences;
}): FwaiAdoptedClientPreferences | null {
  const pushes = [...input.pushes];
  const adopted: Record<string, string> = { ...input.adopted };
  let changed = false;
  for (const id of input.keys) {
    const slash = id.indexOf("/");
    const block = id.slice(0, slash) as FwaiClientPreferenceBlock;
    const key = id.slice(slash + 1);
    for (const push of pushes) {
      const setAt = push?.[block]?.[key]?.setAt;
      if (setAt !== undefined && setAt > (adopted[id] ?? "")) {
        adopted[id] = setAt;
        changed = true;
      }
    }
  }
  return changed ? adopted : null;
}

/** A setting several environments set once per time, like the default theme. */
export interface FwaiTimedDefault<T> {
  readonly value: T;
  readonly setAt: string;
}

/** The newest set among an environment's own, if this client has not adopted it yet. */
export function fwaiNewestTimedDefault<T>(
  sets: Iterable<FwaiTimedDefault<T>>,
  adoptedSetAt: string | undefined,
): FwaiTimedDefault<T> | null {
  let newest: FwaiTimedDefault<T> | null = null;
  for (const set of sets) {
    if (set.setAt.length === 0) continue;
    if (set.setAt > (newest?.setAt ?? adoptedSetAt ?? "")) newest = set;
  }
  return newest;
}

/**
 * Sends a client's report to each of its own live environments: once when it becomes live (a new
 * connection starts with nothing on the server) and again when the report changes. A failed send
 * is tried again on the next change or connection.
 */
export function createFwaiClientPreferencesReporter(
  send: (environmentId: EnvironmentId, report: FwaiClientPreferencesReport) => Promise<boolean>,
) {
  const sent = new Map<EnvironmentId, string>();
  return (live: ReadonlySet<EnvironmentId>, report: FwaiClientPreferencesReport) => {
    for (const environmentId of sent.keys()) {
      if (!live.has(environmentId)) sent.delete(environmentId);
    }
    const json = JSON.stringify(report);
    for (const environmentId of live) {
      if (sent.get(environmentId) === json) continue;
      sent.set(environmentId, json);
      void send(environmentId, report).then((ok) => {
        if (!ok && sent.get(environmentId) === json) sent.delete(environmentId);
      });
    }
  };
}
