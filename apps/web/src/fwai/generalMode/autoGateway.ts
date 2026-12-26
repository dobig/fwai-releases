// fwai: when a new sign-in turns the fwai Gateway on (dobig/fwai_code#828).
import type { FwaiGatewayQuota } from "@t3tools/client-runtime/fwai-gateway";
import type { EnvironmentId, FwaiGatewayConnectionState } from "@t3tools/contracts";

import {
  flipFwaiGateway,
  fwaiGatewayFlipEnded,
  switchFwaiGateway,
} from "../../fwaiGateway/fwaiGatewaySwitch";
import { clearNewSignIn, finishNewSignIn, readNewSignInPending } from "./generalModeSignIn";
import { GATEWAY_LOCK, oneAtATime } from "./oneAtATime";

interface LiveGateway {
  /** `null` until the server's state arrives. */
  readonly state: FwaiGatewayConnectionState | null;
  readonly routing: boolean | null;
  /** FwaiLocalCloudLink signs the server back in, because routing was on at sign-out. */
  readonly reauthorizing: boolean;
}

interface OwnEnvironment {
  readonly id: EnvironmentId;
  readonly username: string;
  /** Desktop only: FwaiLocalCloudLink moves the server's gateway session between accounts. */
  readonly movesAccounts: boolean;
  /**
   * False once the sign-in this attempt began for, its environment session or general mode is gone.
   * The attempt then stops and leaves the step to whoever holds it now: the same account signing in
   * again has a pending step that looks just like this one.
   */
  readonly isCurrent: () => boolean;
  /** Reads the values of this moment: they change while an earlier attempt finishes. */
  readonly read: () => LiveGateway;
  readonly otherAccountSignedIn: () => boolean;
  readonly readQuota: () => Promise<FwaiGatewayQuota>;
  readonly commands: Omit<Parameters<typeof switchFwaiGateway>[0], "next" | "connected">;
}

/** This window's latest attempt; it can outlive the account that made it. */
let lastAttempt: { readonly userCode: string; readonly approved: boolean } | null = null;

/**
 * What a pending sign-in does about the Gateway in general mode. `drop` ends the step and leaves
 * the Gateway as it is.
 */
function autoGatewayAction(
  { state, routing, reauthorizing }: LiveGateway,
  { username, movesAccounts }: OwnEnvironment,
): "wait" | "turn-on" | "drop" {
  switch (state?.status) {
    case undefined:
      return "wait";
    case "pending":
      // A sign-in started elsewhere: approving its code twice would fail and cancel it.
      if (state.userCode !== lastAttempt?.userCode) return "drop";
      // The previous account's attempt: about to end, or never approved and free to take over.
      return lastAttempt.approved ? "wait" : "turn-on";
    case "connected":
      if (state.username !== null && state.username !== username) {
        return movesAccounts ? "wait" : "drop";
      }
      if (routing === null) return "wait";
      return routing ? "drop" : "turn-on";
    case "signed-out":
    case "error":
      return movesAccounts && reauthorizing ? "wait" : "turn-on";
  }
}

/**
 * Moves the account's pending sign-in on, with what the client knows now; call it again when that
 * changes. Without quota the step ends; unread quota leaves it pending for the next call. Never
 * reports a failure: AI accounts shows the server's state, and its switch retries.
 */
export async function advanceAutoGateway(input: {
  readonly accountId: string;
  /** The saved mode is loaded, and first run, which offers the choice, is over. */
  readonly modeChosen: boolean;
  readonly professionalMode: boolean;
  /** `null` while it is still loading; `none` when this session has none of its own to change. */
  readonly environment: OwnEnvironment | "none" | null;
}): Promise<void> {
  const { accountId, environment } = input;
  if (!input.modeChosen) return;
  if (input.professionalMode) {
    // Also for a sign-in made in professional mode: a later switch to general mode is not one.
    clearNewSignIn();
    return;
  }
  if (environment === "none") finishNewSignIn("gateway", accountId);
  else if (environment !== null && readNewSignInPending("gateway", accountId)) {
    // A second approval of the same device code fails and would cancel another window's sign-in.
    await oneAtATime(GATEWAY_LOCK, () => attempt(accountId, environment));
  }
}

async function attempt(accountId: string, environment: OwnEnvironment): Promise<void> {
  let ran = false;
  let hasQuota = false;
  while (!ran) {
    await fwaiGatewayFlipEnded(environment.id);
    // Another window may have done it, the user flipped the switch, or the account signed out.
    if (!environment.isCurrent() || !readNewSignInPending("gateway", accountId)) return;
    const live = environment.read();
    const action = autoGatewayAction(live, environment);
    if (action === "drop") finishNewSignIn("gateway", accountId);
    if (action !== "turn-on") return;
    if (!hasQuota) {
      const quota = await environment.readQuota();
      if (!environment.isCurrent()) return;
      if (quota === "none") finishNewSignIn("gateway", accountId);
      if (quota !== "available") return;
      hasQuota = true;
      // Meanwhile the user or the server may have moved on.
      continue;
    }
    const outcome = await flipFwaiGateway(environment.id, "on", () => {
      finishNewSignIn("gateway", accountId);
      return switchFwaiGateway({
        ...guardedCommands(environment),
        next: true,
        connected: live.state?.status === "connected",
      });
    });
    ran = outcome.ran;
  }
}

/** Cancels a failed attempt unless the server moved on from it or another account signed in. */
function guardedCommands({
  commands,
  read,
  otherAccountSignedIn,
}: OwnEnvironment): OwnEnvironment["commands"] {
  let attemptCode: string | null = null;
  return {
    ...commands,
    approve: async (userCode) => {
      attemptCode = userCode;
      lastAttempt = { userCode, approved: false };
      await commands.approve(userCode);
      lastAttempt = { userCode, approved: true };
    },
    disconnect: async () => {
      const { state } = read();
      // The state may not show this attempt yet: only another one's, or a session, is left alone.
      const replaced =
        state?.status === "connected" ||
        (state?.status === "pending" && state.userCode !== attemptCode);
      return replaced || otherAccountSignedIn() ? { _tag: "Success" } : commands.disconnect();
    },
  };
}
