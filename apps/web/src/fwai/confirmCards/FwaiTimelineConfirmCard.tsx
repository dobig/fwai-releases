// fwai: a confirm card in its thread's timeline, drawn like the group's and the bell's instead of
// as a provider approval; answered with `fwai.confirmCards.answer`, by the owner only.
import { fwaiConfirmCardIdOf } from "@t3tools/client-runtime/state/fwai-confirm-cards";
import { use } from "react";

import { TimelineRowCtx } from "../../components/chat/timelineRowContext";
import type { PendingApproval } from "../../session-logic";
import { FwaiConfirmCardView } from "./FwaiConfirmCardView";
import {
  useFwaiCanAnswerConfirmCards,
  useFwaiConfirmCardAnswer,
  useFwaiConfirmCards,
} from "./useFwaiConfirmCards";

/** Whether the timeline approval is a confirm card, which `TimelineCard` draws. */
export const isCard = (approval: Pick<PendingApproval, "requestId">) =>
  fwaiConfirmCardIdOf(approval.requestId) !== null;

export function TimelineCard(props: { readonly approval: PendingApproval }) {
  const { threadRef } = use(TimelineRowCtx);
  const environmentId = threadRef?.environmentId ?? null;
  const cards = useFwaiConfirmCards(environmentId);
  const canAnswer = useFwaiCanAnswerConfirmCards(environmentId);
  const { respond, busy } = useFwaiConfirmCardAnswer(environmentId);
  const cardId = fwaiConfirmCardIdOf(props.approval.requestId);
  const card = cards.find((entry) => entry.cardId === cardId);
  if (card === undefined) return null;
  return (
    <FwaiConfirmCardView
      className="my-1.5"
      card={card}
      canAnswer={canAnswer}
      busy={busy.includes(card.cardId)}
      onAnswer={(decision) => void respond(card, decision)}
    />
  );
}
