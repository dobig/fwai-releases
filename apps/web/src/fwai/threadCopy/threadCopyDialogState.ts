import type { EnvironmentId, ScopedThreadRef } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";

import { appAtomRegistry } from "../../rpc/atomRegistry";

/** Which thread has the copy dialog open; the menus and palette close before it renders. */
export const threadCopyDialogThreadAtom = Atom.make<ScopedThreadRef | null>(null).pipe(
  Atom.keepAlive,
  Atom.withLabel("thread-copy:dialog-thread"),
);

export function openThreadCopyDialog(threadRef: ScopedThreadRef): void {
  appAtomRegistry.set(threadCopyDialogThreadAtom, threadRef);
}

export function closeThreadCopyDialog(): void {
  appAtomRegistry.set(threadCopyDialogThreadAtom, null);
}

// The menus read availability through here, so they never load the connection runtime; the
// dialog host, mounted with the app, installs the real check (threadCopyState.ts).
let canCopyThread: (environmentId: EnvironmentId) => boolean = () => false;

export function setThreadCopyAvailability(read: (environmentId: EnvironmentId) => boolean): void {
  canCopyThread = read;
}

export function readCanCopyThread(environmentId: EnvironmentId): boolean {
  return canCopyThread(environmentId);
}
