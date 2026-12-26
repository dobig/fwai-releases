// fwai: confirm cards (the permissions design §7c), the tool calls an environment holds for its
// owner. A thread's cards read as ordinary approvals in its timeline, answered with
// `fwai.confirmCards.answer`; a group bot's cards also show in the group, to the bot's owner.
import {
  type FwaiConfirmCard,
  type FwaiConfirmCardDecision,
  type FwaiConfirmCardId,
  type FwaiConfirmCardNeed,
  type FwaiConfirmCardRequester,
  type OrchestrationV2AppThreadLineage,
  type ProviderApprovalDecision,
  RuntimeRequestId,
  type ThreadId,
  WS_METHODS,
} from "@t3tools/contracts";
import { FWAI_PERMISSION_DESCRIPTIONS } from "@t3tools/shared/fwaiPermissionsCopy";
import { mSource, msg, type M } from "gt-i18n";
import * as Stream from "effect/Stream";
import { Atom } from "effect/reactivity";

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

/**
 * The local chat fixture's cards (dev only): set once its fixture loads, for one environment,
 * answered in place. Always empty in a production build, which never loads the fixture.
 */
export interface FwaiConfirmCardFixture {
  readonly environmentId: string;
  readonly cards: ReadonlyArray<FwaiConfirmCard>;
}

export const fwaiConfirmCardFixtureAtom = Atom.make<FwaiConfirmCardFixture | null>(null).pipe(
  Atom.keepAlive,
  Atom.withLabel("environment-data:fwai-confirm-cards:fixture"),
);

/** An environment's cards with the fixture's added, when the fixture is for it. */
export function withFwaiConfirmCardFixture(
  cards: ReadonlyArray<FwaiConfirmCard>,
  environmentId: string,
  fixture: FwaiConfirmCardFixture | null,
): ReadonlyArray<FwaiConfirmCard> {
  return fixture === null || fixture.environmentId !== environmentId || fixture.cards.length === 0
    ? cards
    : [...cards, ...fixture.cards];
}

