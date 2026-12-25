import type { FwaiDesktopHotUpdateBuild, FwaiDesktopHotUpdateState } from "@t3tools/contracts";
import {
  type FwaiDesktopUpdateBundle,
  type FwaiDesktopUpdateChannel,
  type FwaiDesktopUpdateManifest,
  fwaiDesktopUpdateManifestUrl,
  verifyFwaiDesktopUpdate,
} from "@t3tools/shared/fwaiDesktopUpdate";
import { compareSemverVersions } from "@t3tools/shared/semver";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import type * as HttpClient from "effect/http/HttpClient";
import * as Option from "effect/Option";
import type * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Semaphore from "effect/Semaphore";
import * as SynchronizedRef from "effect/SynchronizedRef";

import { makeComponentLogger } from "../../app/DesktopObservability.ts";
import type { FwaiActiveRuntime } from "./FwaiRuntimeBundle.ts";
import { FwaiHotUpdateError, fetchManifest, installBundle } from "./hotUpdateInstall.ts";
import {
  type HotUpdateRecord,
  type PackageIdentity,
  pruneRuntimeDir,
  writeActiveId,
  writeRecord,
} from "./hotUpdateRecord.ts";
import { checkSignedResponse } from "./hotUpdateVerify.ts";

const { logInfo, logWarning } = makeComponentLogger("fwai-hot-update");

const buildOfManifest = (manifest: FwaiDesktopUpdateBundle): FwaiDesktopHotUpdateBuild => ({
  version: manifest.version,
  commit: manifest.commit,
  createdAt: manifest.createdAt,
  builtin: false,
});

const builtinBuild = (pkg: PackageIdentity): FwaiDesktopHotUpdateBuild => ({
  version: pkg.version,
  commit: pkg.commit,
  createdAt: null,
  builtin: true,
});

type ManifestDecision =
  | { readonly _tag: "Ignore"; readonly reason: string }
  | { readonly _tag: "Refuse"; readonly reason: string }
  | { readonly _tag: "RollBack" }
  | { readonly _tag: "Install"; readonly manifest: FwaiDesktopUpdateBundle };

const newerThan = (createdAt: string, than: string) => {
  const a = DateTime.make(createdAt);
  const b = DateTime.make(than);
  return Option.isSome(a) && Option.isSome(b) && DateTime.isGreaterThan(a.value, b.value);
};

/** What a verified manifest means for this app; never an id it took, refused or saw fail. */
function decideManifest(input: {
  readonly manifest: FwaiDesktopUpdateManifest;
  readonly record: HotUpdateRecord;
  readonly runningId: string | null;
}): ManifestDecision {
  const { manifest, record } = input;
  if (record.failed.includes(manifest.id)) return { _tag: "Ignore", reason: "it failed before" };
  if (record.newest?.id === manifest.id) return { _tag: "Ignore", reason: "already taken" };
  if (record.newest !== null && !newerThan(manifest.createdAt, record.newest.createdAt)) {
    return { _tag: "Refuse", reason: "it is older than the update this app has" };
  }
  if (manifest.type === "rollBackToBuiltin") return { _tag: "RollBack" };
  if (compareSemverVersions(manifest.version, record.package.version) < 0) {
    // Made for an older full release than the one installed since; the package's own is newer.
    return { _tag: "Ignore", reason: `${manifest.version} is older than the installed package` };
  }
  if (manifest.id === input.runningId) return { _tag: "Ignore", reason: "already running" };
  return { _tag: "Install", manifest };
}

const PROGRESS_STEP = 10;

export interface HotUpdateCoreInput {
  readonly runtimeDir: string;
  readonly rootPem: string;
  readonly package: PackageIdentity;
  readonly channel: FwaiDesktopUpdateChannel;
  /** Undefined: ota.fwaii.com. */
  readonly origin: string | undefined;
  readonly builtinRoot: string;
  readonly active: FwaiActiveRuntime;
  readonly record: HotUpdateRecord;
  /** True while this copy may only offer updates, not download them on its own. */
  readonly manualOnly: Effect.Effect<boolean>;
  readonly publish: (state: FwaiDesktopHotUpdateState) => Effect.Effect<void>;
}

/**
 * Checking, downloading and switching hot updates, without Electron: the next launch loads what
 * `active.json` names, and nothing here restarts the app.
 */
