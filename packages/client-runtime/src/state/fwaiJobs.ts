// fwai: fwai Bot's jobs of an environment (`fwai.jobs.*`), kept true by the server's pushes.
import { type FwaiJobId, WS_METHODS } from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import { AsyncResult, Atom } from "effect/reactivity";

import type * as EnvironmentRegistry from "../connection/registry.ts";
import { type FwaiJobsList, withJobsEvent } from "../fwai/botJobs/jobList.ts";
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
  createEnvironmentRpcSubscriptionAtomFamily,
} from "./runtime.ts";

export function createFwaiJobAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry.EnvironmentRegistry | R, E>,
) {
  /** Starts with a snapshot on each connection; while offline it keeps what was last known. */
  const list = createEnvironmentRpcSubscriptionAtomFamily(runtime, {
    label: "environment-data:fwai-jobs",
    tag: WS_METHODS.jobsSubscribe,
    transform: (stream) =>
      stream.pipe(
        Stream.scan((): FwaiJobsList | null => null, withJobsEvent),
        Stream.filter((next): next is FwaiJobsList => next !== null),
      ),
  });
  /** Changes with the job, so what is open is read again when it does. */
  const versionAtom = Atom.family((key: string) => {
    const [environmentId, job] = JSON.parse(key) as [
      Parameters<typeof list>[0]["environmentId"],
      FwaiJobId,
    ];
    return Atom.make((get) => {
      const result = get(list({ environmentId, input: {} }));
      return Option.getOrNull(AsyncResult.value(result))?.jobs.get(job)?.version ?? null;
    });
  });
  return {
    list,
    /** One job in full. */
    record: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:fwai-jobs:record",
      tag: WS_METHODS.jobsGet,
      refreshTrigger: ({ environmentId, input }) =>
        versionAtom(JSON.stringify([environmentId, input.job])),
    }),
    /** A page of ended jobs; what changes in it later comes with the list. */
    older: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:fwai-jobs:older",
      tag: WS_METHODS.jobsOlder,
      staleTimeMs: Number.POSITIVE_INFINITY,
    }),
    apply: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:fwai-jobs:apply",
      tag: WS_METHODS.jobsApply,
    }),
  };
}
