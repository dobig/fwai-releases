import type { FwaiGatewayConnectionState } from "@t3tools/contracts";

export type FwaiGatewayFlip = "on" | "off";

/**
 * What the fwai Gateway switch shows. The setting alone does not make it On: the environment's
 * server must hold a gateway session too, or its cloud link and routed CLIs are down.
 */
export function fwaiGatewaySwitchView(input: {
  readonly enabled: boolean;
  /** `null` until the server's state arrives. */
  readonly state: FwaiGatewayConnectionState | null;
  readonly flipping: FwaiGatewayFlip | null;
}): { readonly on: boolean; readonly pending: boolean; readonly reconnect: boolean } {
  const { enabled, state, flipping } = input;
  const serverPending = state?.status === "pending";
  const signedOut = state?.status === "signed-out" || state?.status === "error";
  return {
    on:
      flipping !== null
        ? flipping === "on"
        : serverPending || (enabled && (state === null || state.status === "connected")),
    pending: flipping !== null || serverPending,
    reconnect: flipping === null && enabled && signedOut,
  };
}

const flipping = new Set<string>();

/**
 * One flip at a time per environment, across every switch showing it; a flip asked for while
 * one runs is ignored (the switches are disabled meanwhile).
 */
export async function flipFwaiGateway(
  key: string,
  run: () => Promise<string | null>,
): Promise<{ readonly ran: false } | { readonly ran: true; readonly error: string | null }> {
  if (flipping.has(key)) return { ran: false };
  flipping.add(key);
  try {
    return { ran: true, error: await run() };
  } finally {
    flipping.delete(key);
  }
}

// Outside the hook: the React Compiler cannot lower try/finally or a throw inside try.
export async function switchFwaiGateway(input: {
  readonly next: boolean;
  readonly connected: boolean;
  readonly connect: () => Promise<
    | { readonly _tag: "Success"; readonly value: { readonly userCode: string } }
    | { readonly _tag: "Failure" }
  >;
  readonly disconnect: () => Promise<{ readonly _tag: string }>;
  readonly approve: (userCode: string) => Promise<void>;
  readonly updateSettings: (patch: { readonly fwaiGatewayEnabled: boolean }) => void;
}): Promise<string | null> {
  if (!input.next) {
    // The server signs its gateway session out and clears the setting in one step.
    const result = await input.disconnect();
    if (result._tag === "Failure") input.updateSettings({ fwaiGatewayEnabled: false });
    return null;
  }
  if (input.connected) {
    input.updateSettings({ fwaiGatewayEnabled: true });
    return null;
  }
  const result = await input.connect();
  if (result._tag === "Failure") return "Could not start fwai Gateway sign-in. Try again.";
  try {
    await input.approve(result.value.userCode);
  } catch (cause) {
    // Otherwise the server waits for an approval that never comes until the code expires.
    await input.disconnect();
    return cause instanceof Error ? cause.message : "Could not turn on fwai Gateway.";
  }
  // The server turns routing on itself once its sign-in produces a token, and reports a
  // failure in its state; turning it on here would claim a session the server may never get.
  return null;
}
