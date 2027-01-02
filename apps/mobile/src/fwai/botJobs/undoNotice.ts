// fwai: the last change to a job that can be taken back, offered for a moment in the sheet the user
// is in, as the web's toast is.
import { useSyncExternalStore } from "react";

export interface UndoNotice {
  readonly message: string;
  readonly undo: () => void;
}

const SHOWN_MS = 8_000;
let notice: UndoNotice | null = null;
let expiry: ReturnType<typeof setTimeout> | undefined;
const listeners = new Set<() => void>();

const set = (next: UndoNotice | null) => {
  clearTimeout(expiry);
  notice = next;
  for (const listener of listeners) listener();
};
export const dismissUndo = () => set(null);

/** Taken once: a second tap finds nothing to undo. */
export const offerUndo = (message: string, undo: () => void) => {
  const mine: UndoNotice = {
    message,
    undo: () => {
      if (notice !== mine) return;
      dismissUndo();
      undo();
    },
  };
  set(mine);
  expiry = setTimeout(dismissUndo, SHOWN_MS);
};

export const readUndo = () => notice;
export const useUndoNotice = () =>
  useSyncExternalStore((listener) => {
    listeners.add(listener);
    return () => void listeners.delete(listener);
  }, readUndo);
