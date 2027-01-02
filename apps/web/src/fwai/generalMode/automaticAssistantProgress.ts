// fwai: whether this window may still turn fwai Bot on by itself, for the invite that must not come
// first. NewSignInAssistant reports it; nothing reported yet is `waiting`.
import { useSyncExternalStore } from "react";

import type { AssistantOutcome } from "./settleNewSignInAssistant";

/**
 * `noProvider`: only a provider is missing, and one set up later still turns it on. `wasOn`: the owner
 * had it before, so nothing is offered either. `never`: not from here as things stand.
 */
export type AutomaticAssistantProgress = "waiting" | "noProvider" | "wasOn" | "never";

const AFTER: Readonly<Record<AssistantOutcome, AutomaticAssistantProgress>> = {
  // Until the relay says so too.
  on: "waiting",
  unanswered: "waiting",
  noProvider: "noProvider",
  wasOn: "wasOn",
  // Another computer is away, and only its owner knows whether it was turned off there: they may be asked.
  unseen: "never",
  over: "never",
};
export const progressAfter = (outcome: AssistantOutcome): AutomaticAssistantProgress =>
  AFTER[outcome];

let reported: {
  readonly accountId: string;
  readonly progress: AutomaticAssistantProgress;
} | null = null;
const listeners = new Set<() => void>();

/**
 * The accounts found to have had the Bot before, each a fact for good. The computer that says so may
 * be away, or no longer the account's, the next time.
 */
const WAS_ON_KEY = "fwai:assistant-was-on:v1";
/** Those the storage would not take, for this run. */
const wasOn = new Set<string>();

function storedWasOn(): ReadonlyArray<string> {
  try {
    const stored: unknown = JSON.parse(window.localStorage.getItem(WAS_ON_KEY) ?? "[]");
    return Array.isArray(stored) ? stored.filter((id) => typeof id === "string") : [];
  } catch {
    return [];
  }
}

export const isKnownWasOn = (accountId: string): boolean =>
  wasOn.has(accountId) || storedWasOn().includes(accountId);

export function rememberWasOn(accountId: string): void {
  if (isKnownWasOn(accountId)) return;
  try {
    window.localStorage.setItem(WAS_ON_KEY, JSON.stringify([...storedWasOn(), accountId]));
  } catch {
    wasOn.add(accountId);
  }
}

export function reportAutomaticAssistant(
  accountId: string,
  progress: AutomaticAssistantProgress,
): void {
  reported = { accountId, progress };
  for (const listener of listeners) listener();
}

export const readAutomaticAssistant = (accountId: string): AutomaticAssistantProgress =>
  isKnownWasOn(accountId)
    ? "wasOn"
    : reported?.accountId === accountId
      ? reported.progress
      : "waiting";

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};

export function useAutomaticAssistant(accountId: string): AutomaticAssistantProgress {
  return useSyncExternalStore(subscribe, () => readAutomaticAssistant(accountId));
}
