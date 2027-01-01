// fwai: fwai Bot's jobs as the rows of the phone's one virtual list: schedules, then the groups of
// jobs, each a rounded card made of its rows. Pure, so what folds and what pages can be tested.
import {
  filterCount,
  jobFilterPages,
  jobGroups,
  jobRows,
  rowJobs,
  urgentRowsFirst,
  type FwaiJobFilter,
  type FwaiJobGroupKey,
  type FwaiJobRow,
  type FwaiJobsList,
} from "@t3tools/client-runtime/fwai/bot-jobs/jobList";
import type { ScheduledTask } from "@t3tools/contracts";

const SHOWN = 5;
const SCHEDULES_SHOWN = 3;
const JOBS_PAGE = 50;

export type JobListSection = "schedules" | "filtered" | "none" | FwaiJobGroupKey;

/** What the reader has opened. Kept by the sheet, so a row that scrolls away stays as it was. */
export interface JobListView {
  readonly filter: FwaiJobFilter | null;
  /** Sections shown past their first few rows. */
  readonly whole: ReadonlySet<JobListSection>;
  /** Groups shown as their title only. */
  readonly folded: ReadonlySet<JobListSection>;
  /** How many pages of Older, or of a filter, are shown. */
  readonly pages: number;
}
export const JOB_LIST_VIEW: JobListView = {
  filter: null,
  whole: new Set(),
  folded: new Set(["older"]),
  pages: 1,
};

/** Where a row sits in its card. */
export interface JobListEdge {
  readonly first: boolean;
  readonly last: boolean;
}
export type JobListItem =
  | {
      readonly type: "title";
      readonly key: string;
      readonly section: JobListSection;
      /** Null where the number would say nothing. */
      readonly count: number | null;
      /** Null for a group that does not fold. */
      readonly open: boolean | null;
      /** Of a folded group: how many have not ended. */
      readonly unfinished: number;
    }
  | (JobListEdge & {
      readonly type: "schedule";
      readonly key: string;
      readonly task: ScheduledTask;
    })
  | (JobListEdge & {
      readonly type: "job";
      readonly key: string;
      readonly row: FwaiJobRow;
      /** Changes when the row goes elsewhere, so the list does not follow it there. */
      readonly place: string;
    })
  | (JobListEdge & {
      readonly type: "more";
      readonly key: string;
      readonly section: JobListSection;
      /** `less` folds a whole group again, `page` reads the next page. */
      readonly does: "all" | "less" | "page";
      readonly rest: number;
      readonly unfinished: number;
    });

const isUnfinished = (row: FwaiJobRow) =>
  rowJobs(row).some(({ state }) => state !== "done" && state !== "dropped" && state !== "parked");
const unfinished = (rows: ReadonlyArray<FwaiJobRow>) => rows.filter(isUnfinished).length;

type CardRow =
  Extract<JobListItem, JobListEdge> extends infer Item
    ? Item extends JobListEdge
      ? Omit<Item, keyof JobListEdge>
      : never
    : never;
const card = (rows: ReadonlyArray<CardRow>): ReadonlyArray<JobListItem> =>
  rows.map(
    (row, index) =>
      ({ ...row, first: index === 0, last: index === rows.length - 1 }) as JobListItem,
  );

const jobItem = (section: JobListSection, row: FwaiJobRow): CardRow => ({
  type: "job",
  key: `job:${row.key}`,
  row,
  place: `${section}:${row.lastActiveAt}:${row.top.id}:${row.top.state}`,
});

