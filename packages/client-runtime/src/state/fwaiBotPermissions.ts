// fwai: a group AI's permission cards as clients draw them (the permissions design §7): only its
// owner reads what it asked for and answers; whoever asked and the group's admins see that it
// waits and may withdraw it. The relay decides everything again; this only shapes the card.
import {
  type ChatBot,
  type ChatBotGroupCap,
  type ChatBotMachineCeiling,
  type ChatBotPermissionRequest,
  type ChatBotPermissionRequestItem,
  type ChatGroupPermission,
  type FwaiPermissionId,
  type RelayChatBotPermissionDecisionRequest,
  chatBotGroupCapAllows,
  fwaiPermissionDomain,
  fwaiPermissionSpec,
} from "@t3tools/contracts";
import { FWAI_PERMISSION_DESCRIPTIONS } from "@t3tools/shared/fwaiPermissionsCopy";
import { mSource, msg } from "gt-i18n";
import type { M } from "gt-i18n";

import { chatGroupAllows, type ChatGroupAccess } from "./chatGroups.ts";

export const FWAI_BOT_PERMISSION_COPY = {
  title: msg({
    context: "card title: a group AI asks its owner for permissions",
  })`Permission request`,
  waiting: msg("Waiting for the AI's owner to approve a permission."),
  reasonLabel: msg({ context: "label: the reason an AI wrote for its request" })`The AI's reason`,
  reasonWarning: msg("Written by the AI; group messages may have steered it."),
  highRisk: msg({ context: "badge on a permission, high risk" })`High risk`,

  aboveGroupCap: msg(
    "Above what this group lets its AIs do: a group admin must widen the group's AI limit before you can approve it.",
  ),
  once: msg({ context: "option: grant only for this request" })`Only this once`,
  always: msg({ context: "option: grant in this group from now on" })`Always in this group`,
  alwaysHighRisk: msg(
    "High-risk permissions are granted here only for this once; grant them for good in the AI's settings.",
  ),
  approve: msg({ context: "button" })`Approve`,
  confirmHighRisk: msg({ context: "button, second confirmation" })`Confirm high-risk permissions`,
  deny: msg({ context: "button" })`Deny`,
  denySnooze: msg({
    context: "button: deny and block the same request for 30 days",
  })`Deny for 30 days`,
  ignore: msg({ context: "button: dismiss without telling the AI" })`Ignore`,
  cancel: msg({ context: "button: withdraw a waiting permission request" })`Withdraw`,
  approved: msg("Approved: the AI carries on with the request."),
  approvedRefused: msg("Approved, but the request could not continue now."),
  denied: msg("Denied."),
  deniedSnoozed: msg("Denied for 30 days."),
  ignored: msg({ context: "a permission request dismissed without telling the AI" })`Ignored.`,
  expired: msg("Expired without an answer."),
  cancelled: msg("Withdrawn."),
  ended: msg("The request ended before the AI asked."),
  pending: msg({
    context: "section title: permission requests waiting for an answer",
  })`Waiting requests`,
  none: msg("No permission requests are waiting."),
  pause: msg({ context: "switch: stop this AI from asking for permissions" })`Pause requests`,
  silenced: msg("Requests held back while three were waiting:"),
};

export const fwaiBotPermissionCopy = {
  /** Past the ceiling of the AI's environment, approved for the group. */
  aboveCeiling: (environment: string, resolve: M = mSource) =>
    resolve(
      msg`Approving it for this group adds it to ${{ environment }}'s ceiling for group AIs.`,
    ),
  /** Past it, approved only once (★ ones always are): its ceiling stays as it is. */
  aboveCeilingOnce: (environment: string, resolve: M = mSource) =>
    resolve(
      msg`Outside ${{ environment }}'s ceiling for group AIs: allowed for this request only, the ceiling unchanged.`,
    ),
  ceilingUnreachable: (environment: string, resolve: M = mSource) =>
    resolve(
      msg`Connect to ${{ environment }} to add it to its ceiling; until then it is not in effect.`,
    ),
  ceilingFailed: (environment: string, resolve: M = mSource) =>
    resolve(msg`Could not add it to ${{ environment }}'s ceiling. Try again.`),
  onceUnreachable: (environment: string, resolve: M = mSource) =>
    resolve(msg`Connect to ${{ environment }} to allow it for this request.`),
  onceFailed: (environment: string, resolve: M = mSource) =>
    resolve(msg`Could not allow it on ${{ environment }} for this request. Try again.`),
  onceDetail: (environment: string, resolve: M = mSource) =>
    resolve(msg`Changes neither the AI's permissions nor ${{ environment }}'s ceiling.`),
  withdrawnBy: (person: string, resolve: M = mSource) =>
    resolve(
      msg({
        context: "a permission request someone withdrew",
      })`Withdrawn by ${{ person }}.`,
    ),
  inGroup: (group: string, resolve: M = mSource) =>
    resolve(msg({ context: "which group a permission request is in" })`In ${{ group }}`),
  asked: (bot: string, person: string, resolve: M = mSource) =>
    resolve(
      msg({
        context: "a group AI asks for permissions while working for a person",
      })`${{ bot }} asks for permissions to carry on for ${{ person }}`,
    ),
};

