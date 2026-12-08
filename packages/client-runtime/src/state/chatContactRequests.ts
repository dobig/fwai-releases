// fwai: adding a contact by username or email, as every client words and lays it out.
import {
  CHAT_CONTACT_REQUESTS_WAITING_MAX,
  type ChatAddContactOutcome,
  type ChatContactRequest,
} from "@t3tools/contracts";
import { mFallback, msg } from "gt-i18n";
import type { M } from "gt-i18n";

export const CHAT_CONTACT_REQUEST_COPY = {
  addContact: msg({
    context: "button, ask someone by username or email to be a contact",
  })`Add contact`,
  addContactTitle: msg("Add a contact"),
  addContactDetail: msg(
    "Enter their exact username or email. They become your contact once they accept.",
  ),
  query: msg({ context: "field label and placeholder" })`Username or email`,
  sendRequest: msg({ context: "button, send a contact request" })`Send request`,
  contactRequest: msg({ context: "card title, someone asks to be your contact" })`Contact request`,
  wantsToAddYou: msg({
    context: "line under a name, this person asks to be your contact",
  })`Wants to add you as a contact`,
  accept: msg({ context: "button, accept a contact request" })`Accept`,
  ignore: msg({ context: "button, ignore a contact request" })`Ignore`,
  block: msg({ context: "button, block the person who sent a contact request" })`Block`,
  moreActions: msg({ context: "button, menu of more actions on a contact request" })`More`,
  sentRequests: msg({ context: "section title, contact requests you sent" })`Sent requests`,
  waiting: msg({
    context: "label, a contact request not answered yet",
  })`Waiting for them to accept`,
  withdraw: msg({ context: "button, take back a contact request" })`Withdraw`,
  requestGone: msg("This contact request is no longer available."),
  discoverableTitle: msg("Let others find me by email or username"),
};

export const chatContactRequestCopy = {
  accepted: (name: string, resolve: M = mFallback) => resolve(msg`${{ name }} is now a contact.`),
  ignored: (name: string, resolve: M = mFallback) =>
    resolve(msg`Request ignored. ${{ name }} is not told.`),
  blocked: (name: string, resolve: M = mFallback) =>
    resolve(msg`${{ name }} is blocked. Unblock them in contacts.`),
};

/** What adding someone did, in the person's words; `name` is who the query found, if anyone. */
export function chatAddContactOutcomeText(
  outcome: ChatAddContactOutcome,
  name: string | null,
  resolve: M = mFallback,
): string {
  const person = name ?? resolve(msg("Someone"));
  switch (outcome) {
    case "sent":
      return resolve(msg`Request sent. ${{ name: person }} becomes your contact once they accept.`);
    case "contact_added":
      return resolve(msg`${{ name: person }} had asked you too. You are now contacts.`);
    case "already_contact":
      return resolve(msg`${{ name: person }} is already your contact.`);
    case "not_found":
      return resolve(msg("User not found."));
    case "self":
      return resolve(msg("That is you."));
    case "blocked":
      return resolve(msg`You blocked ${{ name: person }}. Unblock them in contacts first.`);
    case "request_limit":
      return resolve(
        msg`You have ${{ count: CHAT_CONTACT_REQUESTS_WAITING_MAX }} requests waiting. Withdraw one to send another.`,
      );
    case "cooldown":
      return resolve(
        msg`You withdrew a request to ${{ name: person }} less than a day ago. Try again later.`,
      );
    case "email_lookup_unavailable":
      return resolve(msg("Adding by email isn't available yet. Use their username."));
  }
}

/** Whether an outcome reads as done (shown calmly) or as a problem (shown as an error). */
export const chatAddContactSucceeded = (outcome: ChatAddContactOutcome) =>
  outcome === "sent" || outcome === "contact_added" || outcome === "already_contact";

export type ChatContactRequestAction = "accept" | "ignore" | "block" | "withdraw";

/** A request as a card or row: whom it is about, what it says, and what may be done to it. */
export interface ChatContactRequestCard {
  readonly id: string;
  readonly userId: string;
  readonly name: string;
  readonly direction: ChatContactRequest["direction"];
  readonly detail: string;
  readonly actions: ReadonlyArray<ChatContactRequestAction>;
}

export function chatContactRequestCard(
  request: ChatContactRequest,
  resolve: M = mFallback,
): ChatContactRequestCard {
  const name = request.username ?? resolve(msg("Someone"));
  return request.direction === "incoming"
    ? {
        id: request.id,
        userId: request.userId,
        name,
        direction: "incoming",
        detail: resolve(CHAT_CONTACT_REQUEST_COPY.wantsToAddYou),
        actions: ["accept", "ignore", "block"],
      }
    : {
        id: request.id,
        userId: request.userId,
        name,
        direction: "outgoing",
        detail: resolve(CHAT_CONTACT_REQUEST_COPY.waiting),
        actions: ["withdraw"],
      };
}
