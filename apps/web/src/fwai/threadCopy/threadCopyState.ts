import { createThreadCopyAtoms } from "@t3tools/client-runtime/state/fwai-thread-copy";
import type { EnvironmentId } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";

import { connectionAtomRuntime } from "../../connection/runtime";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { attachmentEnvironment } from "../../state/attachments";
import { environmentPresentations } from "../../state/presentation";
import { readPreparedConnection } from "../../state/session";
import { isSharedEnvironmentAtom } from "../../state/sharing";
import { liveShellEnvironmentIdsAtom } from "../../state/shell";
import { setThreadCopyAvailability } from "./threadCopyDialogState";

export const threadCopy = createThreadCopyAtoms(connectionAtomRuntime, {
  attachments: attachmentEnvironment,
  readPreparedConnection,
  readAdvertisedMaxUploadBytes: (environmentId) =>
    appAtomRegistry.get(environmentPresentations.serverConfigsAtom).get(environmentId)?.environment
      .capabilities.fileAttachments?.maxUploadBytes,
});

/**
 * Environments a thread of `sourceId` can be copied to: the account's own (never one shared with
 * it), live now, other than the source, that let this client create threads there.
 */
export const threadCopyTargetsAtom = Atom.family((sourceId: EnvironmentId) =>
  Atom.make((get): ReadonlyArray<EnvironmentId> => {
    if (get(isSharedEnvironmentAtom(sourceId))) return [];
    if (!get(threadCopy.exportThread.permissionAtom(sourceId))) return [];
    return [...get(liveShellEnvironmentIdsAtom)].filter(
      (environmentId) =>
        environmentId !== sourceId &&
        !get(isSharedEnvironmentAtom(environmentId)) &&
        get(threadCopy.importThread.permissionAtom(environmentId)),
    );
  }).pipe(Atom.withLabel(`thread-copy:targets:${sourceId}`)),
);

const canCopyThreadAtom = Atom.family((sourceId: EnvironmentId) =>
  Atom.make((get) => get(threadCopyTargetsAtom(sourceId)).length > 0).pipe(
    Atom.withLabel(`thread-copy:available:${sourceId}`),
  ),
);

/**
 * Whether each live environment has somewhere to copy to. The dialog host keeps it mounted, so
 * the permission and session atoms behind it stay current for menus that read it on open.
 */
export const threadCopyAvailabilityAtom = Atom.make(
  (get): ReadonlyMap<EnvironmentId, boolean> =>
    new Map(
      [...get(liveShellEnvironmentIdsAtom)].map((environmentId) => [
        environmentId,
        get(canCopyThreadAtom(environmentId)),
      ]),
    ),
).pipe(Atom.withLabel("thread-copy:availability"));

setThreadCopyAvailability((environmentId) => appAtomRegistry.get(canCopyThreadAtom(environmentId)));