/** Its one-line description, in the reader's language. */
export function fwaiPermissionText(id: FwaiPermissionId, resolve: M = mSource): string {
  return resolve(FWAI_PERMISSION_DESCRIPTIONS[id]);
}

export const fwaiPermissionIsHighRisk = (id: FwaiPermissionId) =>
  fwaiPermissionSpec(id).high === true;

/** The cards hung under the bot's reply at `seq`. */
export function fwaiPermissionCardsUnder(
  requests: ReadonlyArray<ChatBotPermissionRequest>,
  seq: number,
): ReadonlyArray<ChatBotPermissionRequest> {
  return requests.filter((card) => card.requesters.some((requester) => requester.replySeq === seq));
}

/** A group right past what the group lets its AIs hold: an admin widens the cap first. */
export function fwaiPermissionAboveGroupCap(id: FwaiPermissionId, cap: ChatBotGroupCap): boolean {
  return (
    fwaiPermissionDomain(id) === "chat" && !chatBotGroupCapAllows(cap, id as ChatGroupPermission)
  );
}

/** What the owner checked by default: every item but the high-risk ones and those past the cap. */
export function fwaiPermissionDefaultSelection(
  card: ChatBotPermissionRequest,
  cap: ChatBotGroupCap = null,
): ReadonlyArray<FwaiPermissionId> {
  return (card.items ?? [])
    .map((item) => item.permission)
    .filter((id) => !fwaiPermissionIsHighRisk(id) && !fwaiPermissionAboveGroupCap(id, cap));
}

/**
 * The owner's selection once the card changed under it (another request merged in): what was
 * checked and is still asked for stays, a new plain item is checked, a removed one dropped.
 */
export function fwaiPermissionSelectionAfter(
  selected: ReadonlyArray<FwaiPermissionId>,
  before: ReadonlyArray<ChatBotPermissionRequestItem>,
  after: ReadonlyArray<ChatBotPermissionRequestItem>,
  cap: ChatBotGroupCap = null,
): ReadonlyArray<FwaiPermissionId> {
  const had = new Set(before.map((item) => item.permission));
  const now = after.map((item) => item.permission);
  return [
    ...selected.filter((id) => now.includes(id)),
    ...now.filter(
      (id) =>
        !had.has(id) &&
        !selected.includes(id) &&
        !fwaiPermissionIsHighRisk(id) &&
        !fwaiPermissionAboveGroupCap(id, cap),
    ),
  ];
}

/**
 * How the reader sees a card: the AI's owner the whole card; whoever asked, and someone who may
 * cancel the group's requests, that it waits or how it ended; anyone else nothing.
 */
export function fwaiPermissionCardView(
  card: ChatBotPermissionRequest,
  bot: Pick<ChatBot, "ownerUserId"> | undefined,
  selfId: string | null,
  access: ChatGroupAccess,
): "owner" | "waiting" | null {
  if (selfId === null) return null;
  if (bot?.ownerUserId === selfId && card.items !== undefined) return "owner";
  if (
    chatGroupAllows(access, "chat.deliveries.cancel") ||
    card.requesters.some((requester) => requester.rootUserId === selfId)
  ) {
    return "waiting";
  }
  return null;
}

/** The owner's cards of one AI (its environment's thread) across its groups. */
export function fwaiPermissionCardsOfAi(
  requests: ReadonlyArray<ChatBotPermissionRequest>,
  bot: Pick<ChatBot, "id" | "environmentId" | "threadId">,
): ReadonlyArray<ChatBotPermissionRequest> {
  return requests.filter((card) =>
    card.environmentId === undefined || card.threadId === undefined
      ? card.botId === bot.id
      : card.environmentId === bot.environmentId && card.threadId === bot.threadId,
  );
}

/**
 * The answer for what the owner checked: for this once, or always in this group. High-risk ones
 * are only ever for this once here, and go confirmed; `always` keeps the rest.
 */
export function fwaiPermissionApproval(
  selected: ReadonlyArray<FwaiPermissionId>,
  always: boolean,
): RelayChatBotPermissionDecisionRequest {
  const high = selected.filter(fwaiPermissionIsHighRisk);
  const plain = selected.filter((id) => !fwaiPermissionIsHighRisk(id));
  return {
    decision: "approve",
    once: always ? high : selected,
    always: always ? plain : [],
    ...(high.length === 0 ? {} : { confirmHighRisk: high }),
  };
}

