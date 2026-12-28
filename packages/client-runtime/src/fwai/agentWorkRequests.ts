// fwai: what a colleague's approved work waits on its owner for. Such threads hang under no window,
// and only the owner answers them, so the agent's window shows their requests beside its own tasks'.
import type { EnvironmentId, FwaiConfirmCard, ScopedThreadRef, ThreadId } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";

import { arrayElementsEqual, threadKey } from "../state/entities.ts";
import type { EnvironmentThreadShell } from "../state/models.ts";

export interface AgentWorkCard {
  readonly environmentId: EnvironmentId;
  readonly card: FwaiConfirmCard;
  readonly title: string;
}

const NO_THREADS: ReadonlyArray<EnvironmentThreadShell> = [];
const NO_CARDS: ReadonlyArray<AgentWorkCard> = [];

/** Whether what a thread waits on is a colleague's work's, so its owner's alone to answer. */
export const waitsForAgentWork = (
  shell: {
    readonly source?: Pick<EnvironmentThreadShell["source"], "pendingRuntimeRequest">;
  } | null,
): boolean => shell?.source?.pendingRuntimeRequest?.agentWorkRequest === true;

/**
 * Both are empty for every thread but the one window that shows them: the agent's, or while the
 * agent is off its old one, so nothing shows twice. The work may be in any of the owner's own
 * connected environments: the agent may have moved since.
 */
export function createAgentWorkAtoms(input: {
  readonly windowAtom: Atom.Atom<ScopedThreadRef | null>;
  readonly threadShellsAtom: Atom.Atom<ReadonlyArray<EnvironmentThreadShell>>;
  readonly isOwnEnvironmentAtom: (environmentId: EnvironmentId) => Atom.Atom<boolean>;
  readonly cardsAtom: (environmentId: EnvironmentId) => Atom.Atom<ReadonlyArray<FwaiConfirmCard>>;
}) {
  const ownShellsAtom = Atom.make((get) =>
    get(input.threadShellsAtom).filter((shell) =>
      get(input.isOwnEnvironmentAtom(shell.environmentId)),
    ),
  ).pipe(Atom.withEquality(arrayElementsEqual<EnvironmentThreadShell>));

  const threadsAtom = Atom.make((get) => get(ownShellsAtom).filter(waitsForAgentWork)).pipe(
    Atom.withEquality(arrayElementsEqual<EnvironmentThreadShell>),
    Atom.withLabel("fwai-agent-work:threads"),
  );

  const environmentsAtom = Atom.make((get) => [
    ...new Set(get(ownShellsAtom).map((shell) => shell.environmentId)),
  ]).pipe(Atom.withEquality(arrayElementsEqual<EnvironmentId>));

  const cardsAtom = Atom.make((get): ReadonlyArray<AgentWorkCard> => {
    const waiting = get(environmentsAtom).flatMap((environmentId) =>
      get(input.cardsAtom(environmentId))
        .filter((card) => card.agentWorkRequest === true)
        .map((card) => ({ environmentId, card })),
    );
    if (waiting.length === 0) return NO_CARDS;
    const titles = new Map(
      get(ownShellsAtom).map((shell) => [titleKey(shell.environmentId, shell.id), shell.title]),
    );
    return waiting.map(({ environmentId, card }) => ({
      environmentId,
      card,
      title: titles.get(titleKey(environmentId, card.threadId)) ?? "",
    }));
  }).pipe(Atom.withLabel("fwai-agent-work:cards"));

  const inWindow = <A>(all: Atom.Atom<ReadonlyArray<A>>, none: ReadonlyArray<A>) => {
    const family = Atom.family((key: string) =>
      Atom.make((get) => {
        const window = get(input.windowAtom);
        return window !== null && threadKey(window) === key ? get(all) : none;
      }),
    );
    const empty = Atom.make(none);
    return (ref: ScopedThreadRef | null) => (ref === null ? empty : family(threadKey(ref)));
  };
  return {
    /** The threads of colleagues' work that ask for something. */
    threadsAtom: inWindow(threadsAtom, NO_THREADS),
    /** The confirm cards of colleagues' work, with their threads' titles. */
    cardsAtom: inWindow(cardsAtom, NO_CARDS),
  };
}

const titleKey = (environmentId: EnvironmentId, threadId: ThreadId) =>
  threadKey({ environmentId, threadId });
