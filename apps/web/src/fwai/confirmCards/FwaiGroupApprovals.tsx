// fwai: the bell's group AI approvals: each card as the group and the thread draw it, answered in
// place, with a way into the thread it waits in. They go as soon as they are answered or end.
import type { EnvironmentId, FwaiConfirmCard } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { T } from "gt-react";

import { Button } from "../../components/ui/button";
import { FwaiConfirmCardView } from "./FwaiConfirmCardView";
import type { FwaiGroupApproval } from "./groupApprovalsState";
import { useFwaiCanAnswerConfirmCards, useFwaiConfirmCardAnswer } from "./useFwaiConfirmCards";

function GroupApproval(props: {
  readonly environmentId: EnvironmentId;
  readonly card: FwaiConfirmCard;
  readonly onOpen: () => void;
}) {
  const navigate = useNavigate();
  const canAnswer = useFwaiCanAnswerConfirmCards(props.environmentId);
  const { respond, busy } = useFwaiConfirmCardAnswer(props.environmentId);
  return (
    <li className="flex flex-col gap-1 border-b px-4 py-3 last:border-b-0">
      <FwaiConfirmCardView
        card={props.card}
        canAnswer={canAnswer}
        busy={busy.includes(props.card.cardId)}
        onAnswer={(decision) => void respond(props.card, decision)}
      />
      <Button
        size="xs"
        variant="link"
        className="self-start"
        onClick={() => {
          props.onOpen();
          void navigate({
            to: "/$environmentId/$threadId",
            params: { environmentId: props.environmentId, threadId: props.card.threadId },
          });
        }}
      >
        <T>Open thread</T>
      </Button>
    </li>
  );
}

export function FwaiGroupApprovals(props: {
  readonly approvals: ReadonlyArray<FwaiGroupApproval>;
  readonly onOpen: () => void;
}) {
  if (props.approvals.length === 0) return null;
  return (
    <ul className="flex flex-col border-b last:border-b-0" data-fwai-group-approvals="">
      {props.approvals.map(({ environmentId, card }) => (
        <GroupApproval
          key={`${environmentId}/${card.cardId}`}
          environmentId={environmentId}
          card={card}
          onOpen={props.onOpen}
        />
      ))}
    </ul>
  );
}
