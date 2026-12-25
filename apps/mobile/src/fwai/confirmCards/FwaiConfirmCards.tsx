// fwai: confirm cards (the permissions design §7c) on mobile: a thread's cards as ordinary
// approvals above its composer, its child threads' cards there too, and a group bot's cards in
// the group for the bot's owner. The answer goes to `fwai.confirmCards.answer`; only the
// environment's owner can give it, and an environment shared with this account shows none.
import { useAtomValue } from "@effect/atom-react";
import {
  createFwaiConfirmCardAtoms,
  fwaiConfirmCardAccess,
  fwaiConfirmCardAnswerFailure,
  fwaiConfirmCardIdOf,
  fwaiConfirmCardLineItems,
  fwaiConfirmCardPendingApproval,
  fwaiConfirmCardsOfDelivery,
  fwaiConfirmCardsOfDescendants,
  fwaiConfirmCardsOfThread,
} from "@t3tools/client-runtime/state/fwai-confirm-cards";
import type {
  EnvironmentId,
  FwaiConfirmCard,
  ProviderApprovalDecision,
  RuntimeRequestId,
  ScopedThreadRef,
} from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import { T, useMessages, Var } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { connectionAtomRuntime } from "../../connection/runtime";
import { PendingApprovalCard } from "../../features/threads/PendingApprovalCard";
import { useIsSharedEnvironment } from "../../state/sharing";
import { environmentThreadShells } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";

export const fwaiConfirmCards = createFwaiConfirmCardAtoms(connectionAtomRuntime);

const QUIET = { reportFailure: false } as const;
const NONE: ReadonlyArray<FwaiConfirmCard> = [];
const NO_CARDS = Atom.make(AsyncResult.success(NONE));

function useCards(environmentId: EnvironmentId | null): ReadonlyArray<FwaiConfirmCard> {
  const shared = useIsSharedEnvironment(environmentId);
  const result = useAtomValue(
    environmentId === null || shared
      ? NO_CARDS
      : fwaiConfirmCards.cards({ environmentId, input: {} }),
  );
  return AsyncResult.isSuccess(result) ? result.value : NONE;
}

function useCanAnswer(environmentId: EnvironmentId): boolean {
  const permitted = useAtomValue(fwaiConfirmCards.answer.permissionAtom(environmentId));
  const shared = useIsSharedEnvironment(environmentId);
  return fwaiConfirmCardAccess({
    canOperate: true,
    canAnswer: permitted,
    sharedEnvironment: shared,
  }).canRespond;
}

function CardList(props: {
  readonly environmentId: EnvironmentId;
  readonly cards: ReadonlyArray<FwaiConfirmCard>;
  readonly titleOf?: (card: FwaiConfirmCard) => string | undefined;
  readonly className: string;
}) {
  const m = useMessages();
  const canAnswer = useCanAnswer(props.environmentId);
  const answer = useAtomCommand(fwaiConfirmCards.answer, QUIET);
  const [responding, setResponding] = useState<RuntimeRequestId | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  if (props.cards.length === 0) return null;
  const respond = async (requestId: RuntimeRequestId, decision: ProviderApprovalDecision) => {
    const cardId = fwaiConfirmCardIdOf(requestId);
    if (cardId === null || !canAnswer || responding !== null) return;
    setResponding(requestId);
    setFailure(null);
    const approve = decision === "accept" || decision === "acceptForSession";
    const result = await answer({
      environmentId: props.environmentId,
      input: { cardId, decision: approve ? "approve" : "deny" },
    });
    setFailure(fwaiConfirmCardAnswerFailure(result, m));
    setResponding(null);
    return result;
  };
  return (
    <View className={props.className}>
      {props.cards.map((card) => {
        const title = props.titleOf?.(card);
        // The push hooks view replaces the approval's text, which says who asked.
        const requester =
          card.pushHooks === undefined
            ? undefined
            : fwaiConfirmCardLineItems(card, m).find((line) => line.id === "requester");
        return (
          <View key={card.cardId} className="gap-1">
            {title === undefined ? null : (
              <Text className="font-sans text-xs font-medium text-foreground">
                <T>
                  Approval needed from <Var>{title}</Var>
                </T>
              </Text>
            )}
            {requester === undefined ? null : (
              <Text className="font-sans text-xs text-foreground-muted">{requester.text}</Text>
            )}
            <PendingApprovalCard
              canOperateThread={canAnswer}
              approval={fwaiConfirmCardPendingApproval(card, m)}
              respondingApprovalId={responding}
              onRespond={respond}
            />
          </View>
        );
      })}
      {failure === null ? null : (
        <Text accessibilityRole="alert" className="font-sans text-xs text-destructive">
          {failure}
        </Text>
      )}
    </View>
  );
}

/** Above the thread composer: the thread's cards waiting for its owner. */
export function FwaiThreadConfirmCards(props: { readonly threadRef: ScopedThreadRef | null }) {
  const cards = useCards(props.threadRef?.environmentId ?? null);
  if (props.threadRef === null) return null;
  return (
    <CardList
      environmentId={props.threadRef.environmentId}
      cards={fwaiConfirmCardsOfThread(cards, props.threadRef.threadId)}
      className="gap-2 px-3.5 pb-2"
    />
  );
}

function DescendantCards(props: {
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
    <CardList
      environmentId={props.threadRef.environmentId}
      cards={entries.map(({ card }) => card)}
      titleOf={(card) => titles.get(card.cardId)}
      className="gap-2 px-3.5 pb-2"
    />
  );
}

/**
 * Above the thread composer: the cards its descendants wait on, so the parent can answer. Thread
 * shells are read only while the environment holds cards.
 */
export function FwaiChildThreadConfirmCards(props: { readonly threadRef: ScopedThreadRef | null }) {
  const cards = useCards(props.threadRef?.environmentId ?? null);
  if (props.threadRef === null || cards.length === 0) return null;
  return <DescendantCards threadRef={props.threadRef} cards={cards} />;
}

/** In the group, under a bot's waiting request: drawn only for the bot's owner. */
export function FwaiGroupConfirmCards(props: {
  readonly environmentId: EnvironmentId;
  readonly deliveryId: string;
}) {
  const cards = useCards(props.environmentId);
  return (
    <CardList
      environmentId={props.environmentId}
      cards={fwaiConfirmCardsOfDelivery(cards, props.deliveryId)}
      className="mt-1.5 gap-2"
    />
  );
}
