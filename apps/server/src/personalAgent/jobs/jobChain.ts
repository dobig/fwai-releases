// fwai: jobs of one matter, one after the other: duplicates of a result, and what was added once a
// job was done. A chain is only a number its jobs share; each keeps its own record, so taking one
// off leaves nothing to restore.
import { FwaiJobRefusal } from "@t3tools/contracts";

import { changeItem, itemsOf, type JobDetail, jobLabel, withJob } from "./jobModel.ts";

const CHAIN_MAX = 10;

/** A job the user took off a chain, and the ones that were on it. */
export interface Separation {
  readonly job: number;
  readonly from: ReadonlyArray<number>;
}

type Jobs = ReadonlyMap<number, JobDetail>;

export const chainMembers = (jobs: Jobs, detail: JobDetail): ReadonlyArray<JobDetail> =>
  detail.job.chainId === null
    ? [detail]
    : [...jobs.values()]
        .filter(({ job }) => job.chainId === detail.job.chainId)
        .toSorted((left, right) => left.job.id - right.job.id);

/** Puts two jobs, and whatever they are chained to, on one chain. */
export const chainJobs = (
  jobs: Jobs,
  one: JobDetail,
  other: JobDetail,
  /** Null when the user asked for it: they may undo their own separation. */
  separations: ReadonlyArray<Separation> | null,
): Jobs | FwaiJobRefusal => {
  const members = new Map(
    [...chainMembers(jobs, one), ...chainMembers(jobs, other)].map((detail) => [
      detail.job.id,
      detail,
    ]),
  );
  if (members.size > CHAIN_MAX) {
    return new FwaiJobRefusal({ message: `A chain holds at most ${CHAIN_MAX} jobs.` });
  }
  const apart = separations?.find(
    ({ job, from }) => members.has(job) && from.some((id) => id !== job && members.has(id)),
  );
  if (apart !== undefined) {
    return new FwaiJobRefusal({
      message: `Your user took ${jobLabel(apart.job)} off this chain. Only their own words can put it back: pass \`quote\`.`,
    });
  }
  const chainId = Math.min(...members.keys());
  const next = new Map(jobs);
  for (const [id, detail] of members) {
    if (detail.job.chainId !== chainId) next.set(id, withJob(detail, { chainId }));
  }
  return next;
};

/** Takes one job off its chain; the others close ranks. */
export const unchainJob = (jobs: Jobs, detail: JobDetail, now: number): Jobs => {
  const rest = chainMembers(jobs, detail).filter(({ job }) => job.id !== detail.job.id);
  const chainId = rest.length < 2 ? null : rest[0]!.job.id;
  const next = new Map(jobs);
  const leave = (start: JobDetail, chain: number | null, apartFrom: ReadonlySet<number>) =>
    itemsOf(start, "wait").reduce(
      (current, wait) =>
        wait.status === "waiting" &&
        wait.body.chained === true &&
        wait.body.job !== undefined &&
        apartFrom.has(wait.body.job)
          ? changeItem(current, wait, { status: "cancelled", endedAt: now })
          : current,
      start.job.chainId === chain ? start : withJob(start, { chainId: chain }),
    );
  next.set(detail.job.id, leave(detail, null, new Set(rest.map(({ job }) => job.id))));
  for (const member of rest) {
    next.set(member.job.id, leave(member, chainId, new Set([detail.job.id])));
  }
  return next;
};
