// fwai: fwai Bot's jobs on a running server. The record and its service are always there; whether
// they are used is the feature's stage (`botJobs`). Open, the watcher runs, the Bot's turns carry
// the list, and the hooks elsewhere (`jobsLive.ts`) wake up. Closed, open jobs go back to WORK.md.
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import * as DelegatedWorktreeReclaim from "../../fwai/delegatedWorktreeReclaim.ts";
import { fwaiServerFeatureOpen } from "../../fwai/fwaiFeatureGate.ts";
import * as LinkTurnContext from "../../link/LinkTurnContext.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../../orchestration-v2/ProjectStore.ts";
import { forkParked } from "../../serverActivation.ts";
import * as PersonalAgentService from "../PersonalAgentService.ts";
import * as PersonalAgentStore from "../PersonalAgentStore.ts";
import * as JobAsks from "./JobAsks.ts";
import * as JobFeed from "./JobFeed.ts";
import * as JobFolders from "./JobFolders.ts";
import * as JobMemory from "./JobMemory.ts";
import * as JobOutside from "./JobOutside.ts";
import * as JobReader from "./JobReader.ts";
import * as JobService from "./JobService.ts";
import { jobsGoLive } from "./jobsLive.ts";
import * as JobStore from "./JobStore.ts";
import * as JobTurnContext from "./JobTurnContext.ts";
import * as JobWatcher from "./JobWatcher.ts";
import * as ScheduleTurnContext from "./ScheduleTurnContext.ts";
import { windowUnlinks } from "./windowLinks.ts";

const logged =
  (message: string) =>
  <E, R>(effect: Effect.Effect<void, E, R>) =>
    Effect.catchCause(effect, (cause) => Effect.logWarning(message, { cause }));

/** Takes off the window what was linked to it before jobs held such links; one by one. */
export const unlinkWindow = Effect.fn("JobLive.unlinkWindow")(function* () {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const threadId = yield* (yield* PersonalAgentService.PersonalAgentService).currentWindow;
  const shell = threadId === null ? null : yield* projections.getThreadShell(threadId);
  if (shell === null) return;
  const project = Option.getOrNull(yield* projects.get(shell.projectId));
  for (const command of windowUnlinks(shell, project?.workspaceRoot ?? null)) {
    yield* logged("an old link of fwai Bot's window was not taken off")(
      Effect.asVoid(orchestrator.dispatch(command)),
    );
  }
});

const layerOpen = Layer.mergeAll(
  JobWatcher.layer,
  JobAsks.layerWatcher,
  JobTurnContext.layer,
  ScheduleTurnContext.layer,
).pipe(
  Layer.provideMerge(
    Layer.effectDiscard(
      Effect.gen(function* () {
        yield* Effect.acquireRelease(Effect.sync(jobsGoLive), (off) => Effect.sync(off));
        const folders = yield* JobFolders.JobFolders;
        yield* (yield* DelegatedWorktreeReclaim.DelegatedWorktreeReclaim).keepWhile(folders.keeps);
        const moveIn = Effect.andThen(
          logged("old links of fwai Bot's window were not taken off")(unlinkWindow()),
          logged("fwai Bot was not asked to move its work to jobs")(JobMemory.importWork()),
        );
        const { turnedOn } = yield* PersonalAgentService.PersonalAgentService;
        // Now, and when the agent is turned on later: until then it has no window to speak to.
        yield* forkParked(
          Effect.andThen(
            moveIn,
            Stream.runForEach(turnedOn, () => moveIn),
          ),
        );
      }),
    ),
  ),
);

const layerClosed = Layer.effectDiscard(
  forkParked(logged("open jobs were not written to WORK.md")(JobMemory.exportWork())),
);

export const layer = Layer.unwrap(
  Effect.map(fwaiServerFeatureOpen("botJobs"), (open) => (open ? layerOpen : layerClosed)),
).pipe(
  Layer.provideMerge(JobAsks.layer),
  Layer.provideMerge(JobFeed.layer),
  Layer.provideMerge(JobService.layer),
  Layer.provide(Layer.mergeAll(JobReader.layer, JobOutside.layer)),
  Layer.provideMerge(JobFolders.layer),
  Layer.provideMerge(JobStore.layer),
  Layer.provide(
    Layer.mergeAll(
      ProjectionStore.layer,
      ProjectStore.layer,
      PersonalAgentStore.layer,
      LinkTurnContext.layer,
    ),
  ),
);
