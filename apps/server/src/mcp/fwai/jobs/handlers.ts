import { FwaiJobRefusal, OrchestratorMcpFailure, RunId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as JobAsks from "../../../personalAgent/jobs/JobAsks.ts";
import * as JobService from "../../../personalAgent/jobs/JobService.ts";
import { asksText } from "../../../personalAgent/jobs/jobText.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { isCurrentAgentWindow } from "../currentAgentWindow.ts";
import { ownerOwnCaller } from "../modeGate.ts";
import { userWordAt } from "../windowUserWord.ts";
import { JobToolkit } from "./tools.ts";

const isRefusal = Schema.is(FwaiJobRefusal);

/** The agent gets a refusal's own words, and only that something broke for anything else. */
const told = <A>(
  effect: Effect.Effect<A, JobService.JobServiceFailure>,
): Effect.Effect<A, FwaiJobRefusal | OrchestratorMcpFailure> =>
  effect.pipe(
    Effect.mapError((error) =>
      isRefusal(error)
        ? error
        : new OrchestratorMcpFailure({
            code: "orchestration_error",
            message: "The jobs could not be read or written. Try once more.",
          }),
    ),
  );

/** The window's own thread, on its owner's behalf: never a group's, a colleague's or a link's run. */
const window = Effect.fn("mcp.jobs.window")(function* (tool: string) {
  const scope = yield* Effect.flatMap(McpInvocationContext.McpInvocationContext, (caller) =>
    McpInvocationContext.requireThreadScope(caller, tool),
  );
  if (!ownerOwnCaller(scope) || !(yield* isCurrentAgentWindow(scope.thread.threadId))) {
    return yield* new FwaiJobRefusal({ message: `${tool} is only for fwai Bot's window.` });
  }
  return scope;
});

const handlers = {
  fwai_job: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* window("fwai_job");
      const jobs = yield* JobService.JobService;
      const threads = yield* ThreadManagementService.ThreadManagementService;
      const runId = scope.fwaiRun?.runId;
      if (runId === undefined) {
        return yield* new FwaiJobRefusal({ message: "The calling run could not be read." });
      }
      const word = scope.fwaiRun?.unattended === true ? null : yield* userWordAt(scope, threads);
      return yield* told(
        jobs.apply(input.ops, { runId: RunId.make(runId), answersUser: word !== null }),
      );
    }),
  ),
  fwai_job_read: McpToolAccess.readsAsCaller((input) =>
    Effect.gen(function* () {
      yield* window("fwai_job_read");
      const jobs = yield* JobService.JobService;
      const { ids = [], find } = input;
      if (ids.length === 0 && find === undefined) {
        return yield* new FwaiJobRefusal({ message: "Pass `ids` or `find`." });
      }
      const parts = [
        ...(ids.length === 0 ? [] : [yield* told(jobs.read(ids))]),
        ...(find === undefined ? [] : [yield* told(jobs.find(find))]),
      ];
      const asks = yield* Effect.serviceOption(JobAsks.JobAsks);
      const cards =
        ids.length === 0 || Option.isNone(asks)
          ? ""
          : asksText(
              (yield* asks.value.recent).filter(
                ({ job }) => job !== undefined && ids.includes(job),
              ),
            );
      return { jobs: [...parts, ...(cards === "" ? [] : [cards])].join("\n\n") };
    }),
  ),
  fwai_job_steps: McpToolAccess.readsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* Effect.flatMap(McpInvocationContext.McpInvocationContext, (caller) =>
        McpInvocationContext.requireThreadScope(caller, "fwai_job_steps"),
      );
      if (!ownerOwnCaller(scope)) {
        return yield* new FwaiJobRefusal({
          message: "fwai_job_steps is only for the agent that owns a job.",
        });
      }
      const jobs = yield* JobService.JobService;
      return yield* told(jobs.reportSteps(scope.thread.threadId, input.steps, input.consent));
    }),
  ),
} satisfies McpToolAccess.Handlers<typeof JobToolkit.tools>;

export const layer = McpToolAccess.toLayer(JobToolkit, handlers);