export function jobListItems(input: {
  /** Null while they are not known. */
  readonly schedules: ReadonlyArray<ScheduledTask> | null;
  /** The list with the pages read so far. */
  readonly list: FwaiJobsList;
  readonly view: JobListView;
  readonly now: number;
}): ReadonlyArray<JobListItem> {
  const { list, view, now } = input;
  const jobs = [...list.jobs.values()];
  const paged = (
    section: JobListSection,
    all: ReadonlyArray<FwaiJobRow>,
    count: number,
  ): ReadonlyArray<JobListItem> => {
    const shown = all.slice(0, view.pages * JOBS_PAGE);
    const rest = Math.max(count - shown.length, all.length - shown.length);
    return card([
      ...shown.map((row) => jobItem(section, row)),
      ...(all.length > shown.length || (list.older !== null && rest > 0)
        ? [
            {
              type: "more" as const,
              key: `more:${section}`,
              section,
              does: "page" as const,
              rest,
              unfinished: 0,
            },
          ]
        : []),
    ]);
  };
  const title = (
    section: JobListSection,
    count: number | null = null,
    open: boolean | null = null,
    unfinishedRows = 0,
  ): JobListItem => ({
    type: "title",
    key: `title:${section}`,
    section,
    count,
    open,
    unfinished: unfinishedRows,
  });

  if (view.filter !== null) {
    const rows = jobGroups(jobs, now, view.filter).flatMap((group) => group.rows);
    // A row in view may have been read since it was counted.
    const count = Math.max(rows.length, filterCount(list, view.filter));
    const more = list.older !== null && jobFilterPages(view.filter) !== null;
    return [
      title("filtered", count),
      ...(rows.length === 0 && (count === 0 || !more) ? [] : paged("filtered", rows, count)),
    ];
  }

  const firstFew = <Row>(
    section: JobListSection,
    rows: ReadonlyArray<Row>,
    limit: number,
    item: (row: Row) => CardRow,
    open: (rows: ReadonlyArray<Row>) => number,
  ): ReadonlyArray<JobListItem> => {
    const whole = view.whole.has(section);
    const rest = rows.slice(limit);
    return card([
      ...(whole ? rows : rows.slice(0, limit)).map(item),
      ...(rest.length === 0
        ? []
        : [
            {
              type: "more" as const,
              key: `more:${section}`,
              section,
              does: whole ? ("less" as const) : ("all" as const),
              rest: rest.length,
              unfinished: open(rest),
            },
          ]),
    ]);
  };

  const groups = new Map(jobGroups(jobs, now).map(({ key, rows }) => [key, rows]));
  const notRead =
    list.older === null ? 0 : Math.max(0, list.counts.total - jobRows(list.jobs.values()).length);
  // Put-aside jobs older than what is read would be pushed down by the next page, so they wait.
  const { older: cursor } = list;
  const olderRows = groups.get("older") ?? [];
  const inOrder =
    cursor === null
      ? olderRows
      : olderRows.filter((row) => row.lastActiveAt >= cursor.lastActiveAt);
  const olderCount = olderRows.length + notRead;

  const items: Array<JobListItem> = [];
  if (input.schedules !== null) {
    items.push(title("schedules"));
    items.push(
      ...firstFew(
        "schedules",
        input.schedules,
        SCHEDULES_SHOWN,
        (task) => ({ type: "schedule", key: `schedule:${task.id}`, task }),
        () => 0,
      ),
    );
  }
  if (jobs.length === 0 && olderCount === 0) {
    items.push(title("none"));
  }
  const today = groups.get("today");
  if (today !== undefined) {
    items.push(title("today"));
    items.push(
      ...firstFew(
        "today",
        urgentRowsFirst(today),
        SHOWN,
        (row) => jobItem("today", row),
        unfinished,
      ),
    );
  }
  const waiting = groups.get("waiting");
  if (waiting !== undefined) {
    items.push(title("waiting", waiting.length));
    items.push(
      ...firstFew(
        "waiting",
        waiting,
        SHOWN,
        (row) => jobItem("waiting", row),
        () => 0,
      ),
    );
  }
  const week = groups.get("week");
  if (week !== undefined) {
    const open = !view.folded.has("week");
    items.push(title("week", week.length, open, open ? 0 : unfinished(week)));
    if (open) {
      items.push(...firstFew("week", week, SHOWN, (row) => jobItem("week", row), unfinished));
    }
  }
  if (olderCount > 0) {
    const open = !view.folded.has("older");
    items.push(title("older", olderCount, open, open ? 0 : unfinished(olderRows)));
    if (open) items.push(...paged("older", inOrder, olderCount));
  }
  return items;
}

/**
 * Whether a row may hold the reader's place when the list changes: one that stayed where it was,
 * not one that went to another group or up with its last activity.
 */
export const holdsPlace = (
  item: JobListItem,
  before: ReadonlyMap<string, JobListItem>,
): boolean => {
  if (item.type === "more") return false;
  const was = before.get(item.key);
  return item.type !== "job" || (was?.type === "job" && was.place === item.place);
};
