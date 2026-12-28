// fwai: one confirm card, drawn the same in a thread's timeline, in the group under its request,
// and in the notification bell: who asked for what, what it needs, the answers, and behind ⓘ the
// tool, its arguments and the AI's own note.
import {
  FWAI_CONFIRM_CARD_COPY,
  fwaiConfirmCardAllowsForRun,
  fwaiConfirmCardDetails,
  fwaiConfirmCardLineItems,
  fwaiConfirmCardTitle,
} from "@t3tools/client-runtime/state/fwai-confirm-cards";
import { PUSH_HOOKS_APPROVAL_QUESTION } from "@t3tools/client-runtime/state/thread-requests";
import type { FwaiConfirmCard, FwaiConfirmCardDecision } from "@t3tools/contracts";
import { InfoIcon } from "lucide-react";
import { useMessages } from "gt-react";
import { type ReactNode, useState } from "react";

import { PushHooksApprovalDetails } from "../../components/chat/PushHooksApprovalDetails";
import { Button } from "../../components/ui/button";
import { cn } from "../../lib/utils";
import {
  FwaiDecisionCard,
  FwaiDecisionCardActions,
  FwaiDecisionCardBox,
  FwaiDecisionMoreMenu,
} from "../decisionCard/FwaiDecisionCard";

export function FwaiConfirmCardView(props: {
  readonly card: FwaiConfirmCard;
  readonly canAnswer: boolean;
  readonly busy: boolean;
  readonly onAnswer: (decision: FwaiConfirmCardDecision) => void;
  /** In place of the card's own title, e.g. the child thread that holds it. */
  readonly title?: ReactNode;
  readonly className?: string;
}) {
  const m = useMessages();
  const [open, setOpen] = useState(false);
  const { card } = props;
  const details = fwaiConfirmCardDetails(card, m);
  const disabled = !props.canAnswer || props.busy;
  const detailsLabel = m(FWAI_CONFIRM_CARD_COPY.details);
  return (
    <FwaiDecisionCard
      kind="approval"
      aria-label={fwaiConfirmCardTitle(card, m)}
      title={props.title ?? fwaiConfirmCardTitle(card, m)}
      trailing={
        <Button
          size="icon-xs"
          variant="ghost-muted"
          aria-label={detailsLabel}
          aria-expanded={open}
          title={detailsLabel}
          onClick={() => setOpen((value) => !value)}
        >
          <InfoIcon />
        </Button>
      }
      className={props.className}
      data-fwai-confirm-card={card.cardId}
    >
      <FwaiDecisionCardBox>
        {fwaiConfirmCardLineItems(card, m).map((line) => (
          <span
            key={line.id}
            className={cn(
              "text-pretty wrap-anywhere select-text",
              line.id === "requester" ? "text-foreground" : "text-muted-foreground",
            )}
          >
            {line.text}
          </span>
        ))}
        {card.pushHooks === undefined ? null : (
          <>
            <span className="text-foreground">{m(PUSH_HOOKS_APPROVAL_QUESTION)}</span>
            <PushHooksApprovalDetails pushHooks={card.pushHooks} />
          </>
        )}
      </FwaiDecisionCardBox>
      {open ? (
        <div className="flex min-w-0 flex-col gap-1 rounded-lg border border-border/60 bg-muted/40 px-2.5 py-2">
          <span className="font-mono text-muted-foreground">{details.tool}</span>
          {card.pushHooks === undefined ? (
            <pre className="max-h-40 overflow-auto font-mono text-2xs break-all whitespace-pre-wrap select-text">
              {details.arguments}
            </pre>
          ) : null}
          {details.cut === null ? null : (
            <span className="text-warning-foreground">{details.cut}</span>
          )}
          {details.note === null ? null : (
            <span className="text-muted-foreground italic select-text">{details.note}</span>
          )}
        </div>
      ) : null}
      <FwaiDecisionCardActions
        status={props.canAnswer ? null : m(FWAI_CONFIRM_CARD_COPY.waitingFor)}
      >
        <Button
          size="sm-multiline"
          variant="outline"
          disabled={disabled}
          onClick={() => props.onAnswer("deny")}
        >
          {m(FWAI_CONFIRM_CARD_COPY.deny)}
        </Button>
        <Button size="sm-multiline" disabled={disabled} onClick={() => props.onAnswer("approve")}>
          {m(FWAI_CONFIRM_CARD_COPY.approve)}
        </Button>
        {fwaiConfirmCardAllowsForRun(card) ? (
          <FwaiDecisionMoreMenu
            disabled={disabled}
            items={[
              {
                key: "approve_for_run",
                label: m(FWAI_CONFIRM_CARD_COPY.approveForRun),
                onClick: () => props.onAnswer("approve_for_run"),
              },
            ]}
          />
        ) : null}
      </FwaiDecisionCardActions>
    </FwaiDecisionCard>
  );
}
