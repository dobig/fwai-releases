import { Atom } from "effect/reactivity";

import { appAtomRegistry } from "~/rpc/atomRegistry";

/**
 * A search hit picked anywhere, for its conversation's page to show once it mounts; the sidebar
 * that picked it may close first (narrow windows). `at` tells two picks of one message apart.
 */
export interface ChatJumpTarget {
  readonly conversationId: string;
  readonly seq: number;
  readonly at: number;
}

export const chatJumpAtom = Atom.make<ChatJumpTarget | null>(null).pipe(
  Atom.keepAlive,
  Atom.withLabel("chat-jump"),
);

/** The sidebar's search text, kept while pages change so results stay as a hit opens. */
export const chatSidebarQueryAtom = Atom.make("").pipe(
  Atom.keepAlive,
  Atom.withLabel("chat-sidebar-query"),
);

/** Bumped by the command palette to focus the sidebar's search field. */
export const chatSearchFocusAtom = Atom.make(0).pipe(
  Atom.keepAlive,
  Atom.withLabel("chat-search-focus"),
);

export function focusChatSearch(): void {
  appAtomRegistry.set(chatSearchFocusAtom, appAtomRegistry.get(chatSearchFocusAtom) + 1);
}
