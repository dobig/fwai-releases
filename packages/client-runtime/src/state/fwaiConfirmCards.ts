// fwai: confirm cards (the permissions design §7c), the tool calls an environment holds for its
// owner. A thread's cards read as ordinary approvals in its timeline, answered with
// `fwai.confirmCards.answer`; a group bot's cards also show in the group, to the bot's owner.
import {
  type FwaiConfirmCard,
  type FwaiConfirmCardId,
  type FwaiConfirmCardRequester,
  type OrchestrationV2AppThreadLineage,
  RuntimeRequestId,
  type ThreadId,
  WS_METHODS,
} from "@t3tools/contracts";
import { FWAI_PERMISSION_DESCRIPTIONS } from "@t3tools/shared/fwaiPermissionsCopy";
import { mSource, msg, type M } from "gt-i18n";
import * as Stream from "effect/Stream";
import type { Atom } from "effect/reactivity";

import type * as EnvironmentRegistry from "../connection/registry.ts";
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcSubscriptionAtomFamily,
} from "./runtime.ts";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "./runtime.ts";
import type { ThreadPendingApproval } from "./threadRequests.ts";

export function createFwaiConfirmCardAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry.EnvironmentRegistry | R, E>,
) {
  return {
    /** Every card waiting in an environment, oldest first; restarts with a snapshot on reconnect. */
    cards: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
      label: "environment-data:fwai-confirm-cards",
      tag: WS_METHODS.confirmCardsSubscribe,
      transform: (stream) =>
        stream.pipe(
          Stream.map((snapshot): ReadonlyArray<FwaiConfirmCard> =>
            [...snapshot.cards].sort((left, right) =>
              left.createdAt.localeCompare(right.createdAt),
            ),
          ),
        ),
    }),
    answer: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:fwai-confirm-cards:answer",
      tag: WS_METHODS.confirmCardsAnswer,
    }),
  };
}

const REQUEST_ID_PREFIX = "fwai-confirm:";

/** The approval id a card goes by in the timeline. */
function fwaiConfirmCardRequestId(cardId: FwaiConfirmCardId): RuntimeRequestId {
  return RuntimeRequestId.make(`${REQUEST_ID_PREFIX}${cardId}`);
}

export function fwaiConfirmCardIdOf(requestId: string): FwaiConfirmCardId | null {
  return requestId.startsWith(REQUEST_ID_PREFIX)
    ? (requestId.slice(REQUEST_ID_PREFIX.length) as FwaiConfirmCardId)
    : null;
}

/** The cards of one thread, as they wait in its timeline. */
export function fwaiConfirmCardsOfThread(
  cards: ReadonlyArray<FwaiConfirmCard>,
  threadId: ThreadId,
): ReadonlyArray<FwaiConfirmCard> {
  return cards.filter((card) => card.threadId === threadId);
}

/** The cards of a group bot's request, shown in the group to the bot's owner. */
export function fwaiConfirmCardsOfDelivery(
  cards: ReadonlyArray<FwaiConfirmCard>,
  deliveryId: string,
): ReadonlyArray<FwaiConfirmCard> {
  return cards.filter((card) => card.deliveryId === deliveryId);
}

/** The cards of a thread's child threads, for the parent's view: `childIds` are its children. */
interface FwaiConfirmCardLineageThread {
  readonly id: ThreadId;
  readonly title: string;
  readonly lineage: Pick<
    OrchestrationV2AppThreadLineage,
    "parentThreadId" | "relationshipToParent" | "sideChat"
  >;
}

/**
 * The cards of a thread's descendants (through subagents and side chats), each with the title of
 * the child that holds it. Read from the shells' lineage, not their pending requests: a child
 * that waits only on a confirm card has none.
 */
