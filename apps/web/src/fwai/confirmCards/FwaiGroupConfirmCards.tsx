// fwai: confirm cards drawn on their own, outside a thread's timeline: a group bot's cards in the
// group for the bot's owner (the permissions design §11 item 2), and a child thread's cards in its
// parent's view. The answer goes to the environment that holds the card.
import { useAtomValue } from "@effect/atom-react";
import {
  fwaiConfirmCardsOfDelivery,
  fwaiConfirmCardsOfDescendants,
} from "@t3tools/client-runtime/state/fwai-confirm-cards";
import type { EnvironmentId, FwaiConfirmCard, ScopedThreadRef } from "@t3tools/contracts";
import { T, Var } from "gt-react";

import { agentWork } from "../../state/personalAgent";
import { environmentThreadShells } from "../../state/threads";
import { TaskAsks } from "../botJobs/TaskAsks";
import { useTaskAskThreads } from "../botJobs/taskAsksState";
import { FwaiAgentWorkApprovals } from "./FwaiAgentWorkApprovals";
import { FwaiConfirmCardView } from "./FwaiConfirmCardView";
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
  const canAnswer = useFwaiCanAnswerConfirmCards(props.environmentId);
  const { respond, busy } = useFwaiConfirmCardAnswer(props.environmentId);
  if (props.cards.length === 0) return null;
  return (
    <div className={props.className} data-fwai-confirm-cards="">
      {props.cards.map((card) => {
        const title = props.titleOf?.(card);
        return (
          <FwaiConfirmCardView
            key={card.cardId}
            card={card}
            canAnswer={canAnswer}
            busy={busy.includes(card.cardId)}
            onAnswer={(decision) => void respond(card, decision)}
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
  const descendants = fwaiConfirmCardsOfDescendants(props.cards, threads, props.threadRef.threadId);
  const listed = useTaskAskThreads(
    props.threadRef,
    descendants.map(({ card }) => card.threadId),
  );
  const entries = descendants.filter(({ card }) => !listed.includes(card.threadId));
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
  if (props.threadRef === null) return null;
  return (
    <>
      {cards.length === 0 ? null : (
        <FwaiDescendantConfirmCards threadRef={props.threadRef} cards={cards} />
      )}
      <TaskAsks threadRef={props.threadRef} />
      <FwaiAgentWorkApprovals threadRef={props.threadRef} />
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
      <FwaiConfirmCardList
        key={environmentId}
        environmentId={environmentId}
        cards={entries.map(({ card }) => card)}
        titleOf={(card) => titles.get(card.cardId) || undefined}
        className="mb-2 flex max-h-80 flex-col gap-2 overflow-auto"
      />
    );
  });
}
