import { EnvironmentId, FwaiJobId, ThreadId } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { mSource } from "gt-i18n";
import { expect, it } from "vite-plus/test";

import {
  exampleJobsOf,
  hideExampleJobs,
  isExampleJob,
  isExampleSchedule,
  showExampleJobs,
} from "./exampleJobs.ts";

it("the tour's jobs are only of its window, no server takes their ids, and they go away", () => {
  const environmentId = EnvironmentId.make("home");
  showExampleJobs(
    { environmentId, threadId: ThreadId.make("window") },
    mSource,
    Date.UTC(2026, 11, 30, 12),
  );
  const shown = exampleJobsOf(environmentId)!;
  const ids = [...shown.known.jobs.keys(), shown.record.job.id];
  expect(ids.every(isExampleJob)).toBe(true);
  expect(ids.some(Schema.is(FwaiJobId))).toBe(false);
  expect(shown.schedules.every(({ id }) => isExampleSchedule(id))).toBe(true);
  expect(exampleJobsOf(EnvironmentId.make("another"))).toBeNull();
  hideExampleJobs();
  expect(exampleJobsOf(environmentId)).toBeNull();
});
