import * as Layer from "effect/Layer";

import * as LinkRelay from "../../link/LinkRelay.ts";
import * as LinkService from "../../link/LinkService.ts";
import * as LinkStore from "../../link/LinkStore.ts";
import * as LinkTurnContext from "../../link/LinkTurnContext.ts";
import * as PersonalAgentRelay from "../../personalAgent/PersonalAgentRelay.ts";
import * as PersonalAgentRuntimePolicy from "../../personalAgent/PersonalAgentRuntimePolicy.ts";
import * as PersonalAgentScope from "../../personalAgent/PersonalAgentScope.ts";
import * as PersonalAgentService from "../../personalAgent/PersonalAgentService.ts";
import * as PersonalAgentStore from "../../personalAgent/PersonalAgentStore.ts";
import * as PersonalAgentWorkspace from "../../personalAgent/PersonalAgentWorkspace.ts";
import * as ThreadAccessPolicy from "../../threadShare/ThreadAccessPolicy.ts";
import * as ThreadShareService from "../../threadShare/ThreadShareService.ts";
import * as ProjectionStore from "../ProjectionStore.ts";
import * as ProjectStore from "../ProjectStore.ts";
import type * as RuntimePolicy from "../RuntimePolicy.ts";

/** The personal agent thread's turns are held read-only on top of the project policy (#22). */
export const personalAgentPolicy = <E, R>(
  projectPolicy: Layer.Layer<RuntimePolicy.RuntimePolicyV2, E, R>,
) =>
  PersonalAgentRuntimePolicy.layer.pipe(
    Layer.provide(projectPolicy),
    Layer.provide(PersonalAgentStore.layer),
    Layer.provide(PersonalAgentScope.layer.pipe(Layer.provide(ProjectStore.layer))),
  );

/**
 * Linked threads (#21), thread shares (#20) and the personal agent (#22), built over the
 * orchestration layers runtimeLayer.ts already has.
 */
export const make = <OA, OE, OR, EA, EE, ER, SA, SE, SR, MA, ME, MR>(layers: {
  readonly orchestrator: Layer.Layer<OA, OE, OR>;
  readonly eventSink: Layer.Layer<EA, EE, ER>;
  readonly stores: Layer.Layer<SA, SE, SR>;
  readonly managedProjectFolders: Layer.Layer<MA, ME, MR>;
}) => {
  const linkService = LinkService.layer.pipe(
    // The same layer reference as RunExecutionService's, so both share one binding.
    Layer.provideMerge(LinkTurnContext.layer),
    Layer.provide(
      Layer.mergeAll(layers.orchestrator, layers.eventSink, layers.stores, LinkStore.layer),
    ),
  );

  const threadShare = ThreadShareService.layer.pipe(Layer.provide(layers.orchestrator));

  const personalAgent = Layer.provideMerge(
    PersonalAgentService.layerWatchers,
    PersonalAgentService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          layers.orchestrator,
          threadShare,
          PersonalAgentStore.layer,
          PersonalAgentRelay.layer,
          PersonalAgentScope.layer.pipe(Layer.provide(ProjectStore.layer)),
          PersonalAgentWorkspace.layer.pipe(
            Layer.provide(Layer.merge(layers.managedProjectFolders, ProjectStore.layer)),
          ),
        ),
      ),
    ),
  ).pipe(Layer.provide(layers.eventSink));

  return {
    linkService,
    production: Layer.mergeAll(
      linkService.pipe(Layer.provide(LinkRelay.layer)),
      threadShare,
      personalAgent,
      ThreadAccessPolicy.layer.pipe(
        Layer.provide(Layer.merge(ProjectionStore.layer, ProjectStore.layer)),
      ),
    ),
  };
};
