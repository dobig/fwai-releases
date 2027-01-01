// fwai: fwai Bot's jobs as every client lists them: one row per job or chain, in Today, Waiting for
// you, This week and Older.
import type {
  FwaiJobCounts,
  FwaiJobId,
  FwaiJobsEvent,
  FwaiJobsOlderInput,
  FwaiJobsPage,
  FwaiJobState,
  FwaiJobSummary,
  FwaiJobWindowQuestion,
} from "@t3tools/contracts";

export interface FwaiJobsList {
  readonly jobs: ReadonlyMap<FwaiJobId, FwaiJobSummary>;
  readonly counts: FwaiJobCounts;
  /** Where the ended jobs it does not hold begin. */
  readonly older: FwaiJobsOlderInput["before"];
  /** Questions of the Bot's window that belong to no job any more. */
  readonly settledQuestions?: ReadonlyArray<FwaiJobWindowQuestion>;
}

/** The newer of two copies of each job. */
function mergeJobs(
  jobs: ReadonlyMap<FwaiJobId, FwaiJobSummary>,
  more: ReadonlyArray<FwaiJobSummary>,
): ReadonlyMap<FwaiJobId, FwaiJobSummary> {
  const newer = more.filter((job) => (jobs.get(job.id)?.version ?? 0) < job.version);
  if (newer.length === 0) return jobs;
  const next = new Map(jobs);
  for (const job of newer) next.set(job.id, job);
  return next;
}

/** The list after one event; a snapshot, which each connection starts with, replaces it. */
export function withJobsEvent(list: FwaiJobsList | null, event: FwaiJobsEvent): FwaiJobsList {
  if (event.type === "snapshot" || list === null) {
    return {
      jobs: new Map(event.jobs.map((job) => [job.id, job])),
      counts: event.counts,
      older: event.type === "snapshot" ? event.older : null,
      settledQuestions: event.settledQuestions ?? [],
    };
  }
  const jobs = new Map(mergeJobs(list.jobs, event.jobs));
  for (const id of event.removed) jobs.delete(id);
  const { settledQuestions: settled = [] } = event;
  return {
    ...list,
    jobs,
    counts: event.counts,
    ...(settled.length === 0
      ? {}
      : { settledQuestions: [...(list.settledQuestions ?? []), ...settled] }),
  };
}

/** A page is 50 jobs, so this is as far back as a group by date is filled without being asked. */
const MAX_FILLED_PAGES = 20;
type Cursor = NonNullable<FwaiJobsList["older"]>;

export interface KnownJobs extends FwaiJobsList {
  readonly loading: boolean;
  /** The page that could not be read; reading it again goes on from there. */
  readonly failed: Cursor | null;
}

/** The list with older pages: all since `since`, so a group by date is whole, and `pages` more. */
export function withOlderJobs(
  list: FwaiJobsList,
  { since, pages }: { readonly since: number | null; readonly pages: number },
  read: (before: Cursor) => FwaiJobsPage | "reading" | "failed",
): KnownJobs {
  let { jobs, older } = list;
  let filled = 0;
  let asked = 0;
  while (older !== null) {
    if (since !== null && older.lastActiveAt >= since && filled < MAX_FILLED_PAGES) filled += 1;
    else if (asked < pages) asked += 1;
    else break;
    const page = read(older);
    if (page === "reading") return { ...list, jobs, older, loading: true, failed: null };
    if (page === "failed") return { ...list, jobs, older, loading: false, failed: older };
    jobs = mergeJobs(jobs, page.jobs);
    older = page.older;
  }
  return { ...list, jobs, older, loading: false, failed: null };
}

/** What a dot's colour says. `stuck` is a running job nothing was heard from. */
export type FwaiJobTone = FwaiJobState | "stuck";

export const jobTone = (job: Pick<FwaiJobSummary, "state" | "maybeStuck">): FwaiJobTone =>
  job.state === "running" && job.maybeStuck === true ? "stuck" : job.state;

