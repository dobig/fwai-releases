import type { ScopedThreadRef } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";

import { appAtomRegistry } from "../../state/atom-registry";

/** Which thread has the share sheet open; the app root renders it once. */
export const threadShareSheetThreadAtom = Atom.make<ScopedThreadRef | null>(null).pipe(
  Atom.keepAlive,
  Atom.withLabel("thread-share:sheet-thread"),
);

/** Opens the share sheet for a thread from any surface: menus, the palette, `/share`. */
export function openThreadShareSheet(threadRef: ScopedThreadRef): void {
  appAtomRegistry.set(threadShareSheetThreadAtom, threadRef);
}

export function closeThreadShareSheet(): void {
  appAtomRegistry.set(threadShareSheetThreadAtom, null);
}
