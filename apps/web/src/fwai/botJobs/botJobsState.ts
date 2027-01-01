// fwai: fwai Bot's jobs on the web and desktop.
import { useAtomValue } from "@effect/atom-react";
import { botWindowQueue } from "@t3tools/client-runtime/fwai/bot-jobs/botWindow";
import type { KnownJobs } from "@t3tools/client-runtime/fwai/bot-jobs/jobList";
import { parseScopedThreadKey, scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  createBotJobsState,
  type OlderJobsNeed,
} from "@t3tools/client-runtime/state/fwai-bot-jobs";
import type { EnvironmentId, ScopedThreadRef } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";

import { connectionAtomRuntime } from "../../connection/runtime";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { useEnvironment } from "../../state/environments";
import { serverEnvironment } from "../../state/server";
import { isSharedEnvironmentAtom } from "../../state/sharing";
import { fwaiWebFeatureOpen } from "../fwaiFeatureEnvironment";
import { EXAMPLE_ACCESS, useExample } from "./exampleJobs";

export const botJobs = createBotJobsState({
  runtime: connectionAtomRuntime,
  open: fwaiWebFeatureOpen("botJobs"),
  serverConfigAtom: serverEnvironment.configValueAtom,
  isSharedEnvironmentAtom,
});

const NEVER = Atom.make(false);

const isWindowAtom = Atom.family((threadKey: string) => {
  const ref = parseScopedThreadKey(threadKey);
  return ref === null ? NEVER : Atom.make((get) => botJobs.isWindow(get, ref));
});

/** Whether a thread is the window of a Bot that keeps jobs, where the jobs take the code's place. */
export const useIsBotJobsWindow = (ref: ScopedThreadRef | null): boolean =>
  useAtomValue(ref === null ? NEVER : isWindowAtom(scopedThreadKey(ref)));

/** What waits for its turn: in the window, only the user's own messages. */
export const useBotQueue = <T extends Parameters<typeof botWindowQueue>[0][number]>(
  ref: ScopedThreadRef,
  queued: ReadonlyArray<T>,
): ReadonlyArray<T> => (useIsBotJobsWindow(ref) ? botWindowQueue(queued) : queued);

/** The same outside React, as of now. */
export const isBotJobsWindow = (ref: ScopedThreadRef): boolean =>
  appAtomRegistry.get(isWindowAtom(scopedThreadKey(ref)));

export interface JobsAccess {
  /** The list is what was last known. */
  readonly offline: boolean;
  /** The user may answer and change jobs now. */
  readonly canChange: boolean;
  readonly computer: string;
}

export function useJobsAccess(environmentId: EnvironmentId): JobsAccess {
  const environment = useEnvironment(environmentId);
  const permitted = useAtomValue(botJobs.apply.permissionAtom(environmentId));
  const offline = environment?.connection.phase !== "connected";
  if (useExample(environmentId) !== null) return EXAMPLE_ACCESS;
  return { offline, canChange: !offline && permitted, computer: environment?.label ?? "" };
}

const NOTHING_KNOWN = Atom.make<KnownJobs | null>(null);

/** Null until the list came. During the tour, the made-up ones and no request. */
export function useKnownJobs(need: OlderJobsNeed): KnownJobs | null {
  const example = useExample(need.environmentId);
  const known = useAtomValue(example === null ? botJobs.knownAtom(need) : NOTHING_KNOWN);
  return example?.known ?? known;
}
