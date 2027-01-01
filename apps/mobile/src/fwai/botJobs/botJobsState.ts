// fwai: fwai Bot's jobs in the mobile app.
import { useAtomValue } from "@effect/atom-react";
import { parseScopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  type ExampleJobs,
  exampleJobsOf,
  subscribeToExampleJobs,
} from "@t3tools/client-runtime/fwai/bot-jobs/exampleJobs";
import type { KnownJobs } from "@t3tools/client-runtime/fwai/bot-jobs/jobList";
import {
  createBotJobsState,
  type OlderJobsNeed,
} from "@t3tools/client-runtime/state/fwai-bot-jobs";
import type { EnvironmentId, ScopedThreadRef } from "@t3tools/contracts";
import { fwaiFeatureOpen } from "@t3tools/shared/fwaiFeatureStages";
import { Atom } from "effect/reactivity";
import Constants from "expo-constants";
import { useSyncExternalStore } from "react";

import { connectionAtomRuntime } from "../../connection/runtime";
import { scopedThreadKey } from "../../lib/scopedEntities";
import { environmentPresentations } from "../../state/presentation";
import { serverEnvironment } from "../../state/server";
import { sharedEnvironmentAtom } from "../../state/sharing";
import { mobileFeatureEnvironment } from "../fwaiFeatureEnvironment";

export const botJobsOpen = fwaiFeatureOpen(
  "botJobs",
  mobileFeatureEnvironment(Constants.expoConfig?.extra?.appVariant),
);

export const botJobs = createBotJobsState({
  runtime: connectionAtomRuntime,
  open: botJobsOpen,
  serverConfigAtom: serverEnvironment.configValueAtom,
  isSharedEnvironmentAtom: sharedEnvironmentAtom,
});

const NOT_A_WINDOW = Atom.make(false);
const windowAtom = Atom.family((threadKey: string) => {
  const ref = parseScopedThreadKey(threadKey);
  return ref === null ? NOT_A_WINDOW : Atom.make((get) => botJobs.isWindow(get, ref));
});

/** Whether the thread is the Bot's window of an environment that keeps jobs for this user. */
export const botJobsWindowAtom = (ref: ScopedThreadRef | null) =>
  ref === null ? NOT_A_WINDOW : windowAtom(scopedThreadKey(ref.environmentId, ref.threadId));
export const useIsBotJobsWindow = (ref: ScopedThreadRef | null): boolean =>
  useAtomValue(botJobsWindowAtom(ref));

const environmentConnectedAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make(
    (get) => get(environmentPresentations.connectionPhaseAtom(environmentId)) === "connected",
  ),
);
/** Without a connection the jobs are what was last known, and nothing can be answered. */
export const useJobsOnline = (environmentId: EnvironmentId): boolean => {
  const connected = useAtomValue(environmentConnectedAtom(environmentId));
  return useExampleJobs(environmentId) !== null || connected;
};

/** The made-up jobs the tour of the window shows; null but during it. */
export const useExampleJobs = (environmentId: EnvironmentId): ExampleJobs | null =>
  useSyncExternalStore(subscribeToExampleJobs, () => exampleJobsOf(environmentId));

const NOTHING_KNOWN = Atom.make<KnownJobs | null>(null);

/** Null until the list came. During the tour, the made-up ones and no request. */
export const useKnownJobs = (need: OlderJobsNeed): KnownJobs | null => {
  const example = useExampleJobs(need.environmentId);
  const known = useAtomValue(example === null ? botJobs.knownAtom(need) : NOTHING_KNOWN);
  return example?.known ?? known;
};
