// fwai: what fwai Bot's tasks wait on the user for, on the web and desktop.
import { useAtomValue } from "@effect/atom-react";
import { parseScopedThreadKey, scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  createJobAsksState,
  withoutCards,
  withoutListed,
} from "@t3tools/client-runtime/state/fwai-job-asks";
import { createRemoteAsksAtom } from "@t3tools/client-runtime/state/fwai-remote-asks";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId, ScopedThreadRef, ThreadId } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { createContext, useContext } from "react";

import { connectionAtomRuntime } from "../../connection/runtime";
import { environmentPresentations } from "../../state/presentation";
import { serverEnvironment } from "../../state/server";
import { isSharedEnvironmentAtom } from "../../state/sharing";
import {
  childThreadApprovalsAtom as allChildThreadApprovalsAtom,
  environmentThreadDetails,
  environmentThreadShells,
} from "../../state/threads";
import { fwaiWebFeatureOpen } from "../fwaiFeatureEnvironment";

const open = fwaiWebFeatureOpen("botJobs");
const isOwnConnectedEnvironmentAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make(
    (get) =>
      !get(isSharedEnvironmentAtom(environmentId)) &&
      get(environmentPresentations.connectionPhaseAtom(environmentId)) === "connected",
  ),
);

export const jobAsks = createJobAsksState({
  runtime: connectionAtomRuntime,
  open,
  serverConfigAtom: serverEnvironment.configValueAtom,
  isSharedEnvironmentAtom,
  childThreadInputsAtom: (ref) => environmentThreadShells.childThreadInputsAtom(ref),
  threadShellAtom: (ref) => environmentThreadShells.threadShellAtom(ref),
  pendingRequestsAtom: (ref) => environmentThreadDetails.pendingRequestsAtom(ref),
  remoteAsksAtom: createRemoteAsksAtom({
    open,
    isOwnConnectedEnvironmentAtom,
    childThreadInputsAtom: (ref) => environmentThreadShells.childThreadInputsAtom(ref),
    threadShellAtom: (ref) => environmentThreadShells.threadShellAtom(ref),
    threadStateAtom: (ref) => environmentThreadDetails.stateAtom(ref),
  }),
});

const NOTHING = Atom.make<ReadonlyArray<ThreadId>>([]);

/** A child thread's cards but those the server's list has: `TaskAsks` shows them. */
export function useWithoutTaskAsks<Entry extends { readonly thread: ScopedThreadRef }>(
  threadRef: ScopedThreadRef | null,
  entries: ReadonlyArray<Entry>,
): ReadonlyArray<Entry> {
  const listed = useAtomValue(threadRef === null ? NOTHING : jobAsks.childrenAtom(threadRef));
  return withoutListed(threadRef, entries, listed);
}

const approvalsAtom = Atom.family((key: string) => {
  const threadRef = parseScopedThreadKey(key);
  return Atom.make((get) =>
    withoutListed(
      threadRef,
      get(allChildThreadApprovalsAtom(threadRef)),
      threadRef === null ? [] : get(jobAsks.childrenAtom(threadRef)),
    ),
  );
});

/** The child threads' approvals but those `TaskAsks` shows. */
export const childThreadApprovalsAtom = (threadRef: ScopedThreadRef | null) =>
  threadRef === null
    ? allChildThreadApprovalsAtom(null)
    : approvalsAtom(scopedThreadKey(threadRef));

const NO_CARDS = Atom.make<ReadonlyArray<string>>([]);

/** The children that ask and have no card in `TaskAsks`, for the line that names them. */
export const useWithoutTaskAskCards = (
  threadRef: ScopedThreadRef | null,
  children: ReadonlyArray<EnvironmentThreadShell>,
): ReadonlyArray<EnvironmentThreadShell> =>
  withoutCards(
    children,
    useAtomValue(threadRef === null ? NO_CARDS : jobAsks.cardsAtom(threadRef)),
  );

/** The same for threads that hold tool calls for the owner, which their shells do not say. */
export const useTaskAskThreads = (
  threadRef: ScopedThreadRef,
  threadIds: ReadonlyArray<ThreadId>,
): ReadonlyArray<ThreadId> =>
  useAtomValue(threadIds.length === 0 ? NOTHING : jobAsks.childrenAtom(threadRef, threadIds));

/** Told by a card whether the answer it sent was taken, for the place that shows it. */
export const AskAnswerContext = createContext<((taken: boolean) => void) | null>(null);
export const useAskAnswer = () => useContext(AskAnswerContext);
