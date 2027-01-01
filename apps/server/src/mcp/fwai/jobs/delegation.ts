// fwai: where `delegate_task` meets fwai Bot's jobs. The job is written down first, then the task is
// sent; a task that is refused takes its record back.
import {
  type CommandId,
  type FwaiDelegateJobInput,
  FwaiJobRefusal,
  OrchestratorMcpFailure,
  type ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as JobService from "../../../personalAgent/jobs/JobService.ts";
import { clip } from "../../../personalAgent/jobs/jobModel.ts";
import { jobsLive } from "../../../personalAgent/jobs/jobsLive.ts";
import { isCurrentAgentWindow } from "../currentAgentWindow.ts";

const isRefusal = Schema.is(FwaiJobRefusal);
const failure = (code: "invalid_request" | "orchestration_error", message: string) =>
  new OrchestratorMcpFailure({ code, message });

const NONE: JobService.PreparedDelegation = { brief: (task) => task, undo: Effect.void };

/** The job side of a local `delegate_task`: what goes with its brief, and how to take it back. */
export const prepareJob = Effect.fn("fwai.mcp.jobs.prepareDelegation")(function* (
  callerThreadId: ThreadId,
  call: {
    readonly commandId: CommandId;
    readonly input: { readonly job?: FwaiDelegateJobInput | undefined; readonly task: string };
    readonly title: string | undefined;
    /** The same call again, whose task exists. */
    readonly again: boolean;
  },
) {
  const { commandId, input, again } = call;
  // The user sees it as the job's or the step's name, so it is never without one.
  const title = call.title ?? (clip(input.task, 60) || undefined);
  const jobs = yield* Effect.serviceOption(JobService.JobService);
  if (!jobsLive() || Option.isNone(jobs) || again) return NONE;
  const window = yield* isCurrentAgentWindow(callerThreadId);
  if (!window && !jobs.value.isJobThread(callerThreadId)) return NONE;
  const prepared = yield* jobs.value
    .prepareDelegation({
      callerThreadId,
      window,
      commandId,
      title,
      job: input.job,
      task: input.task,
    })
    .pipe(
      Effect.mapError((error) =>
        isRefusal(error)
          ? failure("invalid_request", error.message)
          : failure("orchestration_error", "The job could not be written down. Try once more."),
      ),
    );
  return prepared ?? NONE;
});

/**
 * A task in a linked environment has no thread here for a job to follow. Its brief says all the same
 * what the user has agreed to for the job it is a part of.
 */
export const remoteJobTask = Effect.fn("fwai.mcp.jobs.remoteJobTask")(function* <
  Input extends { readonly job?: unknown; readonly task: string },
>(callerThreadId: ThreadId | undefined, input: Input) {
  if (!jobsLive()) return input;
  if (input.job !== undefined) {
    return yield* failure(
      "invalid_request",
      "A job's agents run in this environment. Omit `job`, open the job with fwai_job, and note there what runs elsewhere.",
    );
  }
  const jobs = yield* Effect.serviceOption(JobService.JobService);
  if (callerThreadId === undefined || Option.isNone(jobs)) return input;
  if (!jobs.value.isJobThread(callerThreadId)) return input;
  const consent = yield* jobs.value
    .briefFor(callerThreadId)
    .pipe(
      Effect.mapError(() =>
        failure("orchestration_error", "The job could not be read. Try once more."),
      ),
    );
  return consent === null ? input : { ...input, task: `${input.task}\n\n${consent}` };
});
