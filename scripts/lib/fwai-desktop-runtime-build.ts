// fwai: the desktop build's side of runtime bundles.
import type { FwaiDesktopRuntimeShell } from "@t3tools/shared/fwaiDesktopRuntime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import {
  computeDesktopRuntimeFingerprint,
  desktopRuntimeBuildRecordName,
  encodeDesktopRuntimeRecord,
  type DesktopRuntimeRecord,
} from "./fwai-desktop-runtime-fingerprint.ts";

export type { FwaiDesktopRuntimeShell };

export const computeRecord = Effect.fn("fwai.desktopRuntime.computeRecord")(function* (
  repoRoot: string,
  version: string,
  commit: string,
) {
  const fingerprint = yield* computeDesktopRuntimeFingerprint({ repoRoot, version });
  yield* Effect.log(`[desktop-artifact] Runtime fingerprint ${fingerprint.fingerprint}`);
  return { ...fingerprint, commit } satisfies DesktopRuntimeRecord;
});

export const toShellField = (record: DesktopRuntimeRecord): FwaiDesktopRuntimeShell => ({
  format: record.format,
  fingerprint: record.fingerprint,
  commit: record.commit,
});

/** Beside the installers; the release workflow checks every build's record agrees. */
export const writeRecord = Effect.fn("fwai.desktopRuntime.writeRecord")(function* (
  options: { readonly outputDir: string; readonly platform: string; readonly arch: string },
  record: DesktopRuntimeRecord,
) {
  const { outputDir, platform, arch } = options;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* fs.makeDirectory(outputDir, { recursive: true });
  yield* fs.writeFileString(
    path.join(outputDir, desktopRuntimeBuildRecordName(record.version, platform, arch)),
    encodeDesktopRuntimeRecord(record),
  );
});