/** What needs attention most comes first; a chain shows the first of its jobs' states. */
const JOB_STATE_ORDER: ReadonlyArray<FwaiJobState> = [
  "waiting_for_user",
  "error",
  "running",
  "external",
  "parked",
  "done",
  "dropped",
];

/** What a list can be narrowed to: a state, or the part of one that needs a look. */
export type FwaiJobFilter = FwaiJobTone | "unread";
export const OPEN_JOB_FILTERS = [
  "waiting_for_user",
  "running",
  "stuck",
  "error",
  "external",
] as const satisfies ReadonlyArray<FwaiJobFilter>;
export const ENDED_JOB_FILTERS = [
  "done",
  "unread",
  "parked",
  "dropped",
] as const satisfies ReadonlyArray<FwaiJobFilter>;

/** What the server pages through for a filter; null when the list holds every such job. */
export const jobFilterPages = (filter: FwaiJobFilter): FwaiJobsOlderInput["state"] | null =>
  filter === "done" || filter === "unread" || filter === "dropped" ? filter : null;

/**
 * What a list has to read for a filter, and how many of its pages: once a filter pages through ended
 * jobs its first page is read unasked, for it may hold all there is to show.
 */
export function jobPagesFor(filter: FwaiJobFilter | null, asked: number) {
  const state = filter === null ? null : jobFilterPages(filter);
  const paged = filter === null || state !== null;
  return { state, paged, pages: !paged ? 0 : state === null ? asked : Math.max(asked, 1) };
}

/** Whether a job is among those a filter names; a stuck job is not also listed as running. */
const jobMatches = (job: FwaiJobSummary, filter: FwaiJobFilter): boolean =>
  filter === "unread" ? job.state === "done" && job.unread === true : jobTone(job) === filter;

const urgency = (job: FwaiJobSummary) => JOB_STATE_ORDER.indexOf(job.state);
const numberOf = (id: FwaiJobId) => Number(id.slice(1));
const waitsSince = (job: FwaiJobSummary) => job.waitingSince ?? job.stateSince;
/**
 * Of two that wait for the user, the one that waited longest; of two that are done, one they have
 * not read; otherwise the later one. The server counts by the same rule (`JobStore.counts`).
 */
const needier = (job: FwaiJobSummary, top: FwaiJobSummary) => {
  if (job.state !== top.state) return urgency(job) < urgency(top);
  if (job.state === "waiting_for_user") return waitsSince(job) < waitsSince(top);
  return job.state !== "done" || job.unread === true || top.unread !== true;
};

export interface FwaiJobRow {
  /** Stays the same while the row's jobs change: the job's, or its chain's. */
  readonly key: string;
  /** The job the row speaks for. */
  readonly top: FwaiJobSummary;
  /** Every job of the chain in order; null for a job on none. */
  readonly chain: ReadonlyArray<FwaiJobSummary> | null;
  readonly lastActiveAt: number;
}

export function jobRows(jobs: Iterable<FwaiJobSummary>): ReadonlyArray<FwaiJobRow> {
  const chains = new Map<string, Array<FwaiJobSummary>>();
  for (const job of jobs) {
    const key = job.chain === null ? job.id : `chain:${job.chain}`;
    const members = chains.get(key);
    if (members === undefined) chains.set(key, [job]);
    else members.push(job);
  }
  return [...chains].map(([key, members]) => {
    const chain = [...members].sort((left, right) => numberOf(left.id) - numberOf(right.id));
    return {
      key,
      top: chain.reduce((top, job) => (needier(job, top) ? job : top)),
      chain: chain.length === 1 ? null : chain,
      lastActiveAt: Math.max(...chain.map((job) => job.lastActiveAt)),
    };
  });
}

/** Rows a filter shows: the server counts all jobs, and only running ones, all at hand, get stuck. */
export function filterCount(
  { jobs, counts }: Pick<FwaiJobsList, "jobs" | "counts">,
  filter: FwaiJobFilter,
): number {
  if (filter !== "running" && filter !== "stuck") return counts[filter];
  return jobRows(jobs.values()).filter(({ top }) => jobMatches(top, filter)).length;
}

