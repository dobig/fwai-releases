// fwai: the one attempt of this launch to link the environment failed, so nothing that waits for the
// link should wait any longer. A link made later shows in the environment's own link state.
import { useSyncExternalStore } from "react";

const failed = new Set<string>();
const listeners = new Set<() => void>();
const keyOf = (accountId: string, environmentId: string) => `${accountId}:${environmentId}`;

export function reportConnectAutoEnableFailed(accountId: string, environmentId: string): void {
  failed.add(keyOf(accountId, environmentId));
  for (const listener of listeners) listener();
}

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};

export function useConnectAutoEnableFailed(accountId: string, environmentId: string): boolean {
  return useSyncExternalStore(subscribe, () => failed.has(keyOf(accountId, environmentId)));
}
