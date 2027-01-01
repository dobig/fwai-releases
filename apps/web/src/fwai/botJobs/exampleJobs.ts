// fwai: the made-up shop on the workbench during the tour of fwai Bot's window.
import {
  exampleJobsNow,
  exampleJobsOf,
  type ExampleJobs,
  subscribeToExampleJobs,
} from "@t3tools/client-runtime/fwai/bot-jobs/exampleJobs";
import type { EnvironmentId } from "@t3tools/contracts";
import { useSyncExternalStore } from "react";

import type { JobsAccess } from "./botJobsState";

/** Null but during the tour. */
export const useExample = (environmentId: EnvironmentId): ExampleJobs | null =>
  useSyncExternalStore(subscribeToExampleJobs, () => exampleJobsOf(environmentId));

export const EXAMPLE_ACCESS: JobsAccess = { offline: false, canChange: true, computer: "" };

const TOUR_POPUP = { modal: false, disablePointerDismissal: true } as const;
const OWN_POPUP = {};
/** The tour is on screen. */
export const useTouring = () =>
  useSyncExternalStore(subscribeToExampleJobs, exampleJobsNow) !== null;
/** The tour's bubble stands outside what it speaks of, which must neither close nor hold the focus. */
export const useTourPopup = () => (useTouring() ? TOUR_POPUP : OWN_POPUP);
