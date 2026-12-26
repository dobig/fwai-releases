// fwai: the server's answer to a disconnect can overtake the state it pushes.
import type { FwaiGatewayConnectionState } from "@t3tools/contracts";

/** By the state object that showed the session: a later sign-in arrives as another object. */
const endedSessions = new WeakSet<FwaiGatewayConnectionState>();

/** Every disconnect of this window goes through here, so none reads as still connected after it. */
export async function endingGatewaySession<R extends { readonly _tag: string }>(
  readState: () => FwaiGatewayConnectionState | null,
  disconnect: () => Promise<R>,
): Promise<R> {
  const result = await disconnect();
  const state = readState();
  const open = state?.status === "connected" || state?.status === "pending";
  if (result._tag !== "Failure" && open) endedSessions.add(state);
  return result;
}

export const isEndedGatewaySession = (state: FwaiGatewayConnectionState | null): boolean =>
  state !== null && endedSessions.has(state);