export function fwaiConfirmCardsOfDescendants(
  cards: ReadonlyArray<FwaiConfirmCard>,
  threads: ReadonlyArray<FwaiConfirmCardLineageThread>,
  parentThreadId: ThreadId,
): ReadonlyArray<{ readonly card: FwaiConfirmCard; readonly title: string }> {
  if (cards.length === 0) return [];
  const byId = new Map(threads.map((thread) => [String(thread.id), thread] as const));
  const descends = (threadId: string) => {
    const seen = new Set<string>();
    let thread = byId.get(threadId);
    while (thread !== undefined && !seen.has(String(thread.id))) {
      seen.add(String(thread.id));
      const { parentThreadId: parent, relationshipToParent, sideChat } = thread.lineage;
      if (parent === null || (relationshipToParent !== "subagent" && sideChat !== true)) {
        return false;
      }
      if (parent === parentThreadId) return true;
      thread = byId.get(parent);
    }
    return false;
  };
  return cards.flatMap((card) => {
    const child = byId.get(card.threadId);
    return child !== undefined && descends(card.threadId) ? [{ card, title: child.title }] : [];
  });
}

/** The tool as a person reads it: `fwai_code_mcp_server_update` → `mcp server update`. */
export function fwaiConfirmCardToolLabel(card: Pick<FwaiConfirmCard, "tool">): string {
  return card.tool.replace(/^(fwai_code_|fwai_|t3_)/, "").replaceAll("_", " ");
}

/** Who asked for a group bot's request, in the reader's language. */
function fwaiConfirmCardRequesterText(
  requester: FwaiConfirmCardRequester,
  resolve: M = mSource,
): string {
  if (requester.kind === "generic") {
    const bot = requester.bot;
    return bot === undefined
      ? resolve(msg`A group chat request asked your AI`)
      : resolve(msg`A group chat request asked ${{ bot }}`);
  }
  const { bot, person } = requester;
  const group = requester.group;
  switch (requester.kind) {
    case "schedule": {
      const task = requester.scheduleName;
      return group === undefined
        ? resolve(msg`The scheduled task "${{ task }}", made by ${{ person }}, asked ${{ bot }}`)
        : resolve(
            msg`The scheduled task "${{ task }}" in "${{ group }}", made by ${{ person }}, asked ${{ bot }}`,
          );
    }
    case "agent": {
      const agent = requester.agentName;
      return group === undefined
        ? resolve(msg`${{ agent }} (another AI), for ${{ person }}, asked ${{ bot }}`)
        : resolve(
            msg`${{ agent }} (another AI) in "${{ group }}", for ${{ person }}, asked ${{ bot }}`,
          );
    }
    case "user":
      return group === undefined
        ? resolve(msg`${{ person }} asked ${{ bot }}`)
        : resolve(msg`${{ person }} in "${{ group }}" asked ${{ bot }}`);
  }
}

/** The fields the card's arguments cut, and how much of each. */
export function fwaiConfirmCardTruncatedText(
  card: Pick<FwaiConfirmCard, "truncated">,
  resolve: M = mSource,
): string | null {
  if (card.truncated === undefined || card.truncated.length === 0) return null;
  const fields = card.truncated
    .map(({ field, omitted }) => resolve(msg`${{ field }} (${{ omitted }} characters left out)`))
    .join(", ");
  return resolve(msg`Cut short to fit the card: ${{ fields }}`);
}

export interface FwaiConfirmCardLine {
  /** Stable within the card: what the line is, e.g. `requester` or `permission:fwai.x.y`. */
  readonly id: string;
  readonly text: string;
}

/**
 * What the card says, in the reader's language: who asked, the question, what each permission
 * lets the call do, the lasting effect of a ⚙ one. The AI's note is apart (`fwaiConfirmCardNote`).
 * A push hooks card leaves its question to the push hooks view, which says it in full.
 */
export function fwaiConfirmCardLineItems(
  card: FwaiConfirmCard,
  resolve: M = mSource,
): FwaiConfirmCardLine[] {
  const lines: FwaiConfirmCardLine[] = [];
  if (card.requester !== undefined) {
    lines.push({
      id: "requester",
      text: fwaiConfirmCardRequesterText(card.requester, resolve),
    });
  }
  if (card.question !== undefined && card.pushHooks === undefined) {
    lines.push({ id: "question", text: card.question });
  }
  for (const permission of card.permissions) {
    lines.push({
      id: `permission:${permission}`,
      text: resolve(FWAI_PERMISSION_DESCRIPTIONS[permission]),
    });
  }
  if (card.lasting) lines.push({ id: "lasting", text: resolve(FWAI_CONFIRM_CARD_COPY.lasting) });
  return lines;
}

