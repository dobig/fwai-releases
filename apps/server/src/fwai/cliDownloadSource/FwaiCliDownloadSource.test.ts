import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it, vi } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import * as ServerConfig from "../../config.ts";
import {
  chooseFwaiCliDownloadSource,
  type FwaiCliDownloadSpeeds,
  make,
} from "./FwaiCliDownloadSource.ts";

const FAST = 2 * 1024 * 1024;
const SLOW = 20 * 1024;
const speeds = (
  claudeOfficial: number | null,
  codexOfficial: number | null,
  mirror: number | null,
): FwaiCliDownloadSpeeds => ({ claudeOfficial, codexOfficial, mirror });

const requests: Array<string> = [];
const layer = Layer.mergeAll(
  ServerConfig.layerTest(process.cwd(), { prefix: "fwai-cli-source-test-" }),
  Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request) =>
      Effect.sync(() => {
        requests.push(request.url);
        return HttpClientResponse.fromWeb(
          request,
          new Response(JSON.stringify({ version: "2.1.352" }), {
            headers: { "content-type": "application/json" },
          }),
        );
      }),
    ),
  ),
).pipe(Layer.provideMerge(NodeServices.layer), Layer.orDie);

/** A service whose downloads answer `results` in turn, on `platform`/`arch`. */
const makeSource = Effect.fn("makeSource")(function* (
  results: Array<FwaiCliDownloadSpeeds>,
  platform: NodeJS.Platform = "darwin",
  arch: NodeJS.Architecture = "arm64",
) {
  let measured = 0;
  const service = yield* make({
    measure: () =>
      Effect.sync(() => {
        measured++;
        return results.shift() ?? speeds(null, null, null);
      }),
  }).pipe(
    Effect.provideService(HostProcess.Platform, platform),
    Effect.provideService(HostProcess.Architecture, arch),
  );
  return { service, measured: () => measured };
});

const sourceFile = Effect.gen(function* () {
  const { stateDir } = yield* ServerConfig.ServerConfig;
  return (yield* Path.Path).join(stateDir, "fwai", "cli-download-source.json");
});

describe("chooseFwaiCliDownloadSource", () => {
  it.each([
    ["official when both vendors are fast", speeds(FAST, FAST, FAST), Option.some("official")],
    ["mirror when one vendor is slow", speeds(FAST, SLOW, FAST), Option.some("mirror")],
    ["mirror when a vendor timed out", speeds(null, FAST, FAST), Option.some("mirror")],
    ["nothing when no download started", speeds(null, null, null), Option.none()],
  ])("%s", (_name, input, expected) => {
    assert.deepStrictEqual(chooseFwaiCliDownloadSource(input), expected);
  });
});

// Before any test reads the libc: on glibc the first report is cached.
describe("FwaiCliDownloadSource off Linux", () => {
  it.layer(layer)((it) => {
    it.effect("starts without a process report, which crashes a Windows server", () =>
      Effect.gen(function* () {
        const getReport = yield* Effect.acquireRelease(
          Effect.sync(() => vi.spyOn(process.report, "getReport")),
          (spy) => Effect.sync(() => spy.mockRestore()),
        );
        for (const platform of ["win32", "darwin"] as const) {
          yield* makeSource([], platform, "x64");
        }
        assert.strictEqual(getReport.mock.calls.length, 0);
      }).pipe(Effect.scoped),
    );
  });
});

