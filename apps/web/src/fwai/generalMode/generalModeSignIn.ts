// fwai: what a new account sign-in still has to set up in general mode (dobig/fwai_code#833).
import { useSyncExternalStore } from "react";

type NewSignInStep = "gateway";

/**
 * Holds the `accountKey` of the latest sign-in, the gateway's user id (`FwaiAccountUser.id`): an
 * account can change its username and email, never its id.
 */
const STORAGE_KEYS: Readonly<Record<NewSignInStep, string>> = {
  gateway: "fwai:new-sign-in:v1:gateway",
};
const ALL_KEYS = Object.values(STORAGE_KEYS);
/** The account whose owner used fwai Bot's controls here since signing in. */
const BY_HAND_KEY = "fwai:assistant-by-hand:v1";

const listeners = new Set<() => void>();
const notify = () => {
  for (const listener of listeners) listener();
};

function readStored(key: string): string | null {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

/** The account that signed in while this page was open; unlike the step, a reload forgets it. */
let signedInHere: string | null = null;

export const isSignedInHere = (accountKey: string): boolean => signedInHere === accountKey;

export function forgetSignedInHere(): void {
  signedInHere = null;
}

/** Records a new account sign-in for its step; survives a reload. */
export function recordNewSignIn(accountKey: string): void {
  signedInHere = accountKey;
  try {
    for (const key of ALL_KEYS) window.localStorage.setItem(key, accountKey);
    window.localStorage.removeItem(BY_HAND_KEY);
  } catch {
    // Without storage nothing is set up automatically.
  }
  notify();
}

function forget(keys: ReadonlyArray<string>): void {
  if (keys.length === 0) return;
  try {
    for (const key of keys) window.localStorage.removeItem(key);
  } catch {
    // Storage that cannot be written holds no sign-in either.
  }
  notify();
}

export function readNewSignInPending(step: NewSignInStep, accountKey: string): boolean {
  return readStored(STORAGE_KEYS[step]) === accountKey;
}

function subscribe(listener: () => void): () => void {
  const onStorage = (event: StorageEvent) => {
    if (event.key === null || ALL_KEYS.includes(event.key)) listener();
  };
  listeners.add(listener);
  window.addEventListener("storage", onStorage);
  return () => {
    listeners.delete(listener);
    window.removeEventListener("storage", onStorage);
  };
}

/** True while the current account's new sign-in still has this step to do. */
export function useNewSignInPending(step: NewSignInStep, accountKey: string): boolean {
  return useSyncExternalStore(
    subscribe,
    () => readNewSignInPending(step, accountKey),
    () => false,
  );
}

/** This step is done, refused or no longer wanted. */
export function finishNewSignIn(step: NewSignInStep, accountKey: string): void {
  if (readNewSignInPending(step, accountKey)) forget([STORAGE_KEYS[step]]);
}

/** fwai Bot then no longer turns on by itself here, until the next sign-in. */
export function recordAssistantByHand(accountKey: string): void {
  try {
    window.localStorage.setItem(BY_HAND_KEY, accountKey);
  } catch {
    // Without storage it is forgotten.
  }
  notify();
}

export const isAssistantByHand = (accountKey: string): boolean =>
  readStored(BY_HAND_KEY) === accountKey;

/** Forgets the step, at sign-out. */
export function clearNewSignIn(): void {
  signedInHere = null;
  forget(ALL_KEYS.filter((key) => readStored(key) !== null));
}
