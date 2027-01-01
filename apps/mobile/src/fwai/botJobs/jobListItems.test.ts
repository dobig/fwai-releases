import type { FwaiJobCounts, FwaiJobId, FwaiJobSummary } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { holdsPlace, JOB_LIST_VIEW, type JobListItem, jobListItems } from "./jobListItems";

const now = new Date(2026, 11, 29, 15).getTime();
const DAY = 86_400_000;

const job = (number: number, fields: Partial<FwaiJobSummary>): FwaiJobSummary => ({
  id: `J${number}` as FwaiJobId,
  version: 1,
  name: `Job ${number}`,
  chain: null,
  state: "done",
  reason: null,
  stateSince: now,
  checkedAt: now,
  lastActiveAt: now,
  waitingSince: null,
  openQuestions: 0,
  runningCount: 0,
  unmetConditions: 0,
  owner: null,
  ...fields,
});
const NO_COUNTS: FwaiJobCounts = {
  waiting_for_user: 0,
  error: 0,
  running: 0,
  external: 0,
  parked: 0,
  done: 0,
  dropped: 0,
  unread: 0,
  total: 0,
};
const items = (
  jobs: ReadonlyArray<FwaiJobSummary>,
  view = JOB_LIST_VIEW,
  more: { readonly counts?: Partial<FwaiJobCounts>; readonly olderThan?: number } = {},
) =>
  jobListItems({
    schedules: [],
    list: {
      jobs: new Map(jobs.map((one) => [one.id, one])),
      counts: { ...NO_COUNTS, ...more.counts },
      older:
        more.olderThan === undefined
          ? null
          : { lastActiveAt: more.olderThan, id: "J1" as FwaiJobId },
    },
    view,
    now,
  });
const section = (all: ReadonlyArray<JobListItem>, name: string) => {
  const from = all.findIndex((item) => item.type === "title" && item.section === name);
  const next = all.findIndex((item, index) => index > from && item.type === "title");
  return all.slice(from + 1, next === -1 ? undefined : next);
};
const keys = (all: ReadonlyArray<JobListItem>) => all.map((item) => item.key);

describe("jobListItems", () => {
  it("shows a group's first five with what runs among them, and says what the rest hold", () => {
    const today = [
      ...Array.from({ length: 6 }, (_, index) => job(index + 1, { lastActiveAt: now - index })),
      job(7, { state: "running", lastActiveAt: now - DAY }),
    ];
    expect(section(items(today), "today")).toMatchObject([
      { key: "job:J7", first: true, last: false },
      { key: "job:J1" },
      { key: "job:J2" },
      { key: "job:J3" },
      { key: "job:J4" },
      { type: "more", does: "all", rest: 2, unfinished: 0, last: true },
    ]);
    const whole = section(items(today, { ...JOB_LIST_VIEW, whole: new Set(["today"]) }), "today");
    expect(whole).toHaveLength(8);
    expect(whole.at(-1)).toMatchObject({ type: "more", does: "less" });
  });

  it("keeps an older put-aside job back until the pages reach it, so a page never pushes in above", () => {
    const old = [
      job(1, { lastActiveAt: now - 20 * DAY }),
      job(2, { state: "parked", lastActiveAt: now - 40 * DAY }),
    ];
    const counts = { done: 3, parked: 1, total: 4 };
    const view = { ...JOB_LIST_VIEW, folded: new Set<never>() };
    const first = items(old, view, { counts, olderThan: now - 20 * DAY });
    expect(first).toContainEqual(
      expect.objectContaining({ type: "title", section: "older", count: 4 }),
    );
    expect(section(first, "older")).toMatchObject([
      { key: "job:J1" },
      { type: "more", does: "page", rest: 3 },
    ]);
    const rest = [
      job(3, { lastActiveAt: now - 30 * DAY }),
      job(4, { lastActiveAt: now - 50 * DAY }),
    ];
    expect(keys(section(items([...old, ...rest], view, { counts }), "older"))).toEqual([
      "job:J1",
      "job:J3",
      "job:J2",
      "job:J4",
    ]);
  });

  it("finds unread jobs however far back, and says there are none only when there are none", () => {
    const view = { ...JOB_LIST_VIEW, filter: "unread" as const };
    const read = Array.from({ length: 50 }, (_, index) => job(index + 1, {}));
    const olderThan = now - 9 * DAY;
    expect(
      items(read, view, { counts: { total: 60, done: 60, unread: 2 }, olderThan }),
    ).toMatchObject([
      { type: "title", count: 2 },
      { type: "more", does: "page", rest: 2 },
    ]);
    const found = [...read, job(51, { unread: true })];
    expect(
      keys(items(found, view, { counts: { total: 60, done: 60, unread: 2 }, olderThan })),
    ).toEqual(["title:filtered", "job:J51", "more:filtered"]);
    // With none it is only the filter's title.
    expect(keys(items(read, view, { counts: { total: 60, done: 60 }, olderThan }))).toEqual([
      "title:filtered",
    ]);
  });

  it("lets only rows that stayed where they were hold the reader's place", () => {
    const [moves, stays] = [job(1, {}), job(2, {})];
    const before = new Map(items([moves, stays]).map((item) => [item.key, item]));
    const after = items([{ ...moves, state: "running", lastActiveAt: now + 1 }, stays]);
    expect(keys(after.filter((item) => holdsPlace(item, before)))).toEqual([
      "title:schedules",
      "title:today",
      "job:J2",
    ]);
  });
});
