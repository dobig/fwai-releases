// fwai: confirm cards drawn on their own, outside a thread's timeline: a group bot's cards in the
// group for the bot's owner (the permissions design §11 item 2), and a child thread's cards in its
// parent's view. The answer goes to the environment that holds the card.
import { useAtomValue } from "@effect/atom-react";
import {
  FWAI_CONFIRM_CARD_COPY,
  fwaiConfirmCardLineItems,
  fwaiConfirmCardNote,
  fwaiConfirmCardsOfDelivery,
  fwaiConfirmCardsOfDescendants,
  fwaiConfirmCardToolLabel,
  fwaiConfirmCardTruncatedText,
} from "@t3tools/client-runtime/state/fwai-confirm-cards";
import { PUSH_HOOKS_APPROVAL_QUESTION } from "@t3tools/client-runtime/state/thread-requests";
import type { EnvironmentId, FwaiConfirmCard, ScopedThreadRef } from "@t3tools/contracts";
import { T, useMessages, Var } from "gt-react";
import { ShieldAlertIcon } from "lucide-react";

import { PushHooksApprovalDetails } from "../../components/chat/PushHooksApprovalDetails";
import { Button } from "../../components/ui/button";
import { environmentThreadShells } from "../../state/threads";
import {
  useFwaiCanAnswerConfirmCards,
  useFwaiConfirmCardAnswer,
  useFwaiConfirmCards,
} from "./useFwaiConfirmCards";

function FwaiConfirmCardList(props: {
  readonly environmentId: EnvironmentId;
  readonly cards: ReadonlyArray<FwaiConfirmCard>;
  readonly titleOf?: (card: FwaiConfirmCard) => string | undefined;
  readonly className: string;
}) {
  const m = useMessages();
  const canAnswer = useFwaiCanAnswerConfirmCards(props.environmentId);
  const { respond, busy } = useFwaiConfirmCardAnswer(props.environmentId);
  if (props.cards.length === 0) return null;
  return (
    <div className={props.className} data-fwai-confirm-cards="">
      {props.cards.map((card) => {
        const title = props.titleOf?.(card);
        const note = fwaiConfirmCardNote(card, m);
        const cut = fwaiConfirmCardTruncatedText(card, m);
        const disabled = !canAnswer || busy.includes(card.cardId);
        return (
          <div
            key={card.cardId}
            className="flex flex-col gap-1.5 rounded-lg border border-warning/40 bg-warning/8 px-3 py-2 text-xs"
            data-fwai-confirm-card={card.cardId}
          >
            <div className="flex items-center gap-1.5 font-medium text-foreground">
              <ShieldAlertIcon aria-hidden className="size-3.5 text-warning-foreground" />
              {title === undefined ? (
                <span>{m(FWAI_CONFIRM_CARD_COPY.title)}</span>
              ) : (
                <span>
                  <T>
                    Approval needed from <Var>{title}</Var>
                  </T>
                </span>
              )}
              <span className="font-mono text-muted-foreground">
                {fwaiConfirmCardToolLabel(card)}
              </span>
            </div>
            {fwaiConfirmCardLineItems(card, m).map((line) => (
              <span key={line.id} className="text-pretty text-muted-foreground">
                {line.text}
              </span>
            ))}
            {card.pushHooks === undefined ? null : (
              <>
                <span className="text-foreground">{m(PUSH_HOOKS_APPROVAL_QUESTION)}</span>
                <PushHooksApprovalDetails pushHooks={card.pushHooks} />
              </>
            )}
            {card.pushHooks === undefined ? (
              <pre className="max-h-40 overflow-auto rounded bg-muted/50 p-1.5 font-mono text-2xs break-all whitespace-pre-wrap">
                {card.arguments}
              </pre>
            ) : null}
            {cut === null ? null : <span className="text-warning-foreground">{cut}</span>}
            {note === null ? null : <span className="text-muted-foreground italic">{note}</span>}
            <div className="flex items-center gap-2">
              <Button
                size="micro"
                disabled={disabled}
                onClick={() => void respond(card, "approve")}
              >
                {m(FWAI_CONFIRM_CARD_COPY.approve)}
              </Button>
              <Button
                size="micro"
                variant="outline"
                disabled={disabled}
                onClick={() => void respond(card, "deny")}
              >
                {m(FWAI_CONFIRM_CARD_COPY.deny)}
              </Button>
              {canAnswer ? null : (
                <span className="text-muted-foreground">
                  <T>Waiting for the owner</T>
                </span>
              )}
            </div>
          </div>
        );
      })}
    </div>
  );
}

/** In the group, under a bot's waiting request: drawn only for the bot's owner. */
export function FwaiGroupConfirmCards(props: {
  readonly environmentId: EnvironmentId;
  readonly deliveryId: string;
}) {
  const cards = fwaiConfirmCardsOfDelivery(
    useFwaiConfirmCards(props.environmentId),
    props.deliveryId,
  );
  return (
    <FwaiConfirmCardList
      environmentId={props.environmentId}
      cards={cards}
      className="mt-1.5 flex max-w-xl flex-col gap-1.5"
    />
  );
}

function FwaiDescendantConfirmCards(props: {
  readonly threadRef: ScopedThreadRef;
  readonly cards: ReadonlyArray<FwaiConfirmCard>;
}) {
  const threads = useAtomValue(
    environmentThreadShells.environmentThreadsAtom(props.threadRef.environmentId),
  );
  const entries = fwaiConfirmCardsOfDescendants(props.cards, threads, props.threadRef.threadId);
  if (entries.length === 0) return null;
  const titles = new Map(entries.map(({ card, title }) => [card.cardId, title]));
  return (
    <FwaiConfirmCardList
      environmentId={props.threadRef.environmentId}
      cards={entries.map(({ card }) => card)}
      titleOf={(card) => titles.get(card.cardId)}
      className="mb-2 flex max-h-80 flex-col gap-2 overflow-auto"
    />
  );
}

/**
 * Above a thread's composer: the cards its descendants wait on, so the parent can answer. Thread
 * shells are read only while the environment holds cards.
 */
export function FwaiChildThreadConfirmCards(props: { readonly threadRef: ScopedThreadRef | null }) {
  const cards = useFwaiConfirmCards(props.threadRef?.environmentId ?? null);
  if (props.threadRef === null || cards.length === 0) return null;
  return <FwaiDescendantConfirmCards threadRef={props.threadRef} cards={cards} />;
}
