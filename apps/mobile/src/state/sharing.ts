import { useAtomValue } from "@effect/atom-react";
import { waitsForAgentWork } from "@t3tools/client-runtime/fwai/agent-work-requests";
import { isSharedEnvironmentEntry } from "@t3tools/client-runtime/connection";
import {
  findSharedThread,
  threadCapabilities,
} from "@t3tools/client-runtime/sharing/shared-threads";
import { createSharedThreadAtoms } from "@t3tools/client-runtime/state/sharing";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import type { RelaySharedThread } from "@t3tools/contracts/relay";
import { Atom } from "effect/reactivity";

import { environmentCatalog } from "../connection/catalog";
import { connectionAtomRuntime } from "../connection/runtime";
import { appAtomRegistry } from "./atom-registry";
import { serverEnvironment } from "./server";
import { environmentShell } from "./shell";
import { environmentThreadShells } from "./threads";

export const sharedThreads = createSharedThreadAtoms(connectionAtomRuntime, {
  removedThreads: (get, environmentId) =>
    get(sharedEnvironmentAtom(environmentId))
      ? get(environmentShell.stateValueAtom(environmentId)).removedAt
      : undefined,
});

const NOT_SHARED_ATOM = Atom.make(false);
const NO_SHARED_THREAD_ATOM = Atom.make<RelaySharedThread | null>(null);

export const sharedEnvironmentAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) => {
    const entry = get(environmentCatalog.catalogValueAtom).entries.get(environmentId);
    return entry !== undefined && isSharedEnvironmentEntry(entry);
  }),
);

const sharedThreadAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.family((threadId: ThreadId) =>
    Atom.make((get) =>
      findSharedThread(get(sharedThreads.stateValueAtom).threads, environmentId, threadId),
    ),
  ),
);

/** Whether what the thread waits on is a colleague's work's, which only its owner answers. */
const agentWorkWaitsAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.family((threadId: ThreadId) =>
    Atom.make((get) =>
      waitsForAgentWork(get(environmentThreadShells.threadShellAtom({ environmentId, threadId }))),
    ),
  ),
);

export function useIsSharedEnvironment(environmentId: EnvironmentId | null): boolean {
  return useAtomValue(
    environmentId === null ? NOT_SHARED_ATOM : sharedEnvironmentAtom(environmentId),
  );
}

/** What this account may do in a thread; everything unless its environment was shared with them. */
export function useThreadCapabilities(
  environmentId: EnvironmentId | null,
  threadId: ThreadId | null,
) {
  const sharedEnvironment = useIsSharedEnvironment(environmentId);
  const shared = useAtomValue(
    !sharedEnvironment || environmentId === null || threadId === null
      ? NO_SHARED_THREAD_ATOM
      : sharedThreadAtom(environmentId)(threadId),
  );
  const role = shared?.role ?? null;
  const agentWork = useAtomValue(
    !sharedEnvironment || environmentId === null || threadId === null
      ? NOT_SHARED_ATOM
      : agentWorkWaitsAtom(environmentId)(threadId),
  );
  return {
    sharedEnvironment,
    role,
    ...threadCapabilities({
      sharedEnvironment,
      role,
      requireApproval: shared?.requireApproval,
      agentWork,
    }),
  };
}

/** Whether a share holds this account's runs in a thread to the owner's approval; false in its own environments. */
export function readSharedThreadNeedsApproval(environmentId: EnvironmentId, threadId: ThreadId) {
  if (!appAtomRegistry.get(sharedEnvironmentAtom(environmentId))) return false;
  return appAtomRegistry.get(sharedThreadAtom(environmentId)(threadId))?.requireApproval !== false;
}

const NO_OWNER_ATOM = Atom.make<string | null>(null);

const sharedEnvironmentOwnerAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make(
    (get) =>
      get(sharedThreads.stateValueAtom).threads.find(
        (thread) => thread.environmentId === environmentId,
      )?.ownerSub ?? null,
  ),
);

/** The gateway account that owns a shared environment; null for the user's own environments. */
export function useSharedEnvironmentOwner(environmentId: EnvironmentId): string | null {
  const shared = useIsSharedEnvironment(environmentId);
  return useAtomValue(shared ? sharedEnvironmentOwnerAtom(environmentId) : NO_OWNER_ATOM);
}

/** "Share thread" needs `access:write` on the owner's own environment. */
export const canShareThreadAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make(
    (get) =>
      !get(sharedEnvironmentAtom(environmentId)) &&
      get(serverEnvironment.grantThreadShare.permissionAtom(environmentId)),
  ).pipe(Atom.withLabel(`thread-share:available:${environmentId}`)),
);

/** Guest links need their permission and the environment's Guest links beta turned on. */
export const canShareWithGuestAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make(
    (get) =>
      !get(sharedEnvironmentAtom(environmentId)) &&
      get(serverEnvironment.createGuestShare.permissionAtom(environmentId)) &&
      get(serverEnvironment.configValueAtom(environmentId))?.settings.guestSharingEnabled === true,
  ).pipe(Atom.withLabel(`guest-share:available:${environmentId}`)),
);

const CANNOT_SHARE_ATOM = Atom.make(false);

export function useCanShareThread(environmentId: EnvironmentId | null): boolean {
  return useAtomValue(
    environmentId === null ? CANNOT_SHARE_ATOM : canShareThreadAtom(environmentId),
  );
}

export interface SharedByMeThread {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly title: string;
  readonly shareCount: number;
  readonly proposedShareCount: number;
}

let previousSharedByMe: ReadonlyArray<SharedByMeThread> = [];

/** This account's own threads with shares of any status; kept stable while unrelated threads stream. */
export const sharedByMeThreadsAtom = Atom.make((get) => {
  const next = get(environmentThreadShells.threadShellsAtom).flatMap((thread) =>
    (thread.shareCount ?? 0) > 0 &&
    thread.archivedAt === null &&
    !get(sharedEnvironmentAtom(thread.environmentId))
      ? [
          {
            environmentId: thread.environmentId,
            threadId: thread.id,
            title: thread.title,
            shareCount: thread.shareCount ?? 0,
            proposedShareCount: thread.proposedShareCount ?? 0,
          },
        ]
      : [],
  );
  if (JSON.stringify(next) !== JSON.stringify(previousSharedByMe)) previousSharedByMe = next;
  return previousSharedByMe;
}).pipe(Atom.withLabel("thread-share:shared-by-me"));