/**
 * Past the machine ceiling of its AI's environment: by the ceiling as read now, so one lowered
 * since the card was sent is never raised unseen; by what the card said while it cannot be read.
 */
export function fwaiPermissionAboveCeiling(
  item: ChatBotPermissionRequestItem,
  ceiling: ChatBotMachineCeiling | null | undefined,
): boolean {
  if (fwaiPermissionDomain(item.permission) !== "fwai") return false;
  return ceiling == null ? item.aboveCap === true : !ceiling.fwai.includes(item.permission);
}

/**
 * What approving does past the AI's environment's ceiling, on the owner's own session there:
 * what is granted for good is added to it (`add`, null when nothing is), what only for this once
 * (★ ones always) is allowed for the card's continuations alone, the ceiling unchanged (`once`).
 */
export function fwaiPermissionCeilingPlan(
  decision: RelayChatBotPermissionDecisionRequest,
  items: ReadonlyArray<ChatBotPermissionRequestItem>,
  ceiling: ChatBotMachineCeiling | null | undefined,
): { readonly add: ChatBotMachineCeiling | null; readonly once: ReadonlyArray<FwaiPermissionId> } {
  const above = new Set(
    items
      .filter((item) => fwaiPermissionAboveCeiling(item, ceiling))
      .map((item) => item.permission),
  );
  const add = (decision.always ?? []).filter((id) => above.has(id));
  return {
    add: add.length === 0 ? null : { fwai: add, mcpServers: [] },
    once: (decision.once ?? []).filter((id) => above.has(id)),
  };
}

/** An item past the ceiling, approved as chosen: added to the ceiling, or allowed this once. */
export function fwaiPermissionCeilingNote(
  id: FwaiPermissionId,
  above: boolean,
  always: boolean,
): "adds" | "once" | null {
  if (!above) return null;
  return always && !fwaiPermissionIsHighRisk(id) ? "adds" : "once";
}

/**
 * Whoever asked on it, the AI's owner, or the group's owner and admins (§7.7): while it waits, or
 * approved while a continuation it made is still open (`openDeliveryIds`).
 */
export function fwaiCanWithdrawPermissionCard(
  card: ChatBotPermissionRequest,
  bot: Pick<ChatBot, "ownerUserId"> | undefined,
  selfId: string | null,
  access: ChatGroupAccess,
  openDeliveryIds: ReadonlySet<string> = new Set(),
): boolean {
  if (selfId === null || (card.state !== "pending" && card.state !== "approved")) return false;
  if (
    card.state === "approved" &&
    !card.requesters.some(
      (r) =>
        r.cancelledBy === undefined &&
        r.continuationDeliveryId !== undefined &&
        openDeliveryIds.has(r.continuationDeliveryId),
    )
  ) {
    return false;
  }
  return (
    bot?.ownerUserId === selfId ||
    chatGroupAllows(access, "chat.deliveries.cancel") ||
    card.requesters.some(
      (requester) => requester.rootUserId === selfId && requester.cancelledBy === undefined,
    )
  );
}

/** How a card that is not waiting ended, in a line. */
export function fwaiPermissionCardOutcome(
  card: ChatBotPermissionRequest,
  resolve: M = mSource,
): string | null {
  switch (card.state) {
    case "pending":
      return null;
    case "approved": {
      const withdrawn = card.requesters.find((requester) => requester.cancelledBy !== undefined);
      if (withdrawn !== undefined) {
        const name = withdrawn.cancelledByUsername ?? null;
        return name === null
          ? resolve(FWAI_BOT_PERMISSION_COPY.cancelled)
          : fwaiBotPermissionCopy.withdrawnBy(`@${name}`, resolve);
      }
      return resolve(
        card.requesters.some((requester) => requester.continuationRefused === true)
          ? FWAI_BOT_PERMISSION_COPY.approvedRefused
          : FWAI_BOT_PERMISSION_COPY.approved,
      );
    }
    case "denied":
      return resolve(
        card.end === "snoozed"
          ? FWAI_BOT_PERMISSION_COPY.deniedSnoozed
          : card.end === "ignored"
            ? FWAI_BOT_PERMISSION_COPY.ignored
            : FWAI_BOT_PERMISSION_COPY.denied,
      );
    case "expired":
      return resolve(FWAI_BOT_PERMISSION_COPY.expired);
    case "void": {
      if (card.end !== "cancelled") return resolve(FWAI_BOT_PERMISSION_COPY.ended);
      const by = card.requesters.find((requester) => requester.cancelledBy !== undefined);
      const name = by?.cancelledByUsername ?? null;
      return name === null
        ? resolve(FWAI_BOT_PERMISSION_COPY.cancelled)
        : fwaiBotPermissionCopy.withdrawnBy(`@${name}`, resolve);
    }
  }
}
