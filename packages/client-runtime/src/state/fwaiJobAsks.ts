// fwai: what fwai Bot's tasks wait on the user for (`fwai.jobs.asks`), as one client holds it. Each
// app makes one of these.
import {
  type EnvironmentId,
  type FwaiJobAsk,
  type FwaiJobId,
  type ScopedThreadRef,
  type ServerConfig,
  type ThreadId,
  WS_METHODS,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/reactivity";

import type * as EnvironmentRegistry from "../connection/registry.ts";
import { asksOfJob, asksUnder, childrenInList } from "../fwai/botJobs/jobAsks.ts";
import { isPersonalAgentWindowThreadId } from "../fwai/personalAgentThreads.ts";
import { arrayElementsEqual, parseThreadKey, threadKey } from "./entities.ts";
import type { PlacedAsk } from "./fwaiRemoteAsks.ts";
import type { EnvironmentThreadShell } from "./models.ts";
import { createEnvironmentRpcSubscriptionAtomFamily } from "./runtime.ts";

const NONE: ReadonlyArray<FwaiJobAsk> = [];
const NO_CHILDREN: ReadonlyArray<ThreadId> = [];

export function createJobAsksState<R, E>(input: {
  readonly runtime: Atom.AtomRuntime<EnvironmentRegistry.EnvironmentRegistry | R, E>;
  /** Whether this build has the feature (`botJobs`). */
  readonly open: boolean;
  readonly serverConfigAtom: (environmentId: EnvironmentId) => Atom.Atom<ServerConfig | null>;
  readonly isSharedEnvironmentAtom: (environmentId: EnvironmentId) => Atom.Atom<boolean>;
  readonly childThreadInputsAtom: (
    ref: ScopedThreadRef,
  ) => Atom.Atom<ReadonlyArray<EnvironmentThreadShell>>;
  readonly threadShellAtom: (ref: ScopedThreadRef) => Atom.Atom<EnvironmentThreadShell | null>;
  /** What the thread's tasks on other computers ask (`fwaiRemoteAsks.ts`). */
  readonly remoteAsksAtom: (ref: ScopedThreadRef) => Atom.Atom<ReadonlyArray<PlacedAsk>>;
  readonly pendingRequestsAtom: (ref: ScopedThreadRef) => Atom.Atom<{
    readonly approvals: ReadonlyArray<{ readonly requestId: string }>;
    readonly userInputs: ReadonlyArray<{ readonly requestId: string }>;
  } | null>;
}) {
  /** Whole on each connection and change; while offline it keeps what was last known. */
  const list = createEnvironmentRpcSubscriptionAtomFamily(input.runtime, {
    label: "environment-data:fwai-job-asks",
    tag: WS_METHODS.jobsAsks,
  });

  /** Null where the server keeps no such list for this user: then the thread shells say it. */
  const listAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get): ReadonlyArray<FwaiJobAsk> | null => {
      if (
        !input.open ||
        get(input.serverConfigAtom(environmentId))?.environment.capabilities.botJobAsks !== true ||
        get(input.isSharedEnvironmentAtom(environmentId))
      ) {
        return null;
      }
      const latest = AsyncResult.value(get(list({ environmentId, input: {} })));
      return Option.getOrNull(latest)?.asks ?? NONE;
    }).pipe(Atom.withLabel(`fwai-job-asks:list:${environmentId}`)),
  );

  /** Threads that ask for a job the user put aside: no line speaks of them either. */
  const asideAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get): ReadonlyArray<ThreadId> => {
      if (get(listAtom(environmentId)) === null) return NO_CHILDREN;
      const latest = AsyncResult.value(get(list({ environmentId, input: {} })));
      return Option.getOrNull(latest)?.aside ?? NO_CHILDREN;
    }),
  );

  const underFamily = Atom.family((key: string) => {
    const ref = parseThreadKey(key);
    return Atom.make((get) =>
      asksUnder(get(listAtom(ref.environmentId)) ?? NONE, ref.threadId),
    ).pipe(
      Atom.withEquality(arrayElementsEqual<FwaiJobAsk>),
      Atom.withLabel(`fwai-job-asks:under:${key}`),
    );
  });

  const placedFamily = Atom.family((key: string) => {
    const ref = parseThreadKey(key);
    let own: { readonly of: ReadonlyArray<FwaiJobAsk>; readonly placed: ReadonlyArray<PlacedAsk> };
    return Atom.make((get) => {
      const asks = get(underFamily(key));
      if (own?.of !== asks) {
        own = { of: asks, placed: asks.map((ask) => ({ environmentId: ref.environmentId, ask })) };
      }
      const remote = get(input.remoteAsksAtom(ref));
      return remote.length === 0 ? own.placed : [...own.placed, ...remote];
    }).pipe(
      Atom.withEquality(arrayElementsEqual<PlacedAsk>),
      Atom.withLabel(`fwai-job-asks:placed:${key}`),
    );
  });

  /**
   * Whose card is on screen, or stays away for now: one of a request whose content has not come
   * draws nothing yet. In fwai Bot's window it counts all the same: the card is on its way, and the
   * list of jobs says that something waits.
   */
  const cardsFamily = Atom.family((key: string) =>
    Atom.make((get) => {
      const { environmentId: own, threadId: parent } = parseThreadKey(key);
      const inWindow = isPersonalAgentWindowThreadId(parent);
      const aside = get(asideAtom(own)).map((threadId) =>
        threadKey({ environmentId: own, threadId }),
      );
      const cards = get(placedFamily(key)).flatMap(
        ({ environmentId, ask }): ReadonlyArray<string> => {
          const { ended, id, threadId, what } = ask;
          if (ended !== undefined) return [];
          const thread = { environmentId, threadId };
          if (!inWindow && (what.kind === "question" || what.kind === "approval")) {
            const pending = get(input.pendingRequestsAtom(thread));
            const there = what.kind === "question" ? pending?.userInputs : pending?.approvals;
            if (there?.some(({ requestId }) => requestId === id) !== true) return [];
          }
          return [threadKey(thread)];
        },
      );
      return [...cards, ...aside];
    }).pipe(
      Atom.withEquality(arrayElementsEqual<string>),
      Atom.withLabel(`fwai-job-asks:cards:${key}`),
    ),
  );

  const childrenFamily = Atom.family((key: string) => {
    const [parentKey, threadIds] = JSON.parse(key) as [string, ReadonlyArray<ThreadId> | null];
    const parent = parseThreadKey(parentKey);
    const { environmentId } = parent;
    return Atom.make((get) => {
      const asks = get(listAtom(environmentId));
      if (asks === null) return NO_CHILDREN;
      return childrenInList({
        parent,
        asks,
        asking:
          threadIds === null
            ? get(input.childThreadInputsAtom(parent))
            : threadIds.map((id) => ({ environmentId, id })),
        shellOf: (threadId) => get(input.threadShellAtom({ environmentId, threadId })),
      });
    }).pipe(
      Atom.withEquality(arrayElementsEqual<ThreadId>),
      Atom.withLabel(`fwai-job-asks:children:${key}`),
    );
  });

  const jobFamily = Atom.family((key: string) => {
    const [environmentId, job] = JSON.parse(key) as [EnvironmentId, FwaiJobId];
    return Atom.make((get) => asksOfJob(get(listAtom(environmentId)) ?? NONE, job)).pipe(
      Atom.withEquality(arrayElementsEqual<FwaiJobAsk>),
    );
  });

  return {
    listAtom,
    /** What a thread shows of the tasks below it on its own computer. */
    underAtom: (ref: ScopedThreadRef) => underFamily(threadKey(ref)),
    /** The same with those on the user's other computers. */
    placedAtom: (ref: ScopedThreadRef) => placedFamily(threadKey(ref)),
    /** The threads, by key, whose cards those are, and those put aside. */
    cardsAtom: (ref: ScopedThreadRef) => cardsFamily(threadKey(ref)),
    /**
     * The threads whose requests `underAtom` speaks for, so that none shows twice: of those that
     * ask, or of `threadIds`.
     */
    childrenAtom: (ref: ScopedThreadRef, threadIds: ReadonlyArray<ThreadId> | null = null) =>
      childrenFamily(JSON.stringify([threadKey(ref), threadIds])),
    ofJobAtom: (environmentId: EnvironmentId, job: FwaiJobId) =>
      jobFamily(JSON.stringify([environmentId, job])),
  };
}

/**
 * The children that ask, but those whose card shows here already: a line that says so again would
 * only lead to the same card. One with no card to show keeps its line.
 */
export const withoutCards = (
  children: ReadonlyArray<EnvironmentThreadShell>,
  cards: ReadonlyArray<string>,
): ReadonlyArray<EnvironmentThreadShell> =>
  cards.length === 0
    ? children
    : children.filter(
        ({ environmentId, id }) => !cards.includes(threadKey({ environmentId, threadId: id })),
      );

/** The entries of thread cards that are not in the server's list already. */
export const withoutListed = <Entry extends { readonly thread: ScopedThreadRef }>(
  parent: ScopedThreadRef | null,
  entries: ReadonlyArray<Entry>,
  listed: ReadonlyArray<ThreadId>,
): ReadonlyArray<Entry> =>
  parent === null || listed.length === 0
    ? entries
    : entries.filter(
        ({ thread }) =>
          thread.environmentId !== parent.environmentId || !listed.includes(thread.threadId),
      );
