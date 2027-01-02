// fwai: the rows each app draws a conversation from; fwai Bot's window shows only the conversation.
import type { OrchestrationV2ProjectedTurnItem, ScopedThreadRef } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";

import { parseScopedThreadKey, scopedThreadKey } from "../environment/scoped.ts";
import { type BotTurn, botTurns } from "../fwai/botJobs/botTurns.ts";
import { botWindowItems, worksUnasked } from "../fwai/botJobs/botWindow.ts";
import type { EnvironmentThreadStructure } from "./models.ts";

type Rows = ReadonlyArray<OrchestrationV2ProjectedTurnItem>;
export interface BotWindowTurns {
  /** Everything loaded, shown or not. */
  readonly items: Rows;
  readonly turns: ReadonlyArray<BotTurn>;
}
const NO_TURNS: BotWindowTurns = { items: [], turns: [] };

export function createBotWindowAtoms(input: {
  readonly isWindow: (get: Atom.AtomContext, ref: ScopedThreadRef) => boolean;
  /** Read on first use, so importing a caller never touches a partly mocked module. */
  readonly threads: () => {
    readonly quietThreadAtom: (
      ref: ScopedThreadRef,
    ) => Atom.Atom<EnvironmentThreadStructure | null>;
    readonly timelineVisibleTurnItemsAtom: (ref: ScopedThreadRef) => Atom.Atom<Rows>;
    /** The rows the app draws its conversation from. */
    readonly rowsAtom: (ref: ScopedThreadRef) => Atom.Atom<Rows>;
  };
}) {
  const rowsFamily = Atom.family((key: string) => {
    const ref = parseScopedThreadKey(key)!;
    return Atom.make((get) => {
      const rows = get(input.threads().rowsAtom(ref));
      return input.isWindow(get, ref) ? botWindowItems(rows) : rows;
    }).pipe(Atom.setIdleTTL(0), Atom.withLabel(`fwai-bot-window:rows:${key}`));
  });
  const quietFamily = Atom.family((key: string) => {
    const ref = parseScopedThreadKey(key)!;
    return Atom.make((get): boolean => {
      if (!input.isWindow(get, ref)) return false;
      const { quietThreadAtom, timelineVisibleTurnItemsAtom } = input.threads();
      const runs = get(quietThreadAtom(ref))?.projection.runs ?? [];
      return worksUnasked(runs, get(timelineVisibleTurnItemsAtom(ref)));
    }).pipe(Atom.setIdleTTL(0), Atom.withLabel(`fwai-bot-window:quiet:${key}`));
  });
  const turnsFamily = Atom.family((key: string) => {
    const ref = parseScopedThreadKey(key)!;
    return Atom.make((get): BotWindowTurns => {
      if (!input.isWindow(get, ref)) return NO_TURNS;
      const { quietThreadAtom, rowsAtom } = input.threads();
      const items = get(rowsAtom(ref));
      const turns = botTurns(items, get(quietThreadAtom(ref))?.projection.runs ?? []);
      // Until it says something, a turn no user asked for shows nothing at all.
      return { items, turns: get(quietFamily(key)) ? turns.filter((turn) => !turn.live) : turns };
    }).pipe(Atom.setIdleTTL(0), Atom.withLabel(`fwai-bot-window:turns:${key}`));
  });
  return {
    /** The window's turns with their thoughts and steps; none in any other thread. */
    turnsAtom: (ref: ScopedThreadRef) => turnsFamily(scopedThreadKey(ref)),
    /** The Bot works at something no user asked for and has said nothing yet. */
    quietAtom: (ref: ScopedThreadRef) => quietFamily(scopedThreadKey(ref)),
    /** The conversation's rows: all of them in any other thread. */
    shownRowsAtom: (ref: ScopedThreadRef) => rowsFamily(scopedThreadKey(ref)),
  };
}
