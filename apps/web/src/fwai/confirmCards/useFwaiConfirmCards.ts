// fwai: a thread's confirm cards (the permissions design §7c) read as ordinary approvals in its
// timeline, answered with `fwai.confirmCards.answer`; only the environment's owner can.
import { useAtomValue } from "@effect/atom-react";
import {
  answerFwaiConfirmCardFixture,
  fwaiConfirmCardAccess,
  fwaiConfirmCardAnswerFailure,
  fwaiConfirmCardDecisionOf,
  fwaiConfirmCardFixtureAtom,
  fwaiConfirmCardIdOf,
  fwaiConfirmCardPendingApproval,
  fwaiConfirmCardsOfThread,
  withFwaiConfirmCardFixture,
} from "@t3tools/client-runtime/state/fwai-confirm-cards";
import type {
  EnvironmentId,
  FwaiConfirmCard,
  FwaiConfirmCardDecision,
  ProviderApprovalDecision,
  RuntimeRequestId,
  ScopedThreadRef,
} from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import { useMessages } from "gt-react";
import { type ComponentProps, useState } from "react";

import type { MessagesTimeline } from "../../components/chat/MessagesTimeline";
import { toastManager } from "../../components/ui/toast";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { isSharedEnvironmentAtom } from "../../state/sharing";
import { useAtomCommand } from "../../state/use-atom-command";
import { fwaiConfirmCards } from "./confirmCardsState";

type TimelineProps = ComponentProps<typeof MessagesTimeline>;
type ApprovalProps = Pick<
  TimelineProps,
  "pendingApprovals" | "respondingRequestIds" | "onRespondToApproval"
>;

const QUIET = { reportFailure: false } as const;
const NONE: ReadonlyArray<FwaiConfirmCard> = [];
const NO_CARDS = Atom.make(AsyncResult.success(NONE));
const NO_ENVIRONMENT = Atom.make(false);

/** Every card waiting in the environment; none in an environment shared with this account. */
export function useFwaiConfirmCards(
  environmentId: EnvironmentId | null,
): ReadonlyArray<FwaiConfirmCard> {
  const shared = useAtomValue(
    environmentId === null ? NO_ENVIRONMENT : isSharedEnvironmentAtom(environmentId),
  );
  const result = useAtomValue(
    environmentId === null || shared
      ? NO_CARDS
      : fwaiConfirmCards.cards({ environmentId, input: {} }),
  );
  const fixture = useAtomValue(fwaiConfirmCardFixtureAtom);
  const cards = AsyncResult.isSuccess(result) ? result.value : NONE;
  return environmentId === null || shared
    ? cards
    : withFwaiConfirmCardFixture(cards, environmentId, fixture);
}

/** Whether this session may answer the environment's cards: its owner, paired to operate. */
export function useFwaiCanAnswerConfirmCards(environmentId: EnvironmentId | null): boolean {
  const permitted = useAtomValue(
    environmentId === null ? NO_ENVIRONMENT : fwaiConfirmCards.answer.permissionAtom(environmentId),
  );
  const shared = useAtomValue(
    environmentId === null ? NO_ENVIRONMENT : isSharedEnvironmentAtom(environmentId),
  );
  return fwaiConfirmCardAccess({
    canOperate: true,
    canAnswer: permitted,
    sharedEnvironment: shared,
  }).canRespond;
}

/** Sends one answer, and says so when it does not arrive (the card is gone, or offline). */
function useSendAnswer() {
  const m = useMessages();
  const answer = useAtomCommand(fwaiConfirmCards.answer, QUIET);
  return async (
    environmentId: EnvironmentId,
    card: Pick<FwaiConfirmCard, "cardId">,
    decision: FwaiConfirmCardDecision,
  ) => {
    const fixture = answerFwaiConfirmCardFixture(
      appAtomRegistry.get(fwaiConfirmCardFixtureAtom),
      card.cardId,
      decision,
    );
    if (fixture !== null) {
      appAtomRegistry.set(fwaiConfirmCardFixtureAtom, fixture);
      return AsyncResult.success(undefined);
    }
    const result = await answer({ environmentId, input: { cardId: card.cardId, decision } });
    const failure = fwaiConfirmCardAnswerFailure(result, m);
    if (failure !== null) toastManager.add({ type: "error", title: failure });
    return result;
  };
}

/** Answers one card; `busy` lists the cards whose answer is on its way. */
export function useFwaiConfirmCardAnswer(environmentId: EnvironmentId | null) {
  const send = useSendAnswer();
  const [busy, setBusy] = useState<ReadonlyArray<string>>([]);
  const respond = async (card: FwaiConfirmCard, decision: FwaiConfirmCardDecision) => {
    if (environmentId === null) return undefined;
    setBusy((ids) => [...ids, card.cardId]);
    const result = await send(environmentId, card, decision);
    setBusy((ids) => ids.filter((id) => id !== card.cardId));
    return result;
  };
  return { respond, busy };
}

/** The timeline props that carry the thread's cards beside its other approvals. */
export function useFwaiConfirmCardTimeline(
  threadRef: ScopedThreadRef | null,
  timeline: Partial<ApprovalProps>,
): Partial<ApprovalProps> {
  const m = useMessages();
  const cards = useFwaiConfirmCards(threadRef?.environmentId ?? null);
  const send = useSendAnswer();
  const [responding, setResponding] = useState<ReadonlyArray<RuntimeRequestId>>([]);
  const mine = threadRef === null ? NONE : fwaiConfirmCardsOfThread(cards, threadRef.threadId);
  if (threadRef === null || mine.length === 0) return {};
  const { environmentId } = threadRef;
  const respond = timeline.onRespondToApproval;
  return {
    pendingApprovals: [
      ...(timeline.pendingApprovals ?? []),
      ...mine.map((card) => fwaiConfirmCardPendingApproval(card, m)),
    ],
    respondingRequestIds: [...(timeline.respondingRequestIds ?? []), ...responding],
    ...(respond === undefined
      ? {}
      : {
          onRespondToApproval: async (
            requestId: RuntimeRequestId,
            decision: ProviderApprovalDecision,
          ) => {
            const cardId = fwaiConfirmCardIdOf(requestId);
            if (cardId === null) return respond(requestId, decision);
            setResponding((ids) => [...ids, requestId]);
            const result = await send(
              environmentId,
              { cardId },
              fwaiConfirmCardDecisionOf(decision),
            );
            setResponding((ids) => ids.filter((id) => id !== requestId));
            return result;
          },
        }),
  };
}
