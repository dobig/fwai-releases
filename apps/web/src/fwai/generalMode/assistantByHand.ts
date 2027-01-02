// fwai: the owner used the assistant's own controls, so it no longer turns on by itself.
import { getFwaiAccountSession } from "../../fwaiAccount/session";
import { recordAssistantByHand } from "./generalModeSignIn";

/** Call before the change is sent: a turn-on waiting for its Claude or link must not follow it. */
export function assistantUsedByHand(): void {
  const account = getFwaiAccountSession()?.getState();
  if (account?.status === "signedIn") recordAssistantByHand(account.user.id);
}
