import { assert, describe, it } from "@effect/vitest";
import type { FwaiCliDownloadSourceKind } from "@t3tools/shared/fwaiCliDownloadSource";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import type { FwaiCliDownloadSourceShape } from "./FwaiCliDownloadSource.ts";
import { makeFwaiScriptRunner, type VendorScript } from "./fwaiVendorScript.ts";

/** A source that answers `initial` and switches to `afterFailure` when measured again. */
function fakeSource(initial: FwaiCliDownloadSourceKind, afterFailure = initial) {
  let source = initial;
  const reprobes: Array<FwaiCliDownloadSourceKind> = [];
  const service: FwaiCliDownloadSourceShape = {
    mirrorBase: "https://mirror.test",
    current: Effect.sync(() => Option.some(source)),
    resolve: Effect.sync(() => source),
    reprobe: (failed) =>
      Effect.sync(() => {
        reprobes.push(failed);
        source = afterFailure;
        return source;
      }),
    changes: Stream.empty,
    mirrorLatestVersion: (driver) => Effect.succeed(`mirror:${driver}`),
    npmMirrorLatestVersion: (packageName) => Effect.succeed(`npmmirror:${packageName}`),
  };
  return { service, reprobes };
}

describe("fwai CLI download source: installs", () => {
  const runWith = (
    source: ReturnType<typeof fakeSource>,
    driver: "claudeAgent" | "codex" | "antigravity",
    exitCodes: Array<number>,
  ) => {
    const scripts: Array<VendorScript | undefined> = [];
    const run = (script?: VendorScript) =>
      Effect.sync(() => {
        scripts.push(script);
        return exitCodes.shift() ?? 0;
      });
    return makeFwaiScriptRunner<never>(source.service, "linux")(driver, run).pipe(
      Effect.map((exitCode) => ({ exitCode, scripts })),
    );
  };

  it.effect("runs the mirror script when the mirror is chosen", () =>
    Effect.gen(function* () {
      const { exitCode, scripts } = yield* runWith(fakeSource("mirror"), "codex", [0]);
      assert.strictEqual(exitCode, 0);
      assert.deepStrictEqual(scripts, [
        {
          command: "/bin/sh",
          args: [
            "-c",
            "curl -fsSL https://mirror.test/fwai/cli/codex/install.sh | CODEX_NON_INTERACTIVE=1 sh",
          ],
        },
      ]);
    }),
  );

  it.effect("installs again from the official script after the mirror fails and loses", () =>
    Effect.gen(function* () {
      const source = fakeSource("mirror", "official");
      const { exitCode, scripts } = yield* runWith(source, "claudeAgent", [1, 0]);
      assert.strictEqual(exitCode, 0);
      assert.deepStrictEqual(source.reprobes, ["mirror"]);
      assert.strictEqual(scripts.length, 2);
      assert.strictEqual(scripts[1], undefined);
    }),
  );

  it.effect("reports the failure when measuring again picks the same source", () =>
    Effect.gen(function* () {
      const source = fakeSource("official");
      const { exitCode, scripts } = yield* runWith(source, "claudeAgent", [7]);
      assert.strictEqual(exitCode, 7);
      assert.deepStrictEqual(source.reprobes, ["official"]);
      assert.deepStrictEqual(scripts, [undefined]);
    }),
  );

  it.effect("leaves CLIs the mirror does not carry on their vendor script", () =>
    Effect.gen(function* () {
      const source = fakeSource("mirror");
      const { scripts } = yield* runWith(source, "antigravity", [1]);
      assert.deepStrictEqual(scripts, [undefined]);
      assert.deepStrictEqual(source.reprobes, []);
    }),
  );
});
