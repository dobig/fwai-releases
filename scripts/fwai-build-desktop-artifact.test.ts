import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";

import {
  createBuildConfig,
  isDesktopPreviewVersion,
  resolveDesktopIdentity,
} from "./build-desktop-artifact.ts";

it("refuses a stage it does not know rather than build prod's app", () => {
  assert.throws(() => resolveDesktopIdentity({ T3CODE_FWAI_STAGE: "qa" }), /T3CODE_FWAI_STAGE/u);
});

it("reads a dev build's version as a preview, so it carries no update feed", () => {
  assert.isTrue(isDesktopPreviewVersion("1.0.35-dev.20261226.4"));
  assert.isTrue(isDesktopPreviewVersion("1.0.35-preview.20261226.4"));
  assert.isFalse(isDesktopPreviewVersion("1.0.35"));
});

it.layer(NodeServices.layer)("fwai desktop artifact names", (it) => {
  it.effect("names release AppImages after the stage's command, without a version", () =>
    Effect.gen(function* () {
      const appImageName = (stage: string | undefined) =>
        createBuildConfig(
          "linux",
          "AppImage",
          "1.0.29",
          false,
          false,
          undefined,
          undefined,
          false,
          "x64",
          resolveDesktopIdentity({ T3CODE_FWAI_STAGE: stage }),
        ).pipe(Effect.map((config) => (config.appImage as { artifactName: string }).artifactName));

      assert.equal(yield* appImageName(undefined), "fwai-${arch}.${ext}");
      assert.equal(yield* appImageName("staging"), "fwai-staging-${arch}.${ext}");
    }).pipe(
      Effect.provide(
        ConfigProvider.layer(
          ConfigProvider.fromEnv({ env: { GITHUB_REPOSITORY: "dobig/fwai-releases" } }),
        ),
      ),
    ),
  );

  it.effect("packages the dev stage as fwai Dev, with its own bundle id and scheme", () =>
    Effect.gen(function* () {
      const config = yield* createBuildConfig(
        "mac",
        "dmg",
        "1.0.35-dev.20261226.4",
        true,
        false,
        undefined,
        undefined,
        false,
        "arm64",
        resolveDesktopIdentity({ T3CODE_FWAI_STAGE: "dev" }),
      );
      assert.equal(config.appId, "com.fwaii.code.devstage");
      assert.equal(config.productName, "fwai Dev");
      assert.equal(config.artifactName, "fwai-devstage-${version}-${arch}.${ext}");
      assert.deepEqual((config.mac as { protocols: ReadonlyArray<unknown> }).protocols[0], {
        name: "fwai-devstage",
        schemes: ["fwai-devstage"],
      });
      assert.isNull(config.publish);
    }).pipe(
      Effect.provide(
        ConfigProvider.layer(
          ConfigProvider.fromEnv({ env: { GITHUB_REPOSITORY: "dobig/fwai-releases" } }),
        ),
      ),
    ),
  );
});
