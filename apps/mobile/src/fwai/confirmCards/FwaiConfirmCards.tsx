// fwai: confirm cards (the permissions design §7c) on mobile: a thread's cards as ordinary
// approvals above its composer, its child threads' cards there too, and a group bot's cards in
// the group for the bot's owner. The answer goes to `fwai.confirmCards.answer`; only the
// environment's owner can give it, and an environment shared with this account shows none.
import { useAtomValue } from "@effect/atom-react";
import {
  answerFwaiConfirmCardFixture,
  fwaiConfirmCardAccess,
  fwaiConfirmCardAnswerFailure,
  fwaiConfirmCardFixtureAtom,
  fwaiConfirmCardsOfDelivery,
  fwaiConfirmCardsOfDescendants,
  fwaiConfirmCardsOfThread,
  withFwaiConfirmCardFixture,
} from "@t3tools/client-runtime/state/fwai-confirm-cards";
import { isAtomCommandInterrupted } from "@t3tools/client-runtime/state/runtime";
import type {
  EnvironmentId,
  FwaiConfirmCard,
  FwaiConfirmCardDecision,
  ScopedThreadRef,
} from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import { T, useMessages, Var } from "gt-react-native";
import { type ReactNode, useState } from "react";
import { View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { appAtomRegistry } from "../../state/atom-registry";
import { useIsSharedEnvironment } from "../../state/sharing";
import { useAskAnswer, useTaskAskThreads } from "../botJobs/taskAsksState";
import { agentWork } from "../../state/personalAgent";
import { environmentThreadShells } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { fwaiConfirmCards } from "./confirmCardsState";
import { FwaiConfirmCardView } from "./FwaiConfirmCardView";

export { fwaiConfirmCards };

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
  const fixture = useAtomValue(fwaiConfirmCardFixtureAtom);
  const cards = AsyncResult.isSuccess(result) ? result.value : NONE;
  return environmentId === null || shared
    ? cards
    : withFwaiConfirmCardFixture(cards, environmentId, fixture);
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

/** Answers one card at a time; says why when the answer did not arrive. */
function useAnswer(environmentId: EnvironmentId) {
  const m = useMessages();
  const answer = useAtomCommand(fwaiConfirmCards.answer, QUIET);
  const [busy, setBusy] = useState<{
    readonly cardId: string;
    readonly decision: FwaiConfirmCardDecision;
  } | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const onAnswer = useAskAnswer();
  const respond = async (card: FwaiConfirmCard, decision: FwaiConfirmCardDecision) => {
    if (busy !== null) return;
    const fixture = answerFwaiConfirmCardFixture(
      appAtomRegistry.get(fwaiConfirmCardFixtureAtom),
      card.cardId,
      decision,
    );
    if (fixture !== null) {
      appAtomRegistry.set(fwaiConfirmCardFixtureAtom, fixture);
      return;
    }
    setBusy({ cardId: card.cardId, decision });
    setFailure(null);
    const result = await answer({ environmentId, input: { cardId: card.cardId, decision } });
    if (!isAtomCommandInterrupted(result)) onAnswer?.(result._tag === "Success");
    setFailure(fwaiConfirmCardAnswerFailure(result, m));
    setBusy(null);
  };
  return { respond, busy, failure };
}

/** One card, answered in place: in the group, above the composer, in the Inbox. */
export function FwaiConfirmCardItem(props: {
  readonly environmentId: EnvironmentId;
  readonly card: FwaiConfirmCard;
  readonly title?: ReactNode;
  readonly footer?: ReactNode;
}) {
  const canAnswer = useCanAnswer(props.environmentId);
  const { respond, busy, failure } = useAnswer(props.environmentId);
  return (
    <View className="gap-1">
      <FwaiConfirmCardView
        card={props.card}
        canAnswer={canAnswer}
        busy={busy?.cardId === props.card.cardId ? busy.decision : null}
        onAnswer={(decision) => void respond(props.card, decision)}
        title={props.title}
        footer={props.footer}
      />
      {failure === null ? null : (
        <Text accessibilityRole="alert" className="font-sans text-xs text-destructive">
          {failure}
        </Text>
      )}
    </View>
  );
}

function CardList(props: {
  readonly environmentId: EnvironmentId;
  readonly cards: ReadonlyArray<FwaiConfirmCard>;
  readonly titleOf?: (card: FwaiConfirmCard) => string | undefined;
  readonly className: string;
}) {
  if (props.cards.length === 0) return null;
  return (
    <View className={props.className}>
      {props.cards.map((card) => {
        const title = props.titleOf?.(card);
        return (
          <FwaiConfirmCardItem
            key={card.cardId}
            environmentId={props.environmentId}
            card={card}
            {...(title === undefined
              ? {}
              : {
                  title: (
                    <T>
                      Approval needed from <Var>{title}</Var>
                    </T>
                  ),
                })}
          />
        );
      })}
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
  const descendants = fwaiConfirmCardsOfDescendants(props.cards, threads, props.threadRef.threadId);
  const listed = useTaskAskThreads(
    props.threadRef,
    descendants.map(({ card }) => card.threadId),
  );
  const entries = descendants.filter(({ card }) => !listed.includes(card.threadId));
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
  if (props.threadRef === null) return null;
  return (
    <>
      {cards.length === 0 ? null : <DescendantCards threadRef={props.threadRef} cards={cards} />}
      <AgentWorkConfirmCards threadRef={props.threadRef} />
    </>
  );
}

/** In the agent's window: what colleagues' approved work asks for, in whichever environment. */
function AgentWorkConfirmCards(props: { readonly threadRef: ScopedThreadRef }) {
  const waiting = useAtomValue(agentWork.cardsAtom(props.threadRef));
  const environments = [...new Set(waiting.map((entry) => entry.environmentId))];
  return environments.map((environmentId) => {
    const entries = waiting.filter((entry) => entry.environmentId === environmentId);
    const titles = new Map(entries.map(({ card, title }) => [card.cardId, title]));
    return (
      <CardList
        key={environmentId}
        environmentId={environmentId}
        cards={entries.map(({ card }) => card)}
        titleOf={(card) => titles.get(card.cardId) || undefined}
        className="gap-2 px-3.5 pb-2"
      />
    );
  });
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