/** `fwaiConfirmCardLineItems` as text. */
export function fwaiConfirmCardLines(card: FwaiConfirmCard, resolve: M = mSource): string[] {
  return fwaiConfirmCardLineItems(card, resolve).map((line) => line.text);
}

/** The AI's own reason, on one line, marked as unchecked. */
export function fwaiConfirmCardNote(card: FwaiConfirmCard, resolve: M = mSource): string | null {
  if (card.note === undefined) return null;
  const note = card.note.replace(/\s+/g, " ");
  return resolve(msg`AI's note (written by the AI, not checked): ${{ note }}`);
}

/**
 * A card as an ordinary approval in its thread's timeline. Its lines and arguments are the
 * approval's text, shown as written; only the AI's note is the reason, apart from them.
 */
export function fwaiConfirmCardPendingApproval(
  card: FwaiConfirmCard,
  resolve: M = mSource,
): ThreadPendingApproval {
  const tool = fwaiConfirmCardToolLabel(card);
  const cut = fwaiConfirmCardTruncatedText(card, resolve);
  const note = fwaiConfirmCardNote(card, resolve);
  return {
    requestId: fwaiConfirmCardRequestId(card.cardId),
    requestKind: "permission",
    createdAt: card.createdAt,
    detail: [
      resolve(msg`The agent wants to use ${{ tool }}.`),
      ...fwaiConfirmCardLines(card, resolve),
      "",
      card.arguments,
      ...(cut === null ? [] : [cut]),
    ].join("\n"),
    ...(note === null ? {} : { reason: note }),
    ...(card.pushHooks === undefined ? {} : { pushHooks: card.pushHooks }),
    options: [
      { decision: "decline", label: resolve(FWAI_CONFIRM_CARD_COPY.deny) },
      { decision: "accept", label: resolve(FWAI_CONFIRM_CARD_COPY.approve) },
    ],
    responseCapability: "live",
  };
}

/** Why an answer did not reach the card, in the reader's language; null when it did. */
export function fwaiConfirmCardAnswerFailure(
  result: AtomCommandResult<unknown, unknown>,
  resolve: M = mSource,
): string | null {
  if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return null;
  const failure = squashAtomCommandFailure(result);
  const reason =
    typeof failure === "object" && failure !== null && "_tag" in failure
      ? failure._tag === "FwaiConfirmCardError" && "reason" in failure
        ? failure.reason
        : undefined
      : undefined;
  if (reason === "not_found") return resolve(FWAI_CONFIRM_CARD_COPY.gone);
  if (reason === "not_owner") return resolve(FWAI_CONFIRM_CARD_COPY.notOwner);
  return resolve(FWAI_CONFIRM_CARD_COPY.notSent);
}

/** Only the environment's owner answers a card, in no environment shared with them. */
export function fwaiConfirmCardAccess(input: {
  readonly canOperate: boolean;
  readonly canAnswer: boolean;
  readonly sharedEnvironment: boolean;
}): { readonly canRespond: boolean; readonly waitingForOwner: boolean } {
  const owner = input.canOperate && input.canAnswer && !input.sharedEnvironment;
  return { canRespond: owner, waitingForOwner: !owner };
}

export const FWAI_CONFIRM_CARD_COPY = {
  title: msg("Needs your approval"),
  lasting: msg(
    "Once approved this keeps working: it changes what the environment runs from now on, in every thread.",
  ),
  approve: msg({ context: "verb, lets an agent's tool call go ahead" })`Approve`,
  deny: msg({ context: "verb, refuses an agent's tool call" })`Decline`,
  gone: msg("This card was already answered, withdrawn or expired."),
  notOwner: msg("Only the environment's owner can answer this card."),
  notSent: msg("Your answer was not sent. Check the connection and try again."),
} as const;
