import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";

import { createBuildConfig, resolveDesktopIdentity } from "./build-desktop-artifact.ts";

it("refuses to build the desktop app for dev, which has no installed identity yet", () => {
  assert.throws(() => resolveDesktopIdentity({ T3CODE_FWAI_STAGE: "dev" }), /no dev desktop app/u);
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
});
