// fwai: confirm cards on mobile, one subscription per environment for every screen that shows
// them, and the group AI approvals waiting for this account across its own connected
// environments, for the Inbox (pushed, never polled; no cloud environment needed).
import {
  createFwaiConfirmCardAtoms,
  fwaiConfirmCardFixtureAtom,
  fwaiGroupApprovalCards,
  withFwaiConfirmCardFixture,
} from "@t3tools/client-runtime/state/fwai-confirm-cards";
import type { EnvironmentId, FwaiConfirmCard } from "@t3tools/contracts";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { Atom } from "effect/reactivity";

import { connectionAtomRuntime } from "../../connection/runtime";
import { environmentPresentations } from "../../state/presentation";
import { sharedEnvironmentAtom } from "../../state/sharing";
import { fwaiCloudConfigured } from "../fwaiCloud";

export const fwaiConfirmCards = createFwaiConfirmCardAtoms(connectionAtomRuntime);

export interface FwaiGroupApproval {
  readonly environmentId: EnvironmentId;
  readonly card: FwaiConfirmCard;
}

/** Oldest first; shared environments are someone else's, and an older server holds none. */
export const fwaiGroupApprovalsAtom = Atom.make((get): ReadonlyArray<FwaiGroupApproval> => {
  const fixture = get(fwaiConfirmCardFixtureAtom);
  const approvals: Array<FwaiGroupApproval> = [];
  for (const [environmentId, presentation] of get(environmentPresentations.presentationsAtom)) {
    if (presentation.connection.phase !== "connected") continue;
    if (get(sharedEnvironmentAtom(environmentId))) continue;
    const result = get(fwaiConfirmCards.cards({ environmentId, input: {} }));
    const cards = withFwaiConfirmCardFixture(
      AsyncResult.isSuccess(result) ? result.value : [],
      environmentId,
      fixture,
    );
    for (const card of fwaiGroupApprovalCards(cards)) approvals.push({ environmentId, card });
  }
  return approvals.sort((left, right) => left.card.createdAt.localeCompare(right.card.createdAt));
}).pipe(Atom.withLabel("fwai-confirm-cards:group-approvals"));

/** The Inbox shows with a cloud environment, and whenever a group AI waits for this account. */
export const fwaiInboxOfferedAtom = Atom.make(
  (get) => fwaiCloudConfigured() || get(fwaiGroupApprovalsAtom).length > 0,
).pipe(Atom.withLabel("fwai-inbox:offered"));
