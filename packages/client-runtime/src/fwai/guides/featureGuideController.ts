// fwai: decides when a guide shows, for web, desktop and mobile. A guide counts as seen the moment
// it is on screen: the mark is stored on this device first, and only then can the user see or press
// anything, so no crash or restart brings it back.
import type { FeatureGuideEnd, FeatureGuideSeen } from "@t3tools/contracts/fwai/relayApi";

import type { FeatureGuide, FeatureGuideAudience, FeatureGuideContext } from "./featureGuides.ts";
import {
  type FeatureGuideMarks,
  guideMarks,
  isSeenByAccount,
  isSeenHere,
  isShownOn,
  unsentMarks,
  withoutUnsent,
  withSeenHere,
} from "./featureGuideMarks.ts";

export interface FeatureGuideStore {
  /** Rejects when what is stored cannot be read. */
  readonly read: () => Promise<FeatureGuideMarks>;
  /**
   * Replaces the marks in one step no other window can come between; `change` answers null to
   * leave them. Resolves once they are on disk, with whether they changed.
   */
  readonly update: (
    change: (marks: FeatureGuideMarks) => FeatureGuideMarks | null,
  ) => Promise<boolean>;
}

export interface FeatureGuideRelay {
  /** `unsupported`: this relay keeps no marks. `unreachable`: it could not say. */
  readonly list: (
    account: string,
  ) => Promise<ReadonlyArray<FeatureGuideSeen> | "unsupported" | "unreachable">;
  /** Whether the relay has it now. */
  readonly mark: (account: string, seen: FeatureGuideSeen) => Promise<boolean>;
}

export interface FeatureGuideConditions {
  /** `loading` until the client knows who is signed in; null when nobody is. */
  readonly account: { readonly id: string | null } | "loading";
  readonly context: FeatureGuideContext;
  /** The app is in front and nothing else has the screen: onboarding, a sign-in, a dialog. */
  readonly clear: boolean;
}

/** `shown` false: the client puts it together out of sight and calls `onScreen`. */
export interface FeatureGuideShowing<Guide extends FeatureGuide = FeatureGuide> {
  readonly guide: Guide;
  readonly shown: boolean;
  /** The user comes from its `introducedBy`, so it starts after its beginning. */
  readonly introduced: boolean;
}

const WAITING: FeatureGuideConditions = {
  account: "loading",
  context: { agentOn: false, agentInvitable: false, agentJobs: "unknown" },
  clear: false,
};

const conditionsKey = ({ account, context, clear }: FeatureGuideConditions) =>
  JSON.stringify([account, context, clear]);

