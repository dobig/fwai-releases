// fwai: every group AI approval waiting for this account, from each of its own environments'
// confirm cards (pushed, never polled), for the notification bell. No cloud environment needed.
import {
  fwaiConfirmCardFixtureAtom,
  fwaiGroupApprovalCards,
  withFwaiConfirmCardFixture,
} from "@t3tools/client-runtime/state/fwai-confirm-cards";
import type { EnvironmentId, FwaiConfirmCard } from "@t3tools/contracts";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { Atom } from "effect/reactivity";

import { isSharedEnvironmentAtom } from "../../state/sharing";
import { liveShellEnvironmentIdsAtom } from "../../state/shell";
import { fwaiConfirmCards } from "./confirmCardsState";

export interface FwaiGroupApproval {
  readonly environmentId: EnvironmentId;
  readonly card: FwaiConfirmCard;
}

/** Oldest first; shared environments are someone else's, and an older server holds none. */
export const fwaiGroupApprovalsAtom = Atom.make((get): ReadonlyArray<FwaiGroupApproval> => {
  const fixture = get(fwaiConfirmCardFixtureAtom);
  return [...get(liveShellEnvironmentIdsAtom)]
    .filter((environmentId) => !get(isSharedEnvironmentAtom(environmentId)))
    .flatMap((environmentId) => {
      const result = get(fwaiConfirmCards.cards({ environmentId, input: {} }));
      const cards = withFwaiConfirmCardFixture(
        AsyncResult.isSuccess(result) ? result.value : [],
        environmentId,
        fixture,
      );
      return fwaiGroupApprovalCards(cards).map((card) => ({ environmentId, card }));
    })
    .toSorted((left, right) => left.card.createdAt.localeCompare(right.card.createdAt));
}).pipe(Atom.withLabel("fwai-confirm-cards:group-approvals"));
