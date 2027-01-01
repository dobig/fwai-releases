// fwai: what fwai Bot's tasks wait on the user for, in the mobile app.
import { useAtomValue } from "@effect/atom-react";
import {
  createJobAsksState,
  withoutCards,
  withoutListed,
} from "@t3tools/client-runtime/state/fwai-job-asks";
import { createRemoteAsksAtom } from "@t3tools/client-runtime/state/fwai-remote-asks";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId, ScopedThreadRef, ThreadId } from "@t3tools/contracts";
import { fwaiFeatureOpen } from "@t3tools/shared/fwaiFeatureStages";
import { Atom } from "effect/reactivity";
import Constants from "expo-constants";
import { createContext, useContext } from "react";

import { connectionAtomRuntime } from "../../connection/runtime";
import { environmentPresentations } from "../../state/presentation";
import { serverEnvironment } from "../../state/server";
import { sharedEnvironmentAtom } from "../../state/sharing";
import { environmentThreadDetails, environmentThreadShells } from "../../state/threads";
import { mobileFeatureEnvironment } from "../fwaiFeatureEnvironment";

const open = fwaiFeatureOpen(
  "botJobs",
  mobileFeatureEnvironment(Constants.expoConfig?.extra?.appVariant),
);
const isOwnConnectedEnvironmentAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make(
    (get) =>
      !get(sharedEnvironmentAtom(environmentId)) &&
      get(environmentPresentations.connectionPhaseAtom(environmentId)) === "connected",
  ),
);

export const jobAsks = createJobAsksState({
  runtime: connectionAtomRuntime,
  open,
  serverConfigAtom: serverEnvironment.configValueAtom,
  isSharedEnvironmentAtom: sharedEnvironmentAtom,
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
