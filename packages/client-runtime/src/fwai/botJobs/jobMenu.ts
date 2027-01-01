// fwai: what the user can do with one of fwai Bot's jobs, the same in every menu of every client.
import type { FwaiJobAction, FwaiJobSummary } from "@t3tools/contracts";
import { msg } from "gt-i18n";

const LABELS = {
  unchain: msg`Remove from chain`,
  reopen: msg({ context: "verb, a finished job" })`Reopen`,
  resume: msg({ context: "verb, a job put aside" })`Continue`,
  stop: msg({ context: "verb, ends what runs of a job" })`Stop`,
  park: msg({ context: "verb, puts a job aside" })`Put on hold`,
  drop: msg({ context: "verb, calls a job off" })`Drop`,
} as const;
const ACTIONS = {
  unchain: { type: "unchain" },
  reopen: { type: "go_on" },
  resume: { type: "go_on" },
  stop: { type: "stop" },
  park: { type: "close", as: "parked" },
  drop: { type: "close", as: "dropped" },
} as const satisfies Record<keyof typeof LABELS, FwaiJobAction>;

export type JobMenuId = keyof typeof LABELS;
export interface JobMenuChoice {
  readonly id: JobMenuId;
  readonly label: (typeof LABELS)[JobMenuId];
  readonly action: FwaiJobAction;
}

/** What can be done to a job in its state; calling it off (`drop`) is to be confirmed first. */
export function jobMenu(
  job: Pick<FwaiJobSummary, "state" | "chain" | "runningCount">,
): ReadonlyArray<JobMenuChoice> {
  const ids: ReadonlyArray<JobMenuId> = [
    ...(job.chain === null ? [] : (["unchain"] as const)),
    ...(job.state === "done"
      ? (["reopen"] as const)
      : job.state === "dropped"
        ? (["resume"] as const)
        : job.state === "parked"
          ? (["resume", "drop"] as const)
          : ([...(job.runningCount > 0 ? (["stop"] as const) : []), "park", "drop"] as const)),
  ];
  return ids.map((id) => ({ id, label: LABELS[id], action: ACTIONS[id] }));
}
