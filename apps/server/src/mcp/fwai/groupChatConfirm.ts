// fwai: a group chat run asks its bot's owner before a call the group list does not cover, by a
// confirm card (FwaiConfirmCards): in the request's side chat and in the group, for the owner only.
import type { FwaiConfirmCardRequester } from "@t3tools/contracts";
import { agentMcpToolName } from "@t3tools/shared/fwaiMcpNames";

import type * as ChatBotStore from "../../chatBot/ChatBotStore.ts";
import type { ConfirmOutcome } from "../../fwai/confirmCards/FwaiConfirmCards.ts";
import { PENDING_RETRY_TEXT } from "../../fwai/confirmCards/confirmCardText.ts";

const cut = (text: string, max: number) => (text.length <= max ? text : `${text.slice(0, max)}…`);

/** How much of the message that asked a card quotes. */
const REQUEST_MAX = 160;

/** The message that asked, on one line and cut short; none when the request holds no text. */
const requestText = (envelope: ChatBotStore.StoredDelivery["envelope"]) => {
  const message = envelope.context.find((entry) => entry.seq === envelope.triggerSeq);
  const body =
    message?.body ?? (envelope.trigger.kind === "schedule" ? envelope.trigger.prompt : undefined);
  const line = body?.replace(/\s+/g, " ").trim();
  return line === undefined || line.length === 0 ? undefined : cut(line, REQUEST_MAX);
};

/** Who asked, as the owner knows them from the group, which of their bots, and for what. */
export const groupRequester = (
  row: ChatBotStore.StoredDelivery | undefined,
): FwaiConfirmCardRequester => {
  if (row === undefined) return { kind: "generic" };
  const { envelope } = row;
  const request = requestText(envelope);
  const place = {
    bot: envelope.bot.name,
    ...(envelope.conversation.title === null ? {} : { group: envelope.conversation.title }),
    ...(request === undefined ? {} : { request }),
  };
  const person = `@${envelope.rootUser.username ?? envelope.rootUser.userId}`;
  switch (envelope.trigger.kind) {
    case "schedule":
      return {
        kind: "schedule",
        ...place,
        person,
        scheduleName: envelope.trigger.scheduleName,
      };
    case "agent":
      return { kind: "agent", ...place, person, agentName: envelope.trigger.botName };
    case "user":
      return { kind: "user", ...place, person };
  }
};

/** The call in a few words, for the group's "the owner did not approve" line. */
export const ownerApprovalSubject = (name: string, args: Record<string, unknown>) => {
  const { reason: _reason, ...rest } = args;
  const shown = JSON.stringify(rest);
  return shown === "{}" ? agentMcpToolName(name) : `${agentMcpToolName(name)} ${cut(shown, 200)}`;
};

/** What the run is told when the owner's answer is not yes; `undefined`: no card could be shown. */
export const ownerAnswerText = (
  outcome: Exclude<ConfirmOutcome, "approved"> | undefined,
  subject: string,
) => {
  switch (outcome) {
    case "pending_retry":
      // Calling again keeps the run, and its delivery, waiting on the card until the owner answers
      // or it expires; a run that ended instead would leave the card with nobody to retry it.
      return `${PENDING_RETRY_TEXT} Keep waiting: call this same tool again now with exactly the same arguments, and again each time you get this answer. Do not reply to the group or end this request meanwhile.`;
    case "denied":
      return `Your owner did not approve this (they declined it, or did not answer within an hour): ${subject}. Tell the group in one line that your owner did not approve it, and end this request. Do not try another way to do it.`;
    case undefined:
      return `This needs your owner's approval, and this run cannot ask for it, so it was not done: ${subject}. Tell the group in one line that it needs your owner, and end this request.`;
  }
};
