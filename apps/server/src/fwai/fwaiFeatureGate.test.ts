import { describe, expect, it } from "@effect/vitest";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts";
import type { FwaiStage } from "@t3tools/shared/fwaiDesktopIdentity";
import type { FwaiFeature } from "@t3tools/shared/fwaiFeatureStages";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { HttpRouter, HttpServerResponse } from "effect/http";

import * as FwaiFeatureGate from "./fwaiFeatureGate.ts";

// A feature the real table does not have, open on dev only.
const PHASED = "test-phased" as FwaiFeature;
const RPC = "testPhased.start";
const PATH = "/api/test-phased";

const gate = (environment: FwaiStage): FwaiFeatureGate.FwaiFeatureGateConfig => ({
  environment,
  stages: { [PHASED]: "dev" },
  rpcs: { [RPC]: { feature: PHASED, scope: AuthOrchestrationOperateScope } },
  httpPaths: { [PATH]: PHASED },
});

// FwaiCallAuthorization runs this before every RPC, after its scope check.
const call = (environment: FwaiStage, method: string) =>
  FwaiFeatureGate.refuseClosedFeatureRpc(method).pipe(
    Effect.as("ran"),
    Effect.provideService(FwaiFeatureGate.FwaiFeatureGate, gate(environment)),
  );

describe("a phased feature's RPCs", () => {
  it.effect("are refused where the feature is closed, before they run", () =>
    Effect.gen(function* () {
      for (const environment of ["staging", "prod"] as const) {
        const error = yield* call(environment, RPC).pipe(Effect.flip);
        expect(error._tag, environment).toBe("EnvironmentAuthorizationError");
        expect(error.message).toBe(FwaiFeatureGate.featureClosedMessage(PHASED));
      }
    }),
  );

  it.effect("run where it is open; other RPCs are untouched", () =>
    Effect.gen(function* () {
      expect(yield* call("dev", RPC)).toBe("ran");
      expect(yield* call("prod", "server.getConfig")).toBe("ran");
    }),
  );
});

describe("a phased feature's HTTP routes", () => {
  const handle = async (environment: FwaiStage, path: string) => {
    const routes = Layer.effectDiscard(
      Effect.gen(function* () {
        const router = yield* HttpRouter.HttpRouter;
        for (const route of [PATH, "/api/other"] as const) {
          yield* router.add("*", route, HttpServerResponse.text("handled"));
        }
      }),
    );
    const { handler, dispose } = HttpRouter.toWebHandler(
      Layer.merge(routes, FwaiFeatureGate.layerHttp).pipe(
        Layer.provide(Layer.succeed(FwaiFeatureGate.FwaiFeatureGate, gate(environment))),
      ),
      { disableLogger: true },
    );
    try {
      const response = await handler(new Request(`http://localhost${path}`, { method: "POST" }));
      return { status: response.status, body: await response.text() };
    } finally {
      await dispose();
    }
  };

  it("answer 404 where the feature is closed and run where it is open", async () => {
    const closed = await handle("prod", `${PATH}?x=1`);
    expect(closed.status).toBe(404);
    expect(JSON.parse(closed.body)).toMatchObject({ error: "feature_not_open" });
    expect((await handle("dev", PATH)).body).toBe("handled");
    expect((await handle("prod", "/api/other")).body).toBe("handled");
  });
});

describe("a phased feature's background work", () => {
  class Started extends Context.Service<Started, { readonly started: Array<string> }>()(
    "t3/fwai/fwaiFeatureGate.test/Started",
  ) {}

  const run = (environment: FwaiStage) =>
    Effect.gen(function* () {
      const started: Array<string> = [];
      const worker = Layer.effectDiscard(
        Effect.flatMap(Started, (log) => Effect.sync(() => void log.started.push("worker"))),
      );
      yield* Layer.build(FwaiFeatureGate.layerWhenOpen(PHASED, worker)).pipe(
        Effect.provideService(Started, { started }),
        Effect.provideService(FwaiFeatureGate.FwaiFeatureGate, gate(environment)),
        Effect.scoped,
      );
      return started;
    });

  it.effect("is checked against this server's environment", () =>
    Effect.gen(function* () {
      for (const [environment, open] of [
        ["dev", true],
        ["staging", false],
        ["prod", false],
      ] as const) {
        expect(
          yield* FwaiFeatureGate.fwaiServerFeatureOpen(PHASED).pipe(
            Effect.provideService(FwaiFeatureGate.FwaiFeatureGate, gate(environment)),
          ),
        ).toBe(open);
      }
    }),
  );

  it.effect("does not start where the feature is closed", () =>
    Effect.gen(function* () {
      expect(yield* run("prod")).toEqual([]);
      expect(yield* run("staging")).toEqual([]);
      expect(yield* run("dev")).toEqual(["worker"]);
    }),
  );
});

describe("this server's environment", () => {
  it("is local dev when run from source", () => {
    expect(FwaiFeatureGate.FWAI_SERVER_ENVIRONMENT).toBe("dev");
  });

  it.effect.each(["staging", "prod"] as const)(
    "a %s build serves every feature of the message channel",
    (environment) =>
      Effect.gen(function* () {
        const features: ReadonlyArray<FwaiFeature> = [
          "agentMessages",
          "chatBotMessages",
          "shareMessages",
          "linkMessages",
          "vaultMessages",
        ];
        for (const feature of features) {
          expect(
            yield* FwaiFeatureGate.fwaiServerFeatureOpen(feature).pipe(
              Effect.provideService(FwaiFeatureGate.FwaiFeatureGate, {
                ...FwaiFeatureGate.FwaiFeatureGate.defaultValue(),
                environment,
              }),
            ),
            feature,
          ).toBe(true);
        }
      }),
  );
});
