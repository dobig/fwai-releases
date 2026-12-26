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
import { InfoIcon, ShieldAlertIcon } from "lucide-react";
import { useMessages } from "gt-react";
import { type ReactNode, useState } from "react";

import { PushHooksApprovalDetails } from "../../components/chat/PushHooksApprovalDetails";
import { Button } from "../../components/ui/button";
import { cn } from "../../lib/utils";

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
    <div
      role="group"
      aria-label={fwaiConfirmCardTitle(card, m)}
      className={cn(
        "flex min-w-0 flex-col gap-1.5 rounded-lg border border-warning/40 bg-warning/8 px-3 py-2 text-xs",
        props.className,
      )}
      data-fwai-confirm-card={card.cardId}
    >
      <div className="flex min-w-0 items-center gap-1.5 font-medium text-foreground">
        <ShieldAlertIcon aria-hidden className="size-3.5 shrink-0 text-warning-foreground" />
        <span className="min-w-0 flex-1 truncate">
          {props.title ?? fwaiConfirmCardTitle(card, m)}
        </span>
        <Button
          size="icon-micro"
          variant="ghost"
          aria-label={detailsLabel}
          aria-expanded={open}
          title={detailsLabel}
          onClick={() => setOpen((value) => !value)}
        >
          <InfoIcon />
        </Button>
      </div>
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
      {open ? (
        <div className="flex min-w-0 flex-col gap-1 rounded-md border border-border/60 bg-background/60 p-2">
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
      <div className="flex flex-wrap items-center gap-2">
        <Button size="micro" disabled={disabled} onClick={() => props.onAnswer("approve")}>
          {m(FWAI_CONFIRM_CARD_COPY.approve)}
        </Button>
        {fwaiConfirmCardAllowsForRun(card) ? (
          <Button
            size="micro"
            variant="outline"
            disabled={disabled}
            onClick={() => props.onAnswer("approve_for_run")}
          >
            {m(FWAI_CONFIRM_CARD_COPY.approveForRun)}
          </Button>
        ) : null}
        <Button
          size="micro"
          variant="outline"
          disabled={disabled}
          onClick={() => props.onAnswer("deny")}
        >
          {m(FWAI_CONFIRM_CARD_COPY.deny)}
        </Button>
        {props.canAnswer ? null : (
          <span className="text-muted-foreground">{m(FWAI_CONFIRM_CARD_COPY.waitingFor)}</span>
        )}
      </div>
    </div>
  );
}