export const makeHotUpdateCore = Effect.fn("desktop.fwaiHotUpdate.makeCore")(function* (
  input: HotUpdateCoreInput,
) {
  const running =
    input.active._tag === "Bundle"
      ? buildOfManifest(input.active.update)
      : builtinBuild(input.package);
  const runningId = input.active._tag === "Bundle" ? input.active.id : null;
  const record = yield* SynchronizedRef.make(input.record);
  const rolledBackBuild = (value: HotUpdateRecord): FwaiDesktopHotUpdateBuild | null =>
    value.rolledBack === null
      ? null
      : {
          version: value.rolledBack.version,
          commit: value.rolledBack.commit,
          createdAt: null,
          builtin: false,
        };
  const state = yield* Ref.make<FwaiDesktopHotUpdateState>({
    enabled: true,
    status: "idle",
    running,
    next: null,
    downloadPercent: null,
    rolledBack: rolledBackBuild(input.record),
  });
  const checking = yield* Semaphore.make(1);
  /** Held while anything writes or prunes the runtime directory, so a prune never removes a write. */
  const files = yield* Semaphore.make(1);

  const setState = (f: (current: FwaiDesktopHotUpdateState) => FwaiDesktopHotUpdateState) =>
    Ref.updateAndGet(state, f).pipe(Effect.flatMap(input.publish));
  /** A confirmed launch clears the rollback note, a rollback this session sets it. */
  const updateRecord = (f: (current: HotUpdateRecord) => HotUpdateRecord) =>
    SynchronizedRef.modifyEffect(record, (current) => {
      const next = f(current);
      return writeRecord(input.runtimeDir, next).pipe(Effect.as([[current, next], next] as const));
    }).pipe(
      Effect.tap(([before, after]) =>
        before.rolledBack?.id === after.rolledBack?.id
          ? Effect.void
          : setState((current) => ({ ...current, rolledBack: rolledBackBuild(after) })),
      ),
      Effect.map(([, after]) => after),
    );
  /** A failed check keeps an update that is ready or offered. */
  const settle = setState((current) =>
    current.status === "ready" || current.status === "available"
      ? current
      : { ...current, status: "idle", next: null, downloadPercent: null },
  );
  const failed = setState((current) =>
    current.status === "ready"
      ? current
      : { ...current, status: "error", next: null, downloadPercent: null },
  );

  const install = Effect.fn("desktop.fwaiHotUpdate.install")(function* (
    manifest: FwaiDesktopUpdateBundle,
    text: string,
  ) {
    // The launch checks it again as of its signing time; what it would refuse is never taken.
    const atLaunch = checkSignedResponse(text, {
      rootPem: input.rootPem,
      channel: input.channel,
      runtimeVersion: input.package.fingerprint,
    });
    if (!atLaunch.ok || atLaunch.manifest.id !== manifest.id) {
      return yield* new FwaiHotUpdateError({
        reason: `a launch would refuse it: ${atLaunch.ok ? "another id" : atLaunch.reason}`,
      });
    }
    const next = buildOfManifest(manifest);
    yield* setState((current) => ({ ...current, status: "downloading", next, downloadPercent: 0 }));
    const current = yield* SynchronizedRef.get(record);
    let reported = 0;
    yield* installBundle({
      runtimeDir: input.runtimeDir,
      builtinRoot: input.builtinRoot,
      installedIds: [runningId, current.confirmed, current.previous].filter(
        (id): id is string => id !== null,
      ),
      origin: input.origin,
      manifest,
      response: text,
      onProgress: (done, total) => {
        const percent = total === 0 ? 100 : Math.floor((done / total) * 100);
        if (percent < reported + PROGRESS_STEP && percent !== 100) return Effect.void;
        reported = percent;
        return setState((value) =>
          value.status === "downloading" ? { ...value, downloadPercent: percent } : value,
        );
      },
    });
    // Record first: a crash before the pointer moves leaves a pending id the next launch drops.
    const saved = yield* updateRecord((value) => ({
      ...value,
      pending: { id: manifest.id, launched: false },
      newest: { id: manifest.id, createdAt: manifest.createdAt },
    }));
    yield* writeActiveId(input.runtimeDir, manifest.id);
    yield* setState((value) => ({ ...value, status: "ready", next, downloadPercent: null }));
    yield* logInfo("hot update ready for the next launch", {
      id: manifest.id,
      version: manifest.version,
      commit: manifest.commit,
    });
    yield* pruneRuntimeDir(input.runtimeDir, [
      runningId,
      saved.confirmed,
      saved.previous,
      manifest.id,
    ]);
  });

  const check = Effect.fn("desktop.fwaiHotUpdate.check")(function* (options: {
    readonly userRequested: boolean;
  }) {
    yield* setState((current) =>
      current.status === "ready" ||
      current.status === "available" ||
      current.status === "downloading"
        ? current
        : { ...current, status: "checking" },
    );
    const url = fwaiDesktopUpdateManifestUrl(
      input.channel,
      input.package.fingerprint,
      input.origin,
    );
    const text = yield* fetchManifest(url);
    if (Option.isNone(text)) return yield* settle;
    const checked = verifyFwaiDesktopUpdate(
      text.value,
      input.rootPem,
      DateTime.toDateUtc(yield* DateTime.now),
      { channel: input.channel, runtimeVersion: input.package.fingerprint },
    );
    if (!checked.ok) {
      yield* logWarning("refused a hot update", { reason: checked.reason });
      return yield* failed;
    }
    const decision = decideManifest({
      manifest: checked.manifest,
      record: yield* SynchronizedRef.get(record),
      runningId,
    });
    switch (decision._tag) {
      case "Ignore":
        return yield* settle;
      case "Refuse":
        yield* logWarning("refused a hot update", {
          id: checked.manifest.id,
          reason: decision.reason,
        });
        return yield* failed;
      case "RollBack": {
        // The package's own becomes the baseline: a later failure never falls back past it.
        yield* updateRecord((value) => ({
          ...value,
          pending: null,
          confirmed: null,
          previous: null,
          newest: { id: checked.manifest.id, createdAt: checked.manifest.createdAt },
        }));
        yield* writeActiveId(input.runtimeDir, null);
        yield* logInfo("hot updates rolled back to the package's own", { id: checked.manifest.id });
        return yield* setState((current) =>
          runningId === null
            ? { ...current, status: "idle", next: null, downloadPercent: null }
            : {
                ...current,
                status: "ready",
                next: builtinBuild(input.package),
                downloadPercent: null,
              },
        );
      }
      case "Install": {
        if (!options.userRequested && (yield* input.manualOnly)) {
          return yield* setState((current) => ({
            ...current,
            status: "available",
            next: buildOfManifest(decision.manifest),
            downloadPercent: null,
          }));
        }
        return yield* install(decision.manifest, text.value);
      }
    }
  });

  const runCheck = (options: { readonly userRequested: boolean }) =>
    checking
      .withPermitsIfAvailable(1)(
        files
          .withPermits(1)(check(options))
          .pipe(
            Effect.catchCause((cause) =>
              logWarning("hot update check failed", { cause }).pipe(Effect.andThen(failed)),
            ),
          ),
      )
      .pipe(Effect.asVoid);

  const services = yield* Effect.context<
    FileSystem.FileSystem | Path.Path | HttpClient.HttpClient
  >();
  return {
    state: Ref.get(state),
    /** Runs `effect` while no check, download or other caller writes the runtime directory. */
    exclusive: <A, E, R>(effect: Effect.Effect<A, E, R>) => files.withPermits(1)(effect),
    /** Call inside `exclusive`. */
    updateRecord: (f: (current: HotUpdateRecord) => HotUpdateRecord) =>
      updateRecord(f).pipe(Effect.provideContext(services)),
    check: runCheck({ userRequested: false }).pipe(Effect.provideContext(services)),
    /** The user asked for an offered update; it is checked again first. */
    download: Effect.gen(function* () {
      if ((yield* Ref.get(state)).status !== "available") return false;
      yield* checking.withPermits(1)(
        files
          .withPermits(1)(check({ userRequested: true }))
          .pipe(
            Effect.catchCause((cause) =>
              logWarning("hot update download failed", { cause }).pipe(Effect.andThen(failed)),
            ),
          ),
      );
      return (yield* Ref.get(state)).status === "ready";
    }).pipe(Effect.provideContext(services)),
  };
});
