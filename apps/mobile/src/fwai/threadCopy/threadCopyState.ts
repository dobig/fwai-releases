import { enabledEnvironmentIds } from "@t3tools/client-runtime/state/connections";
import { createThreadCopyAtoms } from "@t3tools/client-runtime/state/fwai-thread-copy";
import type { EnvironmentId } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { Atom } from "effect/reactivity";

import { environmentCatalog } from "../../connection/catalog";
import { connectionAtomRuntime } from "../../connection/runtime";
import { appAtomRegistry } from "../../state/atom-registry";
import { attachmentEnvironment } from "../../state/attachments";
import { environmentPresentations } from "../../state/presentation";
import { environmentSession } from "../../state/session";
import { sharedEnvironmentAtom } from "../../state/sharing";
import { environmentShell } from "../../state/shell";

export const threadCopy = createThreadCopyAtoms(connectionAtomRuntime, {
  attachments: attachmentEnvironment,
  readPreparedConnection: (environmentId) =>
    Option.getOrNull(
      appAtomRegistry.get(environmentSession.preparedConnectionValueAtom(environmentId)),
    ),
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
    if (get(sharedEnvironmentAtom(sourceId))) return [];
    if (!get(threadCopy.exportThread.permissionAtom(sourceId))) return [];
    return [...enabledEnvironmentIds(get(environmentCatalog.catalogValueAtom))].filter(
      (environmentId) =>
        environmentId !== sourceId &&
        get(environmentShell.stateValueAtom(environmentId)).status === "live" &&
        !get(sharedEnvironmentAtom(environmentId)) &&
        get(threadCopy.importThread.permissionAtom(environmentId)),
    );
  }).pipe(Atom.withLabel(`thread-copy:targets:${sourceId}`)),
);

export const canCopyThreadAtom = Atom.family((sourceId: EnvironmentId) =>
  Atom.make((get) => get(threadCopyTargetsAtom(sourceId)).length > 0).pipe(
    Atom.withLabel(`thread-copy:available:${sourceId}`),
  ),
);

export type ThreadCopyParams = {
  readonly environmentId: string;
  readonly threadId: string;
};