export const rowJobs = (row: FwaiJobRow): ReadonlyArray<FwaiJobSummary> => row.chain ?? [row.top];

export type FwaiJobGroupKey = "today" | "waiting" | "week" | "older";
export interface FwaiJobGroup {
  readonly key: FwaiJobGroupKey;
  readonly rows: ReadonlyArray<FwaiJobRow>;
}

export const startOfDay = (now: number, daysBack: number) => {
  // oxlint-disable-next-line effecttsgo/global-date -- the calendar day where the reader is
  const day = new Date(now);
  day.setHours(0, 0, 0, 0);
  // By the calendar, so a day the clocks change on is still one day.
  day.setDate(day.getDate() - daysBack);
  return day.getTime();
};

/** Where Past week ends and Older begins, for the reader's calendar. */
export const jobWeekStart = (now: number) => startOfDay(now, 6);

const newestFirst = (left: FwaiJobRow, right: FwaiJobRow) =>
  right.lastActiveAt - left.lastActiveAt || numberOf(right.top.id) - numberOf(left.top.id);
const longestWaitFirst = (left: FwaiJobRow, right: FwaiJobRow) =>
  waitsSince(left.top) - waitsSince(right.top) || numberOf(left.top.id) - numberOf(right.top.id);

/**
 * The rows in their groups, empty groups left out. What waits for the user is only under Waiting,
 * whatever its age; what runs counts as today. With `filter`, the rows that show what it names: a
 * chain has one state, so the filters' numbers add up to the total.
 */
export function jobGroups(
  jobs: Iterable<FwaiJobSummary>,
  now: number,
  filter: FwaiJobFilter | null = null,
): ReadonlyArray<FwaiJobGroup> {
  const today = startOfDay(now, 0);
  const week = jobWeekStart(now);
  const groups: Record<FwaiJobGroupKey, Array<FwaiJobRow>> = {
    today: [],
    waiting: [],
    week: [],
    older: [],
  };
  for (const row of jobRows(jobs)) {
    const members = rowJobs(row);
    if (filter !== null && !jobMatches(row.top, filter)) continue;
    if (row.top.state === "waiting_for_user") groups.waiting.push(row);
    else if (row.lastActiveAt >= today || members.some((job) => job.state === "running"))
      groups.today.push(row);
    else if (row.lastActiveAt >= week) groups.week.push(row);
    else groups.older.push(row);
  }
  return (["today", "waiting", "week", "older"] as const).flatMap((key) =>
    groups[key].length === 0
      ? []
      : [{ key, rows: groups[key].sort(key === "waiting" ? longestWaitFirst : newestFirst) }],
  );
}

/** For a short list: what runs or failed is not pushed out by what has just ended. */
export function urgentRowsFirst(rows: ReadonlyArray<FwaiJobRow>): ReadonlyArray<FwaiJobRow> {
  const urgent = (row: FwaiJobRow) =>
    rowJobs(row).some((job) => job.state === "running" || job.state === "error");
  return [...rows.filter(urgent), ...rows.filter((row) => !urgent(row))];
}

const CHAIN_SHOWN = 3;

/** The jobs under an open chain's row: a few around what matters, and how many more there are. */
export function shortChain(row: FwaiJobRow): {
  readonly jobs: ReadonlyArray<FwaiJobSummary>;
  readonly rest: number;
} {
  const others = rowJobs(row).filter((job) => job.id !== row.top.id);
  // `sort` in place is safe: `filter` and `slice` made these arrays.
  const jobs = others
    .sort((left, right) => urgency(left) - urgency(right) || numberOf(right.id) - numberOf(left.id))
    .slice(0, CHAIN_SHOWN)
    .sort((left, right) => numberOf(left.id) - numberOf(right.id));
  return { jobs, rest: others.length - jobs.length };
}

/** The job a thread does, for the questions shown in it. */
export const jobOwnedBy = (
  jobs: Iterable<FwaiJobSummary>,
  threadId: string,
): FwaiJobSummary | null => {
  for (const job of jobs) if (job.owner?.threadId === threadId) return job;
  return null;
};
