// fwai: the made-up shop the tour of fwai Bot's window shows on the workbench. It is only ever in
// this memory: nothing reads it but the workbench, and nothing about it can be sent, for its jobs'
// ids are none (`FwaiJobId` never starts with 0).
import {
  type EnvironmentId,
  type FwaiJobCounts,
  type FwaiJobRecord,
  type FwaiJobSummary,
  ProjectId,
  ProviderInstanceId,
  type ScheduledTask,
  ScheduledTaskId,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { type M, msg } from "gt-i18n";

import { type FwaiJobTone, type KnownJobs, startOfDay } from "./jobList.ts";

/** The one the tour opens. */
export const EXAMPLE_JOB = "J03";
export const isExampleJob = (id: string): boolean => id.startsWith("J0");

export interface ExampleJobs {
  readonly windowRef: ScopedThreadRef;
  readonly known: KnownJobs;
  readonly record: FwaiJobRecord;
  readonly schedules: ReadonlyArray<ScheduledTask>;
}

let example: ExampleJobs | null = null;
const listeners = new Set<() => void>();
const set = (next: ExampleJobs | null) => {
  example = next;
  for (const listener of listeners) listener();
};
export const showExampleJobs = (windowRef: ScopedThreadRef, m: M, now: number) =>
  set(makeExample(windowRef, m, now));
export const hideExampleJobs = () => set(null);

/** For `useSyncExternalStore`: null but during the tour. */
export const subscribeToExampleJobs = (listener: () => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};
export const exampleJobsNow = (): ExampleJobs | null => example;
export const exampleJobsOf = (environmentId: EnvironmentId): ExampleJobs | null =>
  example?.windowRef.environmentId === environmentId ? example : null;

const MINUTE = 60_000;
const NOTHING: Record<FwaiJobTone, 0> = {
  waiting_for_user: 0,
  error: 0,
  running: 0,
  stuck: 0,
  external: 0,
  done: 0,
  parked: 0,
  dropped: 0,
};

function makeExample(windowRef: ScopedThreadRef, m: M, now: number): ExampleJobs {
  const today = startOfDay(now, 0);
  /** Shortly after midnight it still is today. */
  const ago = (minutes: number) => Math.max(today, now - minutes * MINUTE);
  const job = (
    change: Pick<FwaiJobSummary, "id" | "name" | "state" | "lastActiveAt"> &
      Partial<FwaiJobSummary>,
  ): FwaiJobSummary => ({
    version: 1,
    chain: null,
    reason: null,
    stateSince: change.lastActiveAt,
    checkedAt: now,
    waitingSince: null,
    openQuestions: 0,
    runningCount: 0,
    unmetConditions: 0,
    owner: null,
    ...change,
  });
  const question = m(msg("Who gets the coupons?"));
  const coupons = job({
    id: EXAMPLE_JOB,
    name: m(msg("Coupons for regulars")),
    state: "waiting_for_user",
    lastActiveAt: ago(4),
    waitingSince: ago(4),
    openQuestions: 1,
    reason: question,
    progress: m(msg("The list of regulars and the coupon are ready")),
  });
  const jobs = [
    job({
      id: "J01",
      name: m(msg("Weekend sale poster")),
      state: "running",
      lastActiveAt: ago(1),
      runningCount: 1,
      progress: m(msg("Trying two layouts")),
    }),
    job({
      id: "J02",
      name: m(msg("Count the stock")),
      state: "done",
      lastActiveAt: ago(25),
      progress: m(msg("Three items don't add up")),
    }),
    coupons,
    job({
      id: "J04",
      name: m(msg("New photos for the shop page")),
      state: "done",
      lastActiveAt: startOfDay(now, 2) + 15 * 60 * MINUTE,
      progress: m(msg("12 photos replaced")),
    }),
  ];
  const counts: FwaiJobCounts = {
    ...NOTHING,
    unread: 0,
    waiting_for_user: 1,
    running: 1,
    done: 2,
    total: jobs.length,
  };
  const step = (
    id: string,
    text: string,
    change: Partial<FwaiJobRecord["timeline"][number]> &
      Pick<FwaiJobRecord["timeline"][number], "status">,
  ): FwaiJobRecord["timeline"][number] => ({
    id,
    kind: "step",
    text,
    startedAt: null,
    endedAt: null,
    attempt: 1,
    ...change,
  });
  return {
    windowRef,
    known: {
      jobs: new Map(jobs.map((one) => [one.id, one])),
      counts,
      older: null,
      loading: false,
      failed: null,
    },
    record: {
      job: coupons,
      result: m(msg("Send coupons to the shop's regulars before the weekend")),
      chain: [coupons],
      questions: [
        {
          item: "i1",
          status: "open",
          askedAt: ago(4),
          parts: [
            {
              id: "1",
              text: question,
              multiple: false,
              options: [
                { label: m(msg("Bought something this year")) },
                { label: m(msg("All regulars")) },
              ],
            },
          ],
        },
      ],
      approvals: [],
      conditions: [],
      notes: [],
      waits: [],
      outputs: [],
      timeline: [
        step("1", m(msg("List the regulars")), {
          status: "done",
          note: m(msg("126 people")),
          startedAt: now - 15 * MINUTE,
          endedAt: now - 9 * MINUTE,
        }),
        step("2", m(msg("Design the coupon")), {
          status: "done",
          startedAt: now - 9 * MINUTE,
          endedAt: now - 4 * MINUTE,
        }),
        step("3", m(msg("Decide who gets it")), { status: "running", waiting: true }),
        step("4", m(msg("Send the coupons")), { status: "planned" }),
      ],
      people: [],
    },
    schedules: [
      exampleSchedule(windowRef, "1", m(msg("Go through new orders")), "09:00", now),
      exampleSchedule(windowRef, "2", m(msg("Back up the shop's data")), "23:00", now),
    ],
  };
}

const EXAMPLE_SCHEDULE = "example:";
export const isExampleSchedule = (id: string): boolean => id.startsWith(EXAMPLE_SCHEDULE);

function exampleSchedule(
  windowRef: ScopedThreadRef,
  id: string,
  title: string,
  timeOfDay: string,
  now: number,
): ScheduledTask {
  const [hour = 0, minute = 0] = timeOfDay.split(":").map(Number);
  const at = (day: number) => day + (hour * 60 + minute) * MINUTE;
  const today = at(startOfDay(now, 0));
  const next = today > now ? today : at(startOfDay(now, -1));
  const last = today > now ? at(startOfDay(now, 1)) : today;
  const iso = (time: number) => DateTime.formatIso(DateTime.makeUnsafe(time));
  return {
    id: ScheduledTaskId.make(`${EXAMPLE_SCHEDULE}${id}`),
    title,
    prompt: title,
    enabled: true,
    schedule: { type: "fixed_time", timeOfDay },
    projectId: ProjectId.make("example"),
    threadId: windowRef.threadId,
    sendMode: "queue",
    workspaceStrategy: { type: "root" },
    modelSelection: { instanceId: ProviderInstanceId.make("example"), model: "example" },
    runtimeMode: "full-access",
    interactionMode: "default",
    createdBy: "user",
    creationSource: "web",
    createdAt: iso(last),
    updatedAt: iso(last),
    nextRunAt: iso(next),
    lastRunAt: iso(last),
    lastRunStatus: "succeeded",
    lastRunError: null,
    runCount: 1,
  };
}
