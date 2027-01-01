// fwai: keeps fwai Bot's jobs true. Events bring a job up to date at once; the rounds only catch
// what an event missed, read this computer's records, and cost nothing while no job is open.
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";

import { isActiveRun } from "../../orchestration-v2/CommandPolicy.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import { forkParked } from "../../serverActivation.ts";
import { remindsRun } from "../agentWindowReminderCommand.ts";
import { isAgentWindowThreadId } from "../personalAgentPolicy.ts";
import * as JobService from "./JobService.ts";
import { isCardReply, messageIs, turnOver } from "./jobWordsSent.ts";
import { countLookup, hasLookupHook, replyEnded, replyStarted } from "./lookupGuard.ts";

const logged =
  (message: string) =>
  <E, R>(effect: Effect.Effect<void, E, R>) =>
    Effect.catchCause(effect, (cause) => Effect.logWarning(message, { cause }));

/** What one event means for the jobs; most mean nothing and are let go without a read. */
export const handleJobEvent = (
  jobs: JobService.JobService["Service"],
  event: OrchestrationV2DomainEvent,
): Effect.Effect<void> => {
  const handled = logged("an event of a job was not taken in; the next round will");
  switch (event.type) {
    case "run.created":
    case "run.updated": {
      const run = event.payload;
      if (isAgentWindowThreadId(event.threadId)) {
        if (run.status !== "queued" && !isActiveRun(run)) replyEnded(event.threadId, run.id);
        return run.status === "queued" || isActiveRun(run)
          ? Effect.void
          : handled(jobs.windowRunEnded(run));
      }
      if (run.status !== "queued" && !isActiveRun(run)) turnOver(event.threadId);
      return handled(jobs.threadChanged(event.threadId));
    }
    case "runtime-request.updated":
    case "thread.pull-request-synced":
    case "thread.pull-request-link-updated":
      return handled(jobs.threadChanged(event.threadId));
    case "thread.deleted":
      return handled(jobs.threadGone(event.threadId));
    case "message.updated":
      return event.payload.role === "user" &&
        (isAgentWindowThreadId(event.threadId) ||
          jobs.isJobThread(event.threadId) ||
          isCardReply(event.payload.id))
        ? handled(jobs.userWrote(event.payload))
        : Effect.void;
    case "turn-item.updated": {
      // Codex searches the web by itself, where no hook can stop it.
      const item = event.payload;
      if (item.type === "web_search" && item.runId !== null && hasLookupHook(event.threadId)) {
        countLookup(event.threadId, item.runId, item.id);
      }
      if (item.type === "user_message") messageIs(event.threadId, item.messageId, item.status);
      return Effect.void;
    }
    case "subagent.updated":
      return isAgentWindowThreadId(event.threadId)
        ? handled(jobs.taskSeen(event.payload))
        : Effect.void;
    default:
      return Effect.void;
  }
};

/** Counts the lookups of a reply its user's own message started, and of no other. */
const watchReply = (
  orchestrator: Orchestrator.OrchestratorV2["Service"],
  event: OrchestrationV2DomainEvent,
) => {
  if (event.type !== "run.created" && event.type !== "run.updated") return Effect.void;
  const { id, status, userMessageId } = event.payload;
  const { threadId, payload } = event;
  if (status !== "running" || !isAgentWindowThreadId(threadId)) return Effect.void;
  return orchestrator
    .getThreadRecords(threadId, ["messages"], { messageIds: [userMessageId] })
    .pipe(
      Effect.map(({ messages }) => {
        if (
          remindsRun(
            payload,
            messages.find((message) => message.id === userMessageId),
          )
        ) {
          replyStarted(threadId, id);
        }
      }),
      logged("a reply's lookups are not counted"),
    );
};

/** Answers the user gave go out first: with one on its way nobody has to be woken for its job. */
export const minuteRound = (jobs: JobService.JobService["Service"]) =>
  jobs.checkRunning.pipe(Effect.andThen(jobs.sendAnswers), Effect.andThen(jobs.wakeForGaps));

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const jobs = yield* JobService.JobService;
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    yield* forkParked(
      Stream.runForEach(orchestrator.streamDomainEvents, (event) =>
        Effect.andThen(watchReply(orchestrator, event), handleJobEvent(jobs, event)),
      ).pipe(logged("the job event stream failed")),
    );
    yield* forkParked(
      logged("the jobs could not be checked at start")(jobs.reconcileOpen).pipe(
        Effect.andThen(
          logged("a round over the running jobs failed")(minuteRound(jobs)).pipe(
            Effect.repeat(Schedule.spaced("1 minute")),
          ),
        ),
        Effect.asVoid,
      ),
    );
    yield* forkParked(
      logged("a round over the jobs' links failed")(jobs.checkOutside).pipe(
        Effect.repeat(Schedule.spaced("15 minutes")),
        Effect.asVoid,
      ),
    );
    yield* forkParked(
      logged("a round over the waiting jobs failed")(
        Effect.andThen(jobs.checkWaiting, jobs.releaseIdle),
      ).pipe(Effect.repeat(Schedule.spaced("1 hour")), Effect.asVoid),
    );
  }),
);
