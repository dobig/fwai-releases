// fwai: moves the local server's gateway session to the account the desktop is signed in to.
import type { FwaiGatewayQuota } from "@t3tools/client-runtime/fwai-gateway";
import type { EnvironmentId, FwaiGatewayConnectionState } from "@t3tools/contracts";

import {
  flipFwaiGateway,
  fwaiGatewayFlipEnded,
  switchFwaiGateway,
} from "../../fwaiGateway/fwaiGatewaySwitch";
import { finishNewSignIn } from "../generalMode/generalModeSignIn";

interface GatewaySession {
  readonly environmentId: EnvironmentId;
  /**
   * False once what this was started for is over: the attempt then stops and leaves the due
   * restore and the new sign-in's step as they are, even to the same account signing in again.
   */
  readonly isCurrent: () => boolean;
  /** The values of this moment; a session that was just ended reads as signed out. */
  readonly read: () => {
    readonly state: FwaiGatewayConnectionState | null;
    readonly routing: boolean | null;
    /** Routing was on under the previous sign-in and is still to be restored. */
    readonly reauthorizing: boolean;
  };
  readonly setReauthorizing: (due: boolean) => void;
  readonly commands: Pick<Parameters<typeof switchFwaiGateway>[0], "disconnect">;
}

interface GatewayMove extends GatewaySession {
  readonly accountId: string;
  readonly username: string;
  readonly readQuota: () => Promise<FwaiGatewayQuota>;
  readonly commands: Omit<Parameters<typeof switchFwaiGateway>[0], "next" | "connected">;
}

/**
 * "end" ends the previous account's session, "restore" signs this account in where routing was on,
 * and "settle" drops a restore that a session signed in some other way has replaced.
 */
function nextStep(input: GatewayMove): "end" | "restore" | "settle" | null {
  if (!input.isCurrent()) return null;
  const { state, routing, reauthorizing } = input.read();
  switch (state?.status) {
    case "signed-out":
    case "error":
      return reauthorizing ? "restore" : null;
    case "connected":
      if (state.username === null || state.username === input.username) {
        return reauthorizing ? "settle" : null;
      }
      return routing === null ? null : "end";
    default:
      return null;
  }
}

/** Ending the session turns routing off, so what it was is kept first. */
async function endSession({ read, setReauthorizing, commands }: GatewaySession): Promise<boolean> {
  const { state, routing } = read();
  if (routing || state?.status === "pending") setReauthorizing(true);
  return (await commands.disconnect())._tag !== "Failure";
}

/** At sign-out, after a flip still running; `isCurrent` turns false once an account signs in. */
export async function endGatewayAtSignOut(input: GatewaySession): Promise<void> {
  while (input.isCurrent()) {
    const { ran } = await flipFwaiGateway(input.environmentId, "off", async () => {
      await endSession(input);
      return null;
    });
    if (ran) return;
    await fwaiGatewayFlipEnded(input.environmentId);
  }
}

/**
 * Takes turns with the user's switch, the sign-out and the automatic sign-in, and decides anew
 * after each wait: by then the account or the server may have moved on. A session that could not be
 * ended, or quota that could not be read, leaves the rest due; call it again when that may have
 * changed.
 */
export async function moveGatewayAccount(input: GatewayMove): Promise<void> {
  const { environmentId, accountId, commands, setReauthorizing } = input;
  let quota: FwaiGatewayQuota | null = null;
  while (true) {
    await fwaiGatewayFlipEnded(environmentId);
    const step = nextStep(input);
    if (step === null) return;
    if (step === "settle") return setReauthorizing(false);
    if (step === "end") {
      let ended = true;
      await flipFwaiGateway(environmentId, "off", async () => {
        ended = await endSession(input);
        return null;
      });
      if (!ended) return;
      continue;
    }
    if (quota === null) {
      quota = await input.readQuota();
      if (quota === "unknown") return;
      continue;
    }
    if (quota === "none") {
      setReauthorizing(false);
      finishNewSignIn("gateway", accountId);
      return;
    }
    const outcome = await flipFwaiGateway(environmentId, "on", () => {
      // Signing the server back in here is all a new sign-in needs.
      finishNewSignIn("gateway", accountId);
      return switchFwaiGateway({ ...commands, next: true, connected: false });
    });
    if (!outcome.ran) continue;
    // Tried once, whatever came of it; cut short by a sign-out, it stays due.
    if (input.isCurrent()) setReauthorizing(false);
    if (outcome.error !== null) {
      console.warn("fwai: could not move the local environment to this account.", outcome.error);
    }
    return;
  }
}