describe("FwaiCliDownloadSource", () => {
  it.layer(layer)((it) => {
    it.effect(
      "measures once, records the choice, and measures again once the file is deleted",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const file = yield* sourceFile;
          yield* fs.remove(file, { force: true });
          const first = yield* makeSource([speeds(SLOW, SLOW, FAST)]);
          assert.strictEqual(yield* first.service.resolve, "mirror");
          assert.strictEqual(yield* first.service.resolve, "mirror");
          assert.strictEqual(first.measured(), 1);
          assert.include(yield* fs.readFileString(file), '"source":"mirror"');
          assert.isFalse(yield* fs.exists(`${file}.tmp`));

          // A restart reads the file instead of measuring.
          const restarted = yield* makeSource([]);
          assert.deepStrictEqual(yield* restarted.service.current, Option.some("mirror"));
          assert.strictEqual(restarted.measured(), 0);

          yield* fs.remove(file);
          const measuredAgain = yield* makeSource([speeds(FAST, FAST, FAST)]);
          assert.strictEqual(yield* measuredAgain.service.resolve, "official");
          assert.strictEqual(measuredAgain.measured(), 1);
          yield* fs.remove(file);
        }),
    );

    it.effect("follows a source set in the file by hand", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const file = yield* sourceFile;
        yield* fs.makeDirectory((yield* Path.Path).dirname(file), { recursive: true });
        yield* fs.writeFileString(file, `{ "source": "mirror" }`);
        const { service, measured } = yield* makeSource([speeds(FAST, FAST, FAST)]);
        assert.strictEqual(yield* service.resolve, "mirror");
        yield* fs.writeFileString(file, `{ "source": "official" }`);
        assert.deepStrictEqual(yield* service.current, Option.some("official"));
        assert.strictEqual(measured(), 0);
        yield* fs.remove(file);
      }),
    );

    it.effect("streams the source it knows first, from the file or a measurement", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const file = yield* sourceFile;
        yield* fs.makeDirectory((yield* Path.Path).dirname(file), { recursive: true });
        yield* fs.writeFileString(file, `{ "source": "mirror" }`);
        const byHand = yield* makeSource([]);
        const first = (service: typeof byHand.service) =>
          service.changes.pipe(Stream.take(1), Stream.runCollect);
        assert.deepStrictEqual(yield* first(byHand.service), [Option.some("mirror")]);

        yield* fs.remove(file);
        const measuredFirst = yield* makeSource([speeds(FAST, FAST, FAST)]);
        assert.deepStrictEqual(yield* first(measuredFirst.service), [Option.none()]);
        assert.strictEqual(yield* measuredFirst.service.resolve, "official");
        assert.deepStrictEqual(yield* first(measuredFirst.service), [Option.some("official")]);
        yield* fs.remove(file);
      }),
    );

    it.effect("keeps platforms the mirror lacks on the official source", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const file = yield* sourceFile;
        yield* fs.makeDirectory((yield* Path.Path).dirname(file), { recursive: true });
        yield* fs.writeFileString(file, `{ "source": "mirror" }`);
        for (const platform of ["linux", "win32"] as const) {
          const { service, measured } = yield* makeSource([speeds(SLOW, SLOW, FAST)], platform);
          assert.strictEqual(yield* service.resolve, "official");
          assert.strictEqual(yield* service.reprobe("official"), "official");
          assert.strictEqual(measured(), 0);
        }
        yield* fs.remove(file);
      }),
    );

    it.effect("measures again after a failure and keeps the new answer", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const file = yield* sourceFile;
        yield* fs.remove(file, { force: true });
        const { service, measured } = yield* makeSource([
          speeds(SLOW, SLOW, FAST),
          speeds(FAST, FAST, SLOW),
        ]);
        assert.strictEqual(yield* service.resolve, "mirror");
        assert.strictEqual(yield* service.reprobe("mirror"), "official");
        assert.include(yield* fs.readFileString(file), '"source":"official"');
        // A second failure of the old source finds the new answer already recorded.
        assert.strictEqual(yield* service.reprobe("mirror"), "official");
        assert.strictEqual(measured(), 2);
        yield* fs.remove(file);
      }),
    );

    it.effect("stays official for this run, unrecorded, when nothing answers", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const file = yield* sourceFile;
        yield* fs.remove(file, { force: true });
        const { service, measured } = yield* makeSource([speeds(null, null, null)]);
        assert.strictEqual(yield* service.resolve, "official");
        assert.deepStrictEqual(yield* service.current, Option.some("official"));
        assert.isFalse(yield* fs.exists(file));
        assert.strictEqual(measured(), 1);
      }),
    );

    it.effect("reads the newest versions from fwaii.com and npmmirror", () =>
      Effect.gen(function* () {
        requests.length = 0;
        const { service } = yield* makeSource([]);
        assert.strictEqual(yield* service.mirrorLatestVersion("claudeAgent"), "2.1.352");
        assert.strictEqual(yield* service.mirrorLatestVersion("codex"), "2.1.352");
        assert.strictEqual(yield* service.npmMirrorLatestVersion("@openai/codex"), "2.1.352");
        assert.deepStrictEqual(requests, [
          "https://fwaii.com/download/claude-code/latest.json",
          "https://fwaii.com/download/codex/latest.json",
          "https://registry.npmmirror.com/@openai/codex/latest",
        ]);
      }),
    );
  });
});
