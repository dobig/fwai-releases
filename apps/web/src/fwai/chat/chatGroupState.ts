import { Atom } from "effect/reactivity";

/**
 * The group a "New group" just made, so its page opens the invite dialog once it shows; the
 * sidebar that made it may close (narrow windows) before the page mounts.
 */
export const chatInviteAfterCreateAtom = Atom.make<string | null>(null).pipe(
  Atom.keepAlive,
  Atom.withLabel("chat-invite-after-create"),
);
