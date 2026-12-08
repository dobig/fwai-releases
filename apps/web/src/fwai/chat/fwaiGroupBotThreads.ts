// fwai: group AI threads outside the sidebar: the chat header's menu and the thread shortcuts.
// No imports, so the menu's modules stay loadable without the atom registry; `state/chat`
// installs the reader when it loads.
import type { ScopedThreadRef } from "@t3tools/contracts";

let reader: (threadRef: ScopedThreadRef) => boolean = () => false;

export function setGroupBotThreadReader(next: (threadRef: ScopedThreadRef) => boolean): void {
  reader = next;
}

/** Whether a thread is a group AI's (live or retired), read outside render. */
export function readIsGroupBotThread(threadRef: ScopedThreadRef): boolean {
  return reader(threadRef);
}

/** A group AI's thread offers no pin, settle, snooze or auto-settle. Spread after `supports`. */
export function groupBotMenuFlags(isGroupBot: boolean, titleRegeneration: boolean) {
  return isGroupBot
    ? {
        isPinned: false,
        supports: {
          settlement: false,
          autoSettleOptOut: false,
          snooze: false,
          pinning: false,
          titleRegeneration,
        },
      }
    : {};
}
