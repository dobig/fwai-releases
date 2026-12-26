import type { FwaiGatewayConnectionState } from "@t3tools/contracts";
import { useSyncExternalStore } from "react";
import { msg } from "gt-react";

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

const flips = new Map<string, { readonly flip: FwaiGatewayFlip; readonly ended: Promise<void> }>();
const listeners = new Set<() => void>();
const notify = () => {
  for (const listener of listeners) listener();
};

/**
 * One flip at a time per environment, across every switch showing it and what runs without one;
 * a flip asked for while one runs is ignored (the switches are disabled meanwhile).
 */
export async function flipFwaiGateway(
  key: string,
  flip: FwaiGatewayFlip,
  run: () => Promise<string | null>,
): Promise<{ readonly ran: false } | { readonly ran: true; readonly error: string | null }> {
  if (flips.has(key)) return { ran: false };
  let end = () => {};
  flips.set(key, { flip, ended: new Promise((resolve) => (end = resolve)) });
  notify();
  try {
    return { ran: true, error: await run() };
  } finally {
    flips.delete(key);
    end();
    notify();
  }
}

/** Resolves once the flip running now, if any, has ended. */
export async function fwaiGatewayFlipEnded(key: string): Promise<void> {
  await flips.get(key)?.ended;
}

/** The flip running now, whoever started it. */
export function useFwaiGatewayFlip(key: string): FwaiGatewayFlip | null {
  return useSyncExternalStore(
    subscribeFlips,
    () => flips.get(key)?.flip ?? null,
    () => null,
  );
}

function subscribeFlips(listener: () => void): () => void {
  listeners.add(listener);
  return () => void listeners.delete(listener);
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
  /** A promise, if returned, holds the flip until the setting is saved. */
  readonly updateSettings: (patch: { readonly fwaiGatewayEnabled: boolean }) => unknown;
}): Promise<string | null> {
  if (!input.next) {
    // The server signs its gateway session out and clears the setting in one step.
    const result = await input.disconnect();
    if (result._tag === "Failure") input.updateSettings({ fwaiGatewayEnabled: false });
    return null;
  }
  if (input.connected) {
    await input.updateSettings({ fwaiGatewayEnabled: true });
    return null;
  }
  const result = await input.connect();
  if (result._tag === "Failure") return msg("Could not start fwai Gateway sign-in. Try again.");
  try {
    await input.approve(result.value.userCode);
  } catch (cause) {
    // Otherwise the server waits for an approval that never comes until the code expires.
    await input.disconnect();
    return cause instanceof Error ? cause.message : msg("Could not turn on fwai Gateway.");
  }
  // The server turns routing on itself once its sign-in produces a token, and reports a
  // failure in its state; turning it on here would claim a session the server may never get.
  return null;
}
