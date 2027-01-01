// fwai: phased features (packages/shared/src/fwaiFeatureStages.ts) stay closed on the server, not
// only in the UI. A collaborator's client may be on another stage; this
// server's own stage decides what it serves.
import {
  type AuthEnvironmentScope,
  EnvironmentAuthorizationError,
  FWAI_JOBS_RPC_SCOPES,
} from "@t3tools/contracts";
import type { FwaiStage } from "@t3tools/shared/fwaiDesktopIdentity";
import {
  FWAI_FEATURE_STAGES,
  type FwaiFeature,
  fwaiFeatureEnvironment,
  fwaiStageReaches,
} from "@t3tools/shared/fwaiFeatureStages";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";

declare const __T3CODE_BUILD_FWAI_STAGE__: string | undefined;

/** A built server carries the stage it was built for (prod when unnamed); one run from source is local dev. */
export const FWAI_SERVER_ENVIRONMENT: FwaiStage =
  typeof __T3CODE_BUILD_FWAI_STAGE__ === "undefined"
    ? "dev"
    : fwaiFeatureEnvironment(__T3CODE_BUILD_FWAI_STAGE__);

/** What a phased feature serves: its RPCs (with the scope each asks for) and HTTP paths. */
const FEATURE_RPCS: Readonly<
  Record<string, { readonly feature: FwaiFeature; readonly scope: AuthEnvironmentScope }>
> = Object.fromEntries(
  Object.entries(FWAI_JOBS_RPC_SCOPES).map(([method, scope]) => [
    method,
    { feature: "botJobs" as const, scope },
  ]),
);
const FEATURE_HTTP_PATHS: Readonly<Record<string, FwaiFeature>> = {};

export interface FwaiFeatureGateConfig {
  readonly environment: FwaiStage;
  readonly stages: Readonly<Record<string, FwaiStage>>;
  readonly rpcs: typeof FEATURE_RPCS;
  readonly httpPaths: typeof FEATURE_HTTP_PATHS;
}

/** Tests provide their own environment, table and routes. */
export const FwaiFeatureGate = Context.Reference<FwaiFeatureGateConfig>(
  "t3/fwai/fwaiFeatureGate/FwaiFeatureGate",
  {
    defaultValue: () => ({
      environment: FWAI_SERVER_ENVIRONMENT,
      stages: FWAI_FEATURE_STAGES,
      rpcs: FEATURE_RPCS,
      httpPaths: FEATURE_HTTP_PATHS,
    }),
  },
);

const isOpen = (gate: FwaiFeatureGateConfig, feature: string) => {
  const stage = gate.stages[feature];
  return stage !== undefined && fwaiStageReaches(stage, gate.environment);
};

export const fwaiServerFeatureOpen = (feature: FwaiFeature) =>
  Effect.map(FwaiFeatureGate, (gate) => isOpen(gate, feature));

export const featureClosedMessage = (feature: string) =>
  `"${feature}" is not open on this environment yet.`;

/** Refuses an RPC of a feature that is closed on this server's stage. */
export const refuseClosedFeatureRpc = (
  method: string,
): Effect.Effect<void, EnvironmentAuthorizationError> =>
  Effect.flatMap(FwaiFeatureGate, (gate) => {
    const rpc = gate.rpcs[method];
    return rpc === undefined || isOpen(gate, rpc.feature)
      ? Effect.void
      : Effect.fail(
          new EnvironmentAuthorizationError({
            message: featureClosedMessage(rpc.feature),
            requiredScope: rpc.scope,
          }),
        );
  });

/** Answers a closed feature's HTTP routes before they run. */
export const layerHttp = HttpRouter.middleware(
  Effect.map(
    FwaiFeatureGate,
    (gate) => (httpEffect) =>
      Effect.flatMap(HttpServerRequest.HttpServerRequest, (request) => {
        const feature = gate.httpPaths[request.url.split("?", 1)[0] ?? ""];
        return feature === undefined || isOpen(gate, feature)
          ? httpEffect
          : Effect.succeed(
              HttpServerResponse.jsonUnsafe(
                { error: "feature_not_open", message: featureClosedMessage(feature) },
                { status: 404, headers: { "cache-control": "no-store" } },
              ),
            );
      }),
  ),
  { global: true },
);

/** A feature's background work: built only while the feature is open on this server's stage. */
export const layerWhenOpen = <E, R>(
  feature: FwaiFeature,
  layer: Layer.Layer<never, E, R>,
): Layer.Layer<never, E, R> =>
  Layer.unwrap(Effect.map(fwaiServerFeatureOpen(feature), (open) => (open ? layer : Layer.empty)));
