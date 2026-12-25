import {
  FWAI_DESKTOP_RUNTIME_ACTIVE_FILE,
  FwaiDesktopRuntimeId,
} from "@t3tools/shared/fwaiDesktopRuntime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

/**
 * What the app remembers about hot updates, beside the `active.json` pointer the next launch
 * loads (`<stateDir>/desktop-runtime`). Both are replaced by rename, so a crash mid-write leaves
 * the old file.
 */
const HOT_UPDATE_RECORD_FILE = "hot-update.json";
/** The signed response a bundle was installed from, checked again at every launch. */
export const HOT_UPDATE_RESPONSE_FILE = "update.json";
export const HOT_UPDATE_DOWNLOADS_DIR = "downloads";
const MAX_FAILED_IDS = 64;

const PackageIdentity = Schema.Struct({
  version: Schema.String,
  fingerprint: Schema.String,
  commit: Schema.String,
});
export type PackageIdentity = typeof PackageIdentity.Type;

const BuildInfo = Schema.Struct({
  id: FwaiDesktopRuntimeId,
  version: Schema.String,
  commit: Schema.String,
  createdAt: Schema.String,
});

export const HotUpdateRecord = Schema.Struct({
  format: Schema.Literal(1),
  /** The installed package these entries belong to; a new package drops them all. */
  package: PackageIdentity,
  /** Started once with its server ready and its window loaded; null is the package's own. */
  confirmed: Schema.NullOr(FwaiDesktopRuntimeId),
  previous: Schema.NullOr(FwaiDesktopRuntimeId),
  /** Installed for the next launch; `launched` once a launch has tried it. */
  pending: Schema.NullOr(Schema.Struct({ id: FwaiDesktopRuntimeId, launched: Schema.Boolean })),
  /** The newest manifest taken; anything not newer is refused. */
  newest: Schema.NullOr(Schema.Struct({ id: Schema.String, createdAt: Schema.String })),
  /** Updates that failed to start or to verify; never taken again. */
  failed: Schema.Array(Schema.String),
  rolledBack: Schema.NullOr(BuildInfo),
});
export type HotUpdateRecord = typeof HotUpdateRecord.Type;

export const emptyRecord = (pkg: PackageIdentity): HotUpdateRecord => ({
  format: 1,
  package: pkg,
  confirmed: null,
  previous: null,
  pending: null,
  newest: null,
  failed: [],
  rolledBack: null,
});

const withFailed = (record: HotUpdateRecord, id: string): HotUpdateRecord => ({
  ...record,
  failed: [...record.failed.filter((failed) => failed !== id), id].slice(-MAX_FAILED_IDS),
});

/**
 * `id` failed to start or to verify: it is never taken again, and the next launch runs the last
 * confirmed update other than it, or the package's own (`active`).
 */
export const rollBackRecord = (
  record: HotUpdateRecord,
  id: string,
  rolledBack: HotUpdateRecord["rolledBack"],
): { readonly record: HotUpdateRecord; readonly active: string | null } => ({
  record: {
    ...withFailed(record, id),
    pending: null,
    confirmed: record.confirmed === id ? null : record.confirmed,
    previous: record.previous === id ? null : record.previous,
    rolledBack,
  },
  active: record.confirmed !== null && record.confirmed !== id ? record.confirmed : null,
});

/** The update started with its server ready and its window loaded. */
export const confirmRecord = (record: HotUpdateRecord, id: string): HotUpdateRecord => ({
  ...record,
  confirmed: id,
  previous:
    record.confirmed !== null && record.confirmed !== id ? record.confirmed : record.previous,
  pending: null,
  rolledBack: null,
});

/** A launch that ended before confirming, by the user's choice, tries the update again. */
export const relaunchableRecord = (record: HotUpdateRecord, id: string): HotUpdateRecord =>
  record.pending?.id === id ? { ...record, pending: { id, launched: false } } : record;

const RecordJson = Schema.fromJsonString(HotUpdateRecord);
const ActiveJson = Schema.fromJsonString(Schema.Struct({ id: FwaiDesktopRuntimeId }));
const decodeRecord = Schema.decodeUnknownOption(RecordJson);
const decodeActive = Schema.decodeUnknownOption(ActiveJson);
const encodeRecord = Schema.encodeEffect(RecordJson);
const encodeActive = Schema.encodeEffect(ActiveJson);

const writeAtomically = Effect.fn("desktop.fwaiHotUpdate.writeAtomically")(function* (
  file: string,
  text: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* fs.makeDirectory(path.dirname(file), { recursive: true });
  const temp = `${file}.tmp`;
  yield* fs.writeFileString(temp, text);
  yield* fs.rename(temp, file);
});

export const readRecord = Effect.fn("desktop.fwaiHotUpdate.readRecord")(function* (
  runtimeDir: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  return yield* fs.readFileString(path.join(runtimeDir, HOT_UPDATE_RECORD_FILE)).pipe(
    Effect.map(decodeRecord),
    Effect.orElseSucceed(() => Option.none<HotUpdateRecord>()),
  );
});

export const writeRecord = Effect.fn("desktop.fwaiHotUpdate.writeRecord")(function* (
  runtimeDir: string,
  record: HotUpdateRecord,
) {
  const path = yield* Path.Path;
  yield* writeAtomically(
    path.join(runtimeDir, HOT_UPDATE_RECORD_FILE),
    `${yield* encodeRecord(record)}\n`,
  );
});

export const readActiveId = Effect.fn("desktop.fwaiHotUpdate.readActiveId")(function* (
  runtimeDir: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  return yield* fs.readFileString(path.join(runtimeDir, FWAI_DESKTOP_RUNTIME_ACTIVE_FILE)).pipe(
    Effect.map((text) => Option.map(decodeActive(text), (active) => active.id)),
    Effect.orElseSucceed(() => Option.none<string>()),
  );
});

/** Points the next launch at a bundle, or at the package's own UI and server with null. */
export const writeActiveId = Effect.fn("desktop.fwaiHotUpdate.writeActiveId")(function* (
  runtimeDir: string,
  id: string | null,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const file = path.join(runtimeDir, FWAI_DESKTOP_RUNTIME_ACTIVE_FILE);
  if (id === null) {
    yield* fs.remove(file, { force: true });
    return;
  }
  yield* writeAtomically(file, `${yield* encodeActive({ id })}\n`);
});

/** Removes every bundle and leftover in the runtime directory except `keep`. */
export const pruneRuntimeDir = Effect.fn("desktop.fwaiHotUpdate.prune")(function* (
  runtimeDir: string,
  keep: ReadonlyArray<string | null | undefined>,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const kept = new Set([
    HOT_UPDATE_RECORD_FILE,
    FWAI_DESKTOP_RUNTIME_ACTIVE_FILE,
    HOT_UPDATE_DOWNLOADS_DIR,
    ...keep.filter((id): id is string => typeof id === "string"),
  ]);
  const entries = yield* fs.readDirectory(runtimeDir).pipe(Effect.orElseSucceed(() => []));
  yield* Effect.forEach(
    entries.filter((entry) => !kept.has(entry)),
    (entry) =>
      fs.remove(path.join(runtimeDir, entry), { recursive: true, force: true }).pipe(Effect.ignore),
    { discard: true },
  );
});
