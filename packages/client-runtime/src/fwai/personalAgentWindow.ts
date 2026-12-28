// fwai: which conversation the personal agent's row opens, and what is fixed about it.
import { threadKey } from "../state/entities.ts";
import type { EnvironmentThreadShell } from "../state/models.ts";
import type { EnvironmentId, RuntimeMode, ScopedThreadRef } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";

import { isPersonalAgentWindowThreadId } from "./personalAgentThreads.ts";

type WindowShell = Pick<
  EnvironmentThreadShell,
  "environmentId" | "id" | "createdAt" | "updatedAt" | "archivedAt" | "deletedAt"
>;

/**
 * The conversation a turned-off agent leaves: in each of the person's own environments its newest
 * window, since one made again is always newer; among several, one whose tasks wait for the
 * person, else the one used last.
 */
export function findPersonalAgentWindow<T extends WindowShell>(
  shells: ReadonlyArray<T>,
  options: {
    readonly isOwnEnvironment: (environmentId: EnvironmentId) => boolean;
    readonly tasksWait: (window: ScopedThreadRef) => boolean;
  },
): ScopedThreadRef | null {
  const newest = new Map<EnvironmentId, T>();
  for (const shell of shells) {
    if (
      !isPersonalAgentWindowThreadId(shell.id) ||
      shell.archivedAt !== null ||
      shell.deletedAt !== null ||
      !options.isOwnEnvironment(shell.environmentId)
    ) {
      continue;
    }
    const known = newest.get(shell.environmentId);
    if (known === undefined || known.createdAt < shell.createdAt) {
      newest.set(shell.environmentId, shell);
    }
  }
  const [found] = [...newest.values()]
    .map((shell) => {
      const ref = { environmentId: shell.environmentId, threadId: shell.id };
      return { ref, waits: options.tasksWait(ref), updatedAt: shell.updatedAt };
    })
    .sort(
      (left, right) =>
        Number(right.waits) - Number(left.waits) || right.updatedAt.localeCompare(left.updatedAt),
    );
  return found?.ref ?? null;
}

/** The agent's window: where the relay says it is, or while the agent is off, its old one. */
export function createPersonalAgentWindowAtom(input: {
  readonly agentAtom: Atom.Atom<ScopedThreadRef | null>;
  readonly threadShellsAtom: Atom.Atom<ReadonlyArray<EnvironmentThreadShell>>;
  /** Connected, and not one somebody shared. */
  readonly isOwnEnvironmentAtom: (environmentId: EnvironmentId) => Atom.Atom<boolean>;
  readonly childThreadInputsAtom: (ref: ScopedThreadRef) => Atom.Atom<ReadonlyArray<unknown>>;
}): Atom.Atom<ScopedThreadRef | null> {
  return Atom.make((get): ScopedThreadRef | null => {
    const agent = get(input.agentAtom);
    if (agent !== null) {
      return { environmentId: agent.environmentId, threadId: agent.threadId };
    }
    return findPersonalAgentWindow(get(input.threadShellsAtom), {
      isOwnEnvironment: (environmentId) => get(input.isOwnEnvironmentAtom(environmentId)),
      tasksWait: (window) => get(input.childThreadInputsAtom(window)).length > 0,
    });
  }).pipe(
    Atom.withEquality<ScopedThreadRef | null>(
      (left, right) =>
        left === right || (left !== null && right !== null && threadKey(left) === threadKey(right)),
    ),
    Atom.withLabel("fwai-personal-agent-window"),
  );
}

/** The window always runs in the mode the server gave it; nobody picks one. */
export const hasFixedRuntimeMode = isPersonalAgentWindowThreadId;

/** What the person picked for a thread's next message: nothing where the mode is fixed. */
export const pickedRuntimeMode = (
  threadId: string | null | undefined,
  picked: RuntimeMode | null | undefined,
): RuntimeMode | undefined =>
  threadId != null && hasFixedRuntimeMode(threadId) ? undefined : (picked ?? undefined);

/** Draft settings with no picked mode where the mode is fixed. */
export const withoutFixedMode = <Settings extends { readonly runtimeMode?: RuntimeMode }>(
  threadId: string | null | undefined,
  settings: Settings,
): Omit<Settings, "runtimeMode"> & { readonly runtimeMode?: RuntimeMode } => {
  if (threadId == null || !hasFixedRuntimeMode(threadId)) return settings;
  const { runtimeMode: _picked, ...rest } = settings;
  return rest;
};
