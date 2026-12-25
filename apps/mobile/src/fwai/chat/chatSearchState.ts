import { Atom } from "effect/reactivity";

/**
 * A search hit picked in the search sheet, for its conversation's screen to show; the sheet closes
 * before that screen is focused. `at` tells two picks of one message apart.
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
