// fwai: English the server, the relay or a shared package writes, shown translated. The text is
// stored or sent to a model as it is, so only its display changes; anything else passes through.
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { type M, msg } from "gt-react";

const known: ReadonlySet<string> = new Set([
  // PersonalAgentError (packages/contracts/src/fwai/personalAgent.ts).
  msg(
    "This environment is not linked to fwai Connect, or cannot reach it, so it cannot reach other people's agents.",
  ),
  msg(
    "This provider cannot enforce read-only triage, so it cannot run fwai Bot. Choose Codex or Claude.",
  ),
  msg("fwai Bot is not on in this environment."),
  msg("No colleague has that name or account id."),
  msg("You can only ask agents of people in your organization."),
  msg("They have not turned on fwai Bot."),
  msg("They are not taking requests from you."),
  msg("Too many requests just now. Try again later."),
  msg("That request no longer exists."),
  msg("fwai Bot is not permitted to do that. Tick it in Settings → fwai Bot."),
  msg("That request is not valid."),
  msg("fwai Bot could not do that."),
  // handBack (PersonalAgentService.ts), stored as the proposal's summary.
  msg("fwai Bot could not prepare an answer. You can answer it yourself."),
  // flagSuspicious, stored with the proposal.
  msg("Asks the agent to ignore its rules"),
  msg("Asks for SSH keys"),
  msg("Asks for a .env file"),
  msg("Asks for secrets or credentials"),
  msg("Asks to run a command"),
  // The account's sign-in, sign-up and password forms (packages/shared/src/fwaiGateway.ts and
  // client-runtime's fwaiAccountSession.ts).
  msg("Could not reach the fwai account server. Try again."),
  msg("Incorrect username or password."),
  msg("Enter your username and password."),
  msg("This account is disabled."),
  msg("This account has been deleted."),
  msg("Too many incorrect codes. Sign in again."),
  msg("Too many incorrect codes. Send a new code."),
  msg("Too many attempts. Try again later."),
  msg("Incorrect code."),
  msg("The code expired. Sign in again."),
  msg("The code expired. Send a new code."),
  msg("This sign-in expired. Sign in again."),
  msg("The fwai account server does not accept this app yet."),
  msg("The fwai account server had a problem. Try again."),
  msg("Sign-in failed. Try again."),
  msg("Fill in every field."),
  msg("Usernames cannot contain @."),
  msg("Use at least 8 characters for the password."),
  msg("Enter your email address."),
  msg("Enter a valid email address."),
  msg("An invite code is required to sign up."),
  msg("This invite code is not valid."),
  msg("An account with this email already exists. Sign in instead."),
  msg("This username is taken."),
  msg("Sign-up is closed right now."),
  msg("Could not create the account. Try again."),
  msg("Could not send the code. Try again."),
  msg("Could not reset the password. Try again."),
  // switchFwaiGateway.
  msg("Could not start fwai Gateway sign-in. Try again."),
  msg("Could not turn on fwai Gateway."),
  // Set by fwaiAccountSession.ts when a sign-in ends.
  msg("Your session ended. Sign in again."),
  msg("This account is no longer active."),
  // FwaiGatewayAuth.ts on the server.
  msg("The fwai Gateway sign-in expired before it finished. Turn it on to try again."),
  msg("Could not reach fwai Gateway. Try again."),
  msg("fwai Gateway was signed out on this computer. Turn it on to sign in again."),
  msg("The fwai Gateway session ended. Turn it on to sign in again."),
  msg("Could not disconnect fwai Gateway."),
  // ThreadShareError.
  msg("This thread cannot be shared."),
  msg("Settled threads cannot be shared. Unsettle the thread first."),
  msg("A thread can have at most 50 shares."),
  msg("This thread is already shared with them."),
  msg("This share no longer exists."),
  msg("Only a share an agent proposed waits for your approval."),
  msg("Failed to read the thread."),
  msg("This link no longer works."),
  msg("This thread is a group chat's AI. Unbind it before sharing it."),
  // VaultError and VaultSyncError.
  msg("That vault entry no longer exists."),
  msg("Another entry visible to the same projects already has this name."),
  msg("Could not update the vault."),
  msg("Link this environment through fwai Connect to sync secrets."),
  msg("Could not reach fwai Connect. Try again."),
  msg("This environment does not sync secrets."),
  // SecretRequestError, on a secret request's card.
  msg("That vault entry no longer exists or is not available here."),
  msg("Could not save the secret to the vault."),
  msg("Another vault entry visible to this project already has that name."),
  msg("Enter a site such as example.com, or clear it to allow any site."),
  msg("Enter the site this secret may be typed into."),
  msg("Could not load the secret request."),
  msg("This secret request no longer exists."),
  msg("This secret request was already answered."),
  msg("This request asks for different values. Update the app and try again."),
  msg("The agent that asked has stopped, so this secret can't be used."),
  msg("Could not store the secret."),
  msg("Could not read the secret from the secret provider."),
  msg("Saved the secret, but could not update the request."),
]);

const RETRY_AFTER = /^Too many attempts\. Try again in (\d+) seconds\.$/;

const SECRET_PROVIDER_LOCKED =
  /^Could not read the secret from the secret provider "(.+)"\. Unlock it and try again, or enter the value\.$/s;

export function knownCopy(text: string, m: M): string {
  if (known.has(text)) return m(text);
  const seconds = RETRY_AFTER.exec(text)?.[1];
  if (seconds !== undefined) {
    return m(msg`Too many attempts. Try again in ${{ seconds }} seconds.`);
  }
  const provider = SECRET_PROVIDER_LOCKED.exec(text)?.[1];
  if (provider !== undefined) {
    return m(
      msg`Could not read the secret from the secret provider "${{ provider }}". Unlock it and try again, or enter the value.`,
    );
  }
  return text;
}

/** What to show for a failed command: its message, translated when it can be, or `fallback`. */
export function failureCopy(error: unknown, m: M, fallback: string): string {
  const message = errorDisplayMessage(error, m);
  return message === null ? fallback : knownCopy(message, m);
}
