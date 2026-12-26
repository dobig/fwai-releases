// fwai: the owner used the assistant's own controls, so a new sign-in no longer sets it up.
import { getFwaiAccountSession } from "../../fwaiAccount/session";
import { finishNewSignIn } from "./generalModeSignIn";

/** Call before the change is sent: a turn-on waiting for its Claude or link must not follow it. */
export function assistantUsedByHand(): void {
  const account = getFwaiAccountSession()?.getState();
  if (account?.status === "signedIn") finishNewSignIn("assistant", account.user.id);
}
