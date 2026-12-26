#!/usr/bin/env node
// Desktop runtime bundles: the fingerprint and the release's record of it.
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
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

const versionFlag = Flag.String("version").pipe(
  Flag.withDescription("The desktop app version the runtime is for."),
);
const commitFlag = Flag.String("commit").pipe(Flag.withDefault("unknown"));

export const command = Command.make("fwai-desktop-runtime").pipe(
  Command.withDescription("Desktop runtime bundles: fingerprint and release record."),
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
  ]),
);

if (import.meta.main) {
  Command.run(command, { version: "0.0.0" }).pipe(
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}
