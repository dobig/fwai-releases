// fwai: cloud history for synced workspace folders. Hard-linked snapshots in the server's
// home (`~/.fwai` in the cloud image), taken before agent turns and on a schedule. The folders are
// the ones desktops registered for sync (`FwaiSyncBarrier`), inside the workspace root.
import {
  FWAI_SYNC_DEFAULT_IGNORES,
  FwaiSyncSnapshotError,
  type FwaiSyncSnapshot,
  type FwaiSyncSnapshotFileVersion,
  type FwaiSyncSnapshotReason,
  type FwaiSyncSnapshotRestoreResult,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";

import * as ServerConfig from "../../config.ts";
import * as FwaiSyncBarrier from "./FwaiSyncBarrier.ts";
import { FwaiSyncTurnHooks } from "./FwaiSyncTurnContext.ts";
import { makeSnapshotStore, type SnapshotStore, SnapshotStoreError } from "./snapshotStore.ts";

/** The folder holding synced workspaces (`~/workspace` in the cloud image); unset turns history off. */
export const FWAI_SYNC_WORKSPACE_ROOT_ENV = "T3CODE_FWAI_SYNC_WORKSPACE_ROOT";

/** Turns closer together than this share the earlier snapshot. */
const TURN_SNAPSHOT_MIN_INTERVAL_MS = 30_000;

export interface FwaiSyncSnapshotsOptions {
  readonly workspaceRoot: string | null;
  readonly storeDir: string;
  readonly intervalMinutes: number;
  readonly keepDays: number;
  readonly maxBytes: number;
  /** The folders desktops sync here; scheduled snapshots cover these. */
  readonly syncedRoots: Effect.Effect<ReadonlyArray<string>>;
}

type SnapshotFailure = FwaiSyncSnapshotError;

export class FwaiSyncSnapshots extends Context.Service<
  FwaiSyncSnapshots,
  {
    readonly enabled: boolean;
    readonly list: (
      root?: string,
    ) => Effect.Effect<ReadonlyArray<FwaiSyncSnapshot>, SnapshotFailure>;
    /** Snapshots a workspace folder; returns the latest one unchanged when nothing changed. */
    readonly create: (
      root: string,
      reason?: FwaiSyncSnapshotReason,
    ) => Effect.Effect<FwaiSyncSnapshot, SnapshotFailure>;
    /**
     * Before an agent turn: snapshots each synced folder the turn touches, at most every 30 s
     * per folder. Never fails the turn; folders outside the workspace are skipped.
     */
    readonly beforeTurn: (roots: ReadonlyArray<string>) => Effect.Effect<void>;
    readonly fileVersions: (
      root: string,
      path: string,
    ) => Effect.Effect<ReadonlyArray<FwaiSyncSnapshotFileVersion>, SnapshotFailure>;
    /** Brings back `paths` (or the whole folder) as the snapshot had them; snapshots first. */
    readonly restore: (
      snapshotId: string,
      paths?: ReadonlyArray<string>,
    ) => Effect.Effect<FwaiSyncSnapshotRestoreResult, SnapshotFailure>;
    /** Drops snapshots past the age and size limits. */
    readonly prune: Effect.Effect<void, SnapshotFailure>;
  }
>()("t3/fwai/sync/FwaiSyncSnapshots") {}

const toError = (error: unknown) =>
  error instanceof SnapshotStoreError
    ? new FwaiSyncSnapshotError({ code: error.code, detail: error.message })
    : new FwaiSyncSnapshotError({
        code: "failed",
        detail: error instanceof Error ? error.message : String(error),
      });

const unavailable = new FwaiSyncSnapshotError({
  code: "unavailable",
  detail: "Cloud history is only kept in a cloud environment.",
});

export const make = Effect.fn("FwaiSyncSnapshots.make")(function* (
  options: FwaiSyncSnapshotsOptions,
) {
  const store: SnapshotStore | null =
    options.workspaceRoot === null
      ? null
      : makeSnapshotStore({
          storeDir: options.storeDir,
          workspaceRoot: options.workspaceRoot,
          ignoreNames: new Set([".git", ...FWAI_SYNC_DEFAULT_IGNORES]),
        });
  const lastTurnSnapshot = yield* Ref.make(new Map<string, number>());

  const use = <A>(run: (store: SnapshotStore) => Promise<A>) =>
    store === null
      ? Effect.fail(unavailable)
      : Effect.tryPromise({ try: () => run(store), catch: toError });

  const create: FwaiSyncSnapshots["Service"]["create"] = Effect.fn("FwaiSyncSnapshots.create")(
    function* (root, reason = "manual") {
      const result = yield* use((current) => current.create(root, reason));
      return result.snapshot;
    },
  );

  const prune = use((current) =>
    current.prune({ keepDays: options.keepDays, maxBytes: options.maxBytes }),
  ).pipe(
    Effect.tap((result) =>
      result.removed.length === 0
        ? Effect.void
        : Effect.logInfo("dropped old cloud history snapshots", {
            removed: result.removed.length,
            bytes: result.bytes,
          }),
    ),
    Effect.asVoid,
    Effect.withSpan("FwaiSyncSnapshots.prune"),
  );

  const beforeTurn: FwaiSyncSnapshots["Service"]["beforeTurn"] = Effect.fn(
    "FwaiSyncSnapshots.beforeTurn",
  )(function* (roots) {
    if (store === null) return;
    for (const root of new Set(roots)) {
      if (!store.covers(root)) continue;
      const now = yield* Clock.currentTimeMillis;
      const last = (yield* Ref.get(lastTurnSnapshot)).get(root);
      if (last !== undefined && now - last < TURN_SNAPSHOT_MIN_INTERVAL_MS) continue;
      yield* Ref.update(lastTurnSnapshot, (map) => new Map(map).set(root, now));
      yield* create(root, "turn").pipe(
        Effect.catch((error) =>
          Effect.logWarning("cloud history snapshot before a turn failed", {
            root,
            error: error.message,
          }),
        ),
      );
    }
  });

  const scheduled = Effect.gen(function* () {
    if (store === null) return;
    const roots = new Set((yield* options.syncedRoots).filter((root) => store.covers(root)));
    for (const root of roots) {
      yield* create(root, "scheduled").pipe(
        Effect.catch((error) =>
          Effect.logWarning("scheduled cloud history snapshot failed", {
            root,
            error: error.message,
          }),
        ),
      );
    }
    yield* prune.pipe(Effect.ignore);
  }).pipe(Effect.withSpan("FwaiSyncSnapshots.scheduled"));

  if (store !== null && options.intervalMinutes > 0) {
    yield* Effect.sleep(Duration.minutes(options.intervalMinutes)).pipe(
      Effect.andThen(scheduled),
      Effect.forever,
      Effect.forkScoped,
    );
  }

  return FwaiSyncSnapshots.of({
    enabled: store !== null,
    list: Effect.fn("FwaiSyncSnapshots.list")(function* (root) {
      return yield* use((current) => current.list(root));
    }),
    create,
    beforeTurn,
    fileVersions: Effect.fn("FwaiSyncSnapshots.fileVersions")(function* (root, path) {
      return yield* use((current) => current.fileVersions(root, path));
    }),
    restore: Effect.fn("FwaiSyncSnapshots.restore")(function* (snapshotId, paths) {
      return yield* use((current) => current.restore(snapshotId, paths));
    }),
    prune,
  });
});

const optionsConfig = Config.all({
  workspaceRoot: Config.option(Config.NonEmptyString(FWAI_SYNC_WORKSPACE_ROOT_ENV)),
  intervalMinutes: Config.Number("T3CODE_FWAI_SYNC_SNAPSHOT_INTERVAL_MINUTES").pipe(
    Config.withDefault(30),
  ),
  keepDays: Config.Number("T3CODE_FWAI_SYNC_SNAPSHOT_KEEP_DAYS").pipe(Config.withDefault(7)),
  maxMegabytes: Config.Number("T3CODE_FWAI_SYNC_SNAPSHOT_MAX_MB").pipe(Config.withDefault(5_120)),
});

export const layer = Layer.effect(
  FwaiSyncSnapshots,
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const path = yield* Path.Path;
    const barrier = yield* FwaiSyncBarrier.FwaiSyncBarrier;
    const env = yield* optionsConfig.pipe(Effect.orDie);
    const workspaceRoot = Option.getOrNull(env.workspaceRoot);
    return yield* make({
      workspaceRoot,
      syncedRoots:
        workspaceRoot === null
          ? Effect.succeed([])
          : barrier
              .bindingsFor(workspaceRoot)
              .pipe(
                Effect.map((bindings) =>
                  bindings.map((binding) => binding.registration.remotePath),
                ),
              ),
      storeDir: path.join(config.baseDir, "fwai-snapshots"),
      intervalMinutes: env.intervalMinutes,
      keepDays: env.keepDays,
      maxBytes: env.maxMegabytes * 1024 * 1024,
    });
  }),
);

/** Hangs the pre-turn snapshot on cloud sync's turn barrier, after the flush. */
export const layerTurnHooks = Layer.effect(
  FwaiSyncTurnHooks,
  Effect.gen(function* () {
    const snapshots = yield* FwaiSyncSnapshots;
    return {
      beforeAgentTurn: Effect.fn("FwaiSyncTurnHooks.beforeAgentTurn")(function* ({ bindings }) {
        yield* snapshots.beforeTurn(bindings.map((binding) => binding.remotePath));
      }),
    };
  }),
);
