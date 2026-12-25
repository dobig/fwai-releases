import { useSyncExternalStore } from "react";

const NOTICE_MS = 4000;
let current: string | null = null;
let timer: ReturnType<typeof setTimeout> | undefined;
const listeners = new Set<() => void>();

function set(next: string | null) {
  current = next;
  for (const listener of listeners) listener();
}

/** A short confirmation the Messages tab shows at its top, such as an ignored invitation. */
export function showChatNotice(text: string) {
  clearTimeout(timer);
  set(text);
  timer = setTimeout(() => set(null), NOTICE_MS);
}

export function dismissChatNotice() {
  clearTimeout(timer);
  set(null);
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useChatNotice(): string | null {
  return useSyncExternalStore(
    subscribe,
    () => current,
    () => current,
  );
}
