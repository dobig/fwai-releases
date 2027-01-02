// fwai: what really happens in fwai Bot's window, for which the tour of it makes way.
import type { EnvironmentThreadShell } from "../../state/shell.ts";
import { parseScopedThreadKey, scopedThreadKey } from "../../environment/scoped.ts";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";

export interface AgentWindowNews {
  /** Its conversation is as its computer has it: what comes later is new, not history on its way. */
  readonly loaded: boolean;
  /** A card in it waits for the user. */
  readonly asks: boolean;
  /** What fwai Bot said last. */
  readonly lastSaid: string | null;
}
const NO_NEWS = Atom.make<AgentWindowNews>({ loaded: false, asks: false, lastSaid: null });

type OfWindow<Value> = (ref: ScopedThreadRef) => Atom.Atom<Value>;

/** Without a window, no news. */
export function createAgentWindowNewsAtom(input: {
  readonly threadShellAtom: OfWindow<EnvironmentThreadShell | null>;
  readonly threadStatusAtom: OfWindow<string>;
  readonly jobAsksAtom: OfWindow<ReadonlyArray<{ readonly ask: { readonly ended?: unknown } }>>;
  /** The other lists its cards are made of. */
  readonly cardsAtoms: ReadonlyArray<OfWindow<ReadonlyArray<unknown>>>;
  readonly rowsAtom: OfWindow<
    ReadonlyArray<{ readonly item: { readonly type: string; readonly id: string } }>
  >;
}): (ref: ScopedThreadRef | null) => Atom.Atom<AgentWindowNews> {
  const family = Atom.family((key: string) => {
    const ref = parseScopedThreadKey(key)!;
    return Atom.make((get): AgentWindowNews => {
      const shell = get(input.threadShellAtom(ref));
      return {
        loaded: get(input.threadStatusAtom(ref)) === "live",
        asks:
          shell?.hasPendingApprovals === true ||
          shell?.hasPendingUserInput === true ||
          (shell?.pendingSubagentRequest ?? null) !== null ||
          get(input.jobAsksAtom(ref)).some(({ ask }) => ask.ended === undefined) ||
          input.cardsAtoms.some((cardsAtom) => get(cardsAtom(ref)).length > 0),
        lastSaid:
          get(input.rowsAtom(ref)).findLast(({ item }) => item.type === "assistant_message")?.item
            .id ?? null,
      };
    }).pipe(
      Atom.setIdleTTL(0),
      Atom.withEquality<AgentWindowNews>(
        (left, right) =>
          left.loaded === right.loaded &&
          left.asks === right.asks &&
          left.lastSaid === right.lastSaid,
      ),
      Atom.withLabel(`fwai-bot-tour:news:${key}`),
    );
  });
  return (ref) => (ref === null ? NO_NEWS : family(scopedThreadKey(ref)));
}