export function createFeatureGuideController<Guide extends FeatureGuide>(options: {
  readonly guides: ReadonlyArray<Guide>;
  readonly end: FeatureGuideEnd;
  readonly store: FeatureGuideStore;
  readonly relay: FeatureGuideRelay;
  /** Loads the guide's content; a rejection leaves the guide for another time. */
  readonly prepare: (guide: Guide) => Promise<void>;
  /**
   * Asked last, for a guide whose condition may have changed where the client has not heard of it
   * yet. False, or a rejection, leaves the guide for another time.
   */
  readonly confirm?: (guide: Guide) => Promise<boolean>;
  /** What may cover the screen without the client's conditions knowing, such as any dialog. */
  readonly cover?: {
    readonly present: () => boolean;
    readonly gone: () => Promise<void>;
  };
}) {
  const { cover, end, relay, store } = options;
  let conditions = WAITING;
  let showing: FeatureGuideShowing<Guide> | null = null;
  let claiming = false;
  let attempt = 0;
  /** A condition changed while a guide was up, which kept another from showing. */
  let missed = false;
  let sending: Promise<void> | null = null;
  let known: { readonly account: string; readonly seen: ReadonlyArray<FeatureGuideSeen> } | null =
    null;
  /** Marks of what was on screen since the app was opened, for the account signed in. */
  let shownThisRun: ReadonlyArray<string> = [];
  /** The guides whose last button turned something on, or is about to, in the same span. */
  let pressedThisRun: ReadonlyArray<string> = [];
  const listeners = new Set<() => void>();

  const show = (next: typeof showing) => {
    if (showing === next) return;
    showing = next;
    for (const listener of listeners) listener();
  };

  /** Marks the relay has not taken, one at a time; what fails waits for the next check. */
  const send = (account: string) => {
    sending ??= (async () => {
      for (const guideId of unsentMarks(await store.read(), account)) {
        if (await relay.mark(account, { guideId, end })) {
          await store.update((marks) => withoutUnsent(marks, account, guideId));
        }
      }
    })()
      .catch(() => undefined)
      .finally(() => (sending = null));
    return sending;
  };

  const isWanted = async (guide: Guide, account: string | null): Promise<boolean> => {
    const here = await store.read();
    // A mark is never taken back, so what the relay said before still counts.
    const elsewhere = account !== null && known?.account === account ? known.seen : [];
    const seenFor = (audience: FeatureGuideAudience) => (id: string) =>
      isSeenHere(here, account, id) || isSeenByAccount({ id, audience }, end, elsewhere);
    return (
      !guideMarks(guide).some(seenFor(guide.audience)) &&
      guide.mayShow(conditions.context, {
        seen: seenFor("each"),
        seenAnywhere: seenFor("either"),
        shownThisRun: (id) => shownThisRun.includes(id),
      })
    );
  };

  const find = async (account: string | null): Promise<Guide | null> => {
    for (const guide of options.guides) {
      if (!isShownOn(guide, end) || !(await isWanted(guide, account))) continue;
      try {
        await options.prepare(guide);
      } catch {
        continue;
      }
      if (account !== null) {
        // Asked late, so what another device showed meanwhile still counts.
        const seen = await relay.list(account);
        if (seen === "unreachable") return null;
        if (seen !== "unsupported") {
          known = { account, seen };
          if (!(await isWanted(guide, account))) continue;
        }
      }
      try {
        if (options.confirm === undefined || (await options.confirm(guide))) return guide;
      } catch {
        continue;
      }
    }
    return null;
  };

  /** Looks for a guide to show; the client calls it again when the app is back online. */
  const check = async (): Promise<void> => {
    const mine = ++attempt;
    const { account, clear } = conditions;
    if (account === "loading") return;
    if (account.id !== null) void send(account.id);
    if (!clear || showing !== null) return;
    const guide = await find(account.id).catch(() => null);
    if (mine !== attempt || guide === null) return;
    if (cover?.present() !== true) {
      const { introducedBy } = guide;
      const introduced = introducedBy !== undefined && pressedThisRun.includes(introducedBy);
      return show({ guide, shown: false, introduced });
    }
    await cover.gone();
    if (mine === attempt) await check();
  };

  return {
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    getSnapshot: () => showing,
    check,
    setConditions: (next: FeatureGuideConditions) => {
      if (conditionsKey(next) === conditionsKey(conditions)) return;
      const switched =
        JSON.stringify(next.account) !== JSON.stringify(conditions.account) &&
        conditions.account !== "loading";
      conditions = next;
      if (switched) shownThisRun = pressedThisRun = [];
      // Not on screen yet, so nothing is lost; on screen it stays until the user is done with it.
      if (switched || (showing?.shown === false && !claiming)) show(null);
      missed = showing !== null;
      void check();
    },
    /** The guide is laid out and only has to be revealed: marks it, then shows it. */
    onScreen: async () => {
      const { account } = conditions;
      const pending = showing;
      if (pending === null || pending.shown || claiming || account === "loading") return;
      claiming = true;
      // Without a stored mark it would come back, so it does not show at all.
      const first = await store
        .update((marks) => withSeenHere(marks, account.id, guideMarks(pending.guide)))
        .catch(() => false);
      claiming = false;
      if (first) shownThisRun = [...shownThisRun, ...guideMarks(pending.guide)];
      if (showing === pending) show(first ? { ...pending, shown: true } : null);
      if (first && account.id !== null) await send(account.id);
    },
    /**
     * The last button of a guide that turns something on. Told at the press, for what it turns on may
     * bring the next guide before it is done; and again with false when it did not turn on.
     */
    pressed: (guideId: Guide["id"], on: boolean) => {
      pressedThisRun = [...pressedThisRun.filter((id) => id !== guideId), ...(on ? [guideId] : [])];
    },
    /** The user finished or skipped it, or its content failed. */
    close: () => {
      const next = missed && showing?.shown === true;
      missed = false;
      show(null);
      if (next) void check();
    },
  };
}

export type FeatureGuideController<Guide extends FeatureGuide = FeatureGuide> = ReturnType<
  typeof createFeatureGuideController<Guide>
>;
