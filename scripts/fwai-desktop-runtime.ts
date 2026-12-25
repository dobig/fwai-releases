#!/usr/bin/env node
// Desktop runtime bundles: the fingerprint, the release's record of it,
// and a test entry that installs a bundle into a desktop state directory.
import {
  FWAI_DESKTOP_RUNTIME_ACTIVE_FILE,
  FWAI_DESKTOP_RUNTIME_DIR,
  FWAI_DESKTOP_RUNTIME_ENABLE_ENV,
  FWAI_DESKTOP_RUNTIME_FORMAT,
  FWAI_DESKTOP_RUNTIME_MANIFEST_FILE,
  FwaiDesktopRuntimeId,
  type FwaiDesktopRuntimeManifest,
} from "@t3tools/shared/fwaiDesktopRuntime";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { Command, Flag } from "effect/cli";

import {
  computeDesktopRuntimeFingerprint,
  DesktopRuntimeFingerprintError,
  encodeDesktopRuntimeRecord,
  isDesktopRuntimeBuildRecordName,
  RELEASE_RUNTIME_ASSET,
  type DesktopRuntimeRecord,
} from "./lib/fwai-desktop-runtime-fingerprint.ts";

const RepoRoot = Effect.service(Path.Path).pipe(
  Effect.flatMap((path) => path.fromFileUrl(new URL("..", import.meta.url))),
);

const isRuntimeId = Schema.is(FwaiDesktopRuntimeId);
/** Plain data built here, so it cannot throw. */
const encodeJson = (value: unknown) => JSON.stringify(value, null, 2);

const fail = (message: string) => new DesktopRuntimeFingerprintError({ message });

const record = Effect.fn("fwai-desktop-runtime.record")(function* (
  version: string,
  commit: string,
) {
  const fingerprint = yield* computeDesktopRuntimeFingerprint({
    repoRoot: yield* RepoRoot,
    version,
  });
  return { ...fingerprint, commit } satisfies DesktopRuntimeRecord;
});

const printFingerprint = Effect.fn("fwai-desktop-runtime.fingerprint")(function* (
  version: string,
  commit: string,
) {
  yield* Console.log(encodeDesktopRuntimeRecord(yield* record(version, commit)).trimEnd());
});

const decodeRecord = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({ fingerprint: Schema.String, version: Schema.String, commit: Schema.String }),
  ),
);

/** Checks every build agreed with this checkout, then leaves one record for the release. */
const releaseManifest = Effect.fn("fwai-desktop-runtime.releaseManifest")(function* (
  assets: string,
  version: string,
  commit: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const expected = yield* record(version, commit);
  const builds = (yield* fs.readDirectory(assets)).filter(isDesktopRuntimeBuildRecordName).sort();
  if (builds.length === 0) return yield* fail(`no build runtime records in ${assets}`);
  for (const name of builds) {
    const build = yield* decodeRecord(yield* fs.readFileString(path.join(assets, name))).pipe(
      Effect.mapError(() => fail(`invalid runtime record ${name}`)),
    );
    if (build.fingerprint !== expected.fingerprint || build.version !== version) {
      return yield* fail(
        `${name} has runtime ${build.fingerprint} (${build.version}); this checkout gives ${expected.fingerprint} (${version})`,
      );
    }
    yield* fs.remove(path.join(assets, name));
  }
  yield* fs.writeFileString(
    path.join(assets, RELEASE_RUNTIME_ASSET),
    encodeDesktopRuntimeRecord(expected),
  );
  yield* Console.log(
    `${RELEASE_RUNTIME_ASSET}: runtime ${expected.fingerprint}, agreed by ${builds.length} builds`,
  );
});

/** Test entry: the next launch of a packaged app on this state directory loads the bundle. */
const stageBundle = Effect.fn("fwai-desktop-runtime.stage")(function* (input: {
  readonly stateDir: string;
  readonly serverDist: string;
  readonly version: string;
  readonly commit: string;
  readonly id: Option.Option<string>;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const runtime = yield* record(input.version, input.commit);
  const id = Option.getOrElse(
    input.id,
    () => `${input.version}-${runtime.fingerprint.slice(0, 12)}`,
  );
  if (!isRuntimeId(id)) return yield* fail(`invalid bundle id ${id}`);
  const serverDist = path.resolve(input.serverDist);
  if (!(yield* fs.exists(path.join(serverDist, "client", "index.html")))) {
    return yield* fail(`${serverDist} has no client; run vp run build:desktop first`);
  }
  const runtimeDir = path.join(path.resolve(input.stateDir), FWAI_DESKTOP_RUNTIME_DIR);
  const root = path.join(runtimeDir, id);
  yield* fs.remove(root, { recursive: true, force: true });
  yield* fs.makeDirectory(path.join(root, "apps", "server"), { recursive: true });
  yield* fs.copy(serverDist, path.join(root, "apps", "server", "dist"));
  const manifest: FwaiDesktopRuntimeManifest = {
    format: FWAI_DESKTOP_RUNTIME_FORMAT,
    fingerprint: runtime.fingerprint,
    version: input.version,
    commit: input.commit,
  };
  yield* fs.writeFileString(
    path.join(root, FWAI_DESKTOP_RUNTIME_MANIFEST_FILE),
    `${encodeJson(manifest)}\n`,
  );
  yield* fs.writeFileString(
    path.join(runtimeDir, FWAI_DESKTOP_RUNTIME_ACTIVE_FILE),
    `${encodeJson({ id })}\n`,
  );
  yield* Console.log(
    `Staged runtime bundle ${id} at ${root} (runtime ${runtime.fingerprint}); the app loads it when started with ${FWAI_DESKTOP_RUNTIME_ENABLE_ENV}=1`,
  );
});

const versionFlag = Flag.String("version").pipe(
  Flag.withDescription("The desktop app version the runtime is for."),
);
const commitFlag = Flag.String("commit").pipe(Flag.withDefault("unknown"));

export const command = Command.make("fwai-desktop-runtime").pipe(
  Command.withDescription("Desktop runtime bundles: fingerprint, release record, test staging."),
  Command.withSubcommands([
    Command.make(
      "fingerprint",
      { version: versionFlag, commit: commitFlag },
      ({ version, commit }) => printFingerprint(version, commit),
    ).pipe(Command.withDescription("Print this checkout's runtime fingerprint and its parts.")),
    Command.make(
      "release-manifest",
      { assets: Flag.String("assets"), version: versionFlag, commit: commitFlag },
      ({ assets, version, commit }) => releaseManifest(assets, version, commit),
    ).pipe(
      Command.withDescription(
        `Check the builds' runtime records and write ${RELEASE_RUNTIME_ASSET}.`,
      ),
    ),
    Command.make(
      "stage",
      {
        stateDir: Flag.String("state-dir").pipe(
          Flag.withDescription("The desktop state directory (userdata under T3CODE_HOME)."),
        ),
        serverDist: Flag.String("server-dist").pipe(Flag.withDefault("apps/server/dist")),
        version: versionFlag,
        commit: commitFlag,
        id: Flag.String("id").pipe(Flag.optional),
      },
      stageBundle,
    ).pipe(
      Command.withDescription("Install a built server and client as the active runtime bundle."),
    ),
  ]),
);

if (import.meta.main) {
  Command.run(command, { version: "0.0.0" }).pipe(
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}