/** The fixture after an answer, as the server settles it; null when the card is not its own. */
export function answerFwaiConfirmCardFixture(
  fixture: FwaiConfirmCardFixture | null,
  cardId: string,
  decision: FwaiConfirmCardDecision,
): FwaiConfirmCardFixture | null {
  const card = fixture?.cards.find((entry) => entry.cardId === cardId);
  if (fixture === null || card === undefined) return null;
  const covered = (entry: FwaiConfirmCard) =>
    entry.cardId === cardId ||
    (decision === "approve_for_run" &&
      entry.deliveryId === card.deliveryId &&
      entry.tool === card.tool);
  return { ...fixture, cards: fixture.cards.filter((entry) => !covered(entry)) };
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
function fwaiConfirmCardToolLabel(card: Pick<FwaiConfirmCard, "tool">): string {
  return card.tool.replace(/^(fwai_code_|fwai_|t3_)/, "").replaceAll("_", " ");
}

/** Who asked for a group bot's request and for what, in the reader's language. */
function fwaiConfirmCardRequesterText(
  requester: FwaiConfirmCardRequester,
  resolve: M = mSource,
): string {
  const asked = fwaiConfirmCardAskerText(requester, resolve);
  const request = requester.kind === "generic" ? undefined : requester.request;
  return request === undefined
    ? asked
    : resolve(
        msg({ context: "who asked an AI, then what they asked for" })`${{ asked }}: ${{ request }}`,
      );
}

function fwaiConfirmCardAskerText(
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
function fwaiConfirmCardTruncatedText(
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
  const needs = fwaiConfirmCardNeedText(card, resolve);
  lines.push({ id: "needs", text: resolve(msg`Needs: ${{ needs }}`) });
  if (card.lasting) lines.push({ id: "lasting", text: resolve(FWAI_CONFIRM_CARD_COPY.lasting) });
  return lines;
}

/**
 * What approving the card lets the call do, in plain words: the server's note of what it needs,
 * else its permissions' descriptions, else that it uses the tool.
 */
export function fwaiConfirmCardNeedText(
  card: Pick<FwaiConfirmCard, "tool" | "permissions" | "need">,
  resolve: M = mSource,
): string {
  if (card.need !== undefined) return fwaiConfirmCardNeedOf(card.need, resolve);
  if (card.permissions.length > 0) {
    return card.permissions
      .map((permission) => resolve(FWAI_PERMISSION_DESCRIPTIONS[permission]))
      .join(" ");
  }
  const tool = fwaiConfirmCardToolLabel(card);
  return resolve(msg`Use the tool ${{ tool }}`);
}

function fwaiConfirmCardNeedOf(need: FwaiConfirmCardNeed, resolve: M): string {
  switch (need.kind) {
    case "vault-list":
      return resolve(msg`See the names of the entries in your vault (not their values)`);
    case "vault-use": {
      const name = need.name;
      return resolve(msg`Use "${{ name }}" from your vault`);
    }
    case "secret-input":
      return resolve(msg`Type a secret saved for this thread into a page`);
    case "elsewhere":
      switch (need.target) {
        case "thread":
          return resolve(msg`Reach a thread other than this one`);
        case "project":
          return resolve(msg`Reach a project other than this thread's`);
        case "environment":
          return resolve(msg`Reach another environment`);
        case "repository":
          return resolve(msg`Reach another repository`);
      }
  }
}

/** The card's heading: a group chat request's, or a tool request's. */
export function fwaiConfirmCardTitle(
  card: Pick<FwaiConfirmCard, "deliveryId">,
  resolve: M = mSource,
): string {
  return resolve(
    card.deliveryId === undefined
      ? FWAI_CONFIRM_CARD_COPY.toolTitle
      : FWAI_CONFIRM_CARD_COPY.groupTitle,
  );
}

/**
 * An upstream approval's heading where it would show its internal kind: an MCP request with no
 * app named reads as a tool request.
 */
export function fwaiApprovalHeading(
  approval: { readonly appName?: string | undefined; readonly requestKind: string },
  resolve: M = mSource,
): string {
  return approval.appName ?? resolve(FWAI_CONFIRM_CARD_COPY.toolTitle);
}

/** Whether the card may be allowed for the rest of its request: a group request's only. */
export function fwaiConfirmCardAllowsForRun(card: Pick<FwaiConfirmCard, "deliveryId">): boolean {
  return card.deliveryId !== undefined;
}

/** A timeline approval's answer as the card takes it: the session option is "for this run". */
export function fwaiConfirmCardDecisionOf(
  decision: ProviderApprovalDecision,
): FwaiConfirmCardDecision {
  return decision === "acceptForSession"
    ? "approve_for_run"
    : decision === "accept"
      ? "approve"
      : "deny";
}

/** A group bot's cards, for the Inbox and the notification bell: oldest first. */
export function fwaiGroupApprovalCards(
  cards: ReadonlyArray<FwaiConfirmCard>,
): ReadonlyArray<FwaiConfirmCard> {
  return cards.filter((card) => card.deliveryId !== undefined);
}

/** The details behind the card's ⓘ: the tool, its arguments, what was cut, the AI's note. */
export function fwaiConfirmCardDetails(
  card: FwaiConfirmCard,
  resolve: M = mSource,
): {
  readonly tool: string;
  readonly arguments: string;
  readonly cut: string | null;
  readonly note: string | null;
} {
  return {
    tool: fwaiConfirmCardToolLabel(card),
    arguments: card.arguments,
    cut: fwaiConfirmCardTruncatedText(card, resolve),
    note: fwaiConfirmCardNote(card, resolve),
  };
}

/** `fwaiConfirmCardLineItems` as text. */
export function fwaiConfirmCardLines(card: FwaiConfirmCard, resolve: M = mSource): string[] {
  return fwaiConfirmCardLineItems(card, resolve).map((line) => line.text);
}

/** The AI's own reason, on one line, marked as unchecked. */
function fwaiConfirmCardNote(card: FwaiConfirmCard, resolve: M = mSource): string | null {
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
    appName: fwaiConfirmCardTitle(card, resolve),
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
      ...(fwaiConfirmCardAllowsForRun(card)
        ? [
            {
              decision: "acceptForSession" as const,
              label: resolve(FWAI_CONFIRM_CARD_COPY.approveForRun),
            },
          ]
        : []),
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
  groupTitle: msg("Group chat request needs your approval"),
  toolTitle: msg("Tool request"),
  details: msg({
    context: "button, shows an approval's tool, arguments and the AI's note",
  })`Details`,
  approveForRun: msg({
    context:
      "button, approves this tool call and the same tool's later calls until the AI's group request ends",
  })`Allow for this run`,
  waitingFor: msg("Waiting for the AI's owner"),
  lasting: msg(
    "Once approved this keeps working: it changes what the environment runs from now on, in every thread.",
  ),
  approve: msg({ context: "verb, lets an agent's tool call go ahead" })`Approve`,
  deny: msg({ context: "verb, refuses an agent's tool call" })`Decline`,
  gone: msg("This card was already answered, withdrawn or expired."),
  notOwner: msg("Only the environment's owner can answer this card."),
  notSent: msg("Your answer was not sent. Check the connection and try again."),
} as const;
