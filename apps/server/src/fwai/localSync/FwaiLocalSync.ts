import {
  EnvironmentId,
  type FwaiLocalSyncAvailability,
  type FwaiLocalSyncCommand,
  type FwaiLocalSyncCommandResult,
  type FwaiLocalSyncSnapshot,
  type FwaiLocalSyncUpdate,
  type FwaiSyncBindingCreateInput,
  type FwaiSyncBindingRegistration,
  type FwaiSyncBindingStatus,
  type FwaiSyncBindingView,
  type FwaiSyncDeletionGuard,
  type FwaiSyncEvent,
  type FwaiSyncFlushReport,
  type FwaiSyncFlushResult,
  FwaiSyncRpcError,
  type FwaiSyncSettleInput,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import * as HostPowerMonitor from "../../background/HostPowerMonitor.ts";
import * as ServerConfig from "../../config.ts";
import * as FwaiLocalDevice from "../localDevice/FwaiLocalDevice.ts";
import { reportNotificationsToCloud } from "../notifications/notificationReporter.ts";
import { manageFromCloud } from "./cloudManage.ts";
import { reportHoldsToDesktop } from "./holdNotice.ts";
import { syncPlatformFor } from "./platform.ts";
import { CloudSettleUnsupported } from "./settle/conflictSettler.ts";
import { FwaiSyncError, type SyncManager } from "./syncManager.ts";
import { startSyncRuntime, type SyncRuntime, type SyncRuntimeInput } from "./syncRuntime.ts";

/**
 * Set by the desktop main process for its local server: `1` runs cloud sync here, anything else
 * leaves it to the desktop main process. Only one side may run, since both use the same Mutagen
 * data directory (`<state>/fwai-sync`).
 */
export const FWAI_SYNC_IN_SERVER_ENV = "T3CODE_FWAI_SYNC_IN_SERVER";
/** The Mutagen CLI the desktop bundles, passed like `T3CODE_CLOUDFLARED_PATH`. */
export const FWAI_MUTAGEN_PATH_ENV = "T3CODE_FWAI_MUTAGEN_PATH";

/** How long one Mutagen connection waits for the cloud link to come up. */
const AGENT_URL_TIMEOUT = Duration.seconds(15);
/** A refused or broken flush channel is opened again after this, while the link holds. */
const SERVE_RETRY = Schedule.spaced(Duration.seconds(30));
const ACCOUNT_FILE = "account-environment.json";
const REPORT_LIMIT = 200;
const SETTLE_UNSUPPORTED = "The cloud environment cannot settle sync conflicts in place.";

const AccountJson = Schema.fromJsonString(Schema.Struct({ environmentId: EnvironmentId }));
const decodeAccount = Schema.decodeUnknownEffect(AccountJson);
const encodeAccount = Schema.encodeEffect(AccountJson);

type FlushAnswer = Omit<FwaiSyncFlushReport, "requestId">;

/**
 * Cloud sync on the desktop's local server: Mutagen's daemon, the ssh shim and the safety
 * layer, with Mutagen's tickets and the environment's flush requests over the server's own link
 * to the account's cloud environment. Runs only when the desktop turned it on.
 */
export class FwaiLocalSync extends Context.Service<
  FwaiLocalSync,
  {
    readonly snapshot: Effect.Effect<FwaiLocalSyncSnapshot>;
    /** A snapshot now and after each binding change; statuses and events in between. */
    readonly updates: Stream.Stream<FwaiLocalSyncUpdate>;
    readonly create: (
      input: FwaiSyncBindingCreateInput,
    ) => Effect.Effect<FwaiSyncBindingView, FwaiSyncRpcError>;
    readonly remove: (bindingId: string) => Effect.Effect<void, FwaiSyncRpcError>;
    readonly pause: (bindingId: string) => Effect.Effect<void, FwaiSyncRpcError>;
    readonly resume: (bindingId: string) => Effect.Effect<void, FwaiSyncRpcError>;
    readonly flush: (bindingId: string) => Effect.Effect<FwaiSyncFlushResult, FwaiSyncRpcError>;
    readonly setUploadLimit: (
      bindingId: string,
      bytesPerSecond: number | null,
    ) => Effect.Effect<void, FwaiSyncRpcError>;
    readonly confirmDeletions: (bindingId: string) => Effect.Effect<void, FwaiSyncRpcError>;
    readonly discardDeletions: (bindingId: string) => Effect.Effect<void, FwaiSyncRpcError>;
    readonly setDeletionGuard: (
      bindingId: string,
      guard: FwaiSyncDeletionGuard | null,
    ) => Effect.Effect<void, FwaiSyncRpcError>;
    readonly listEvents: (
      bindingId?: string,
    ) => Effect.Effect<ReadonlyArray<FwaiSyncEvent>, FwaiSyncRpcError>;
    /** One `fwai.localSync.command`. */
    readonly command: (
      command: FwaiLocalSyncCommand,
    ) => Effect.Effect<FwaiLocalSyncCommandResult, FwaiSyncRpcError>;
    /**
     * For the barrier after a local command runs: re-reads the binding's folder now and runs its
     * deletions past mass-delete protection, not waiting for the watcher and not taking them as
     * the cloud's own writes. Returns the hold left on the binding, if any.
     */
    readonly rescanLocal: (
      bindingId: string,
      mode?: "judge" | "baseline",
    ) => Effect.Effect<FwaiSyncBindingStatus["hold"], FwaiSyncRpcError>;
  }
>()("t3/fwai/localSync/FwaiLocalSync") {}

/** Starts the Mutagen runtime; tests replace it with one around a fake engine. */
export const SyncRuntimeStarter = Context.Reference<
  (input: SyncRuntimeInput) => Promise<SyncRuntime>
>("t3/fwai/localSync/SyncRuntimeStarter", { defaultValue: () => startSyncRuntime });

const errorMessage = (error: unknown) => (error instanceof Error ? error.message : String(error));

const registrationOf = ({ binding }: FwaiSyncBindingView): FwaiSyncBindingRegistration => ({
  bindingId: binding.id,
  remotePath: binding.remotePath,
  ...(binding.remoteProjectId === undefined ? {} : { remoteProjectId: binding.remoteProjectId }),
  ignores: binding.ignores,
});

const flushAnswer = (
  manager: SyncManager,
  request: {
    readonly bindingId: string;
    readonly timeoutMs?: number | undefined;
    readonly handoff?: boolean | undefined;
  },
): Promise<FlushAnswer> =>
  manager.flush(request.bindingId, { timeoutMs: request.timeoutMs, handoff: request.handoff }).then(
    (result): FlushAnswer => ({
      flushed: result.flushed,
      conflicts: result.status.conflicts.slice(0, REPORT_LIMIT),
      problems: result.status.problems.slice(0, REPORT_LIMIT),
      error: null,
      ...(result.events === undefined ? {} : { events: result.events.slice(-REPORT_LIMIT) }),
      hold: result.status.hold ?? null,
      paused: result.status.state === "paused",
    }),
    (error: unknown) => ({
      flushed: false,
      conflicts: [],
      problems: [],
      error: errorMessage(error),
    }),
  );

/** This computer's flush channel on its cloud environment, answering each flush it asks for. */
const serveFlushes = (
  manager: SyncManager,
  link: FwaiLocalDevice.FwaiCloudLinkHandle,
  bindings: ReadonlyArray<FwaiSyncBindingRegistration>,
) =>
  link.client["fwai.sync.serve"]({ bindings, deviceId: link.deviceId }).pipe(
    Stream.mapEffect(
      (request) =>
        Effect.promise(() => flushAnswer(manager, request)).pipe(
          Effect.flatMap((answer) =>
            link.client["fwai.sync.reportFlush"]({ requestId: request.requestId, ...answer }),
          ),
          Effect.catchCause((cause) =>
            Effect.logWarning("cloud sync flush report failed", { cause }),
          ),
        ),
      // Flushes of different bindings, or two turns at once, run side by side.
      { concurrency: 8 },
    ),
    Stream.tapError((error) => Effect.logInfo("cloud sync channel closed", { error })),
    Stream.retry(SERVE_RETRY),
  );

const mutagenExists = (fileSystem: FileSystem.FileSystem, path: string | undefined) =>
  path === undefined || path === ""
    ? Effect.succeed(false)
    : fileSystem.exists(path).pipe(Effect.orElseSucceed(() => false));

/** Why this server does not sync, or null when it should. */
const unavailableReason = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const environment = yield* HostProcess.Environment;
  if (config.mode !== "desktop" || environment[FWAI_SYNC_IN_SERVER_ENV] !== "1") {
    return "Cloud sync runs in the desktop app, not in this server.";
  }
  return null;
});

const make = Effect.gen(function* () {
  const updates = yield* PubSub.unbounded<FwaiLocalSyncUpdate>();
  const off = yield* unavailableReason;
  const platform = syncPlatformFor({
    platform: yield* HostProcess.Platform,
    env: yield* HostProcess.Environment,
    kernelRelease: yield* HostProcess.KernelRelease,
  });
  const device = yield* FwaiLocalDevice.FwaiLocalDevice;
  const mutagen = (yield* HostProcess.Environment)[FWAI_MUTAGEN_PATH_ENV];
  const fileSystem = yield* FileSystem.FileSystem;
  // Before `off`: a desktop's server in WSL does not get the app's sync switch, and should say why.
  const reasonNow =
    (platform.supported ? null : platform.reason) ??
    off ??
    (device.deviceId === null ? "Cloud environments cannot use this computer yet." : null) ??
    ((yield* mutagenExists(fileSystem, mutagen))
      ? null
      : "Cloud sync is not available in this build (Mutagen is missing).");

  let manager: SyncManager | null = null;
  let availability: FwaiLocalSyncAvailability =
    reasonNow === null
      ? { available: false, reason: "Cloud sync is starting." }
      : { available: false, reason: reasonNow };
  const accountEnvironment = yield* SubscriptionRef.make<EnvironmentId | null>(null);
  const bindingsVersion = yield* SubscriptionRef.make(0);

  const snapshot = Effect.gen(function* () {
    return {
      availability,
      bindings: manager?.list() ?? [],
      accountEnvironmentId: yield* SubscriptionRef.get(accountEnvironment),
    } satisfies FwaiLocalSyncSnapshot;
  });

  const withManager = <A>(run: (current: SyncManager) => A | Promise<A>) =>
    Effect.suspend((): Effect.Effect<A, FwaiSyncRpcError> => {
      const current = manager;
      if (current === null) {
        return Effect.fail(
          new FwaiSyncRpcError({
            message: availability.available ? "Cloud sync is starting." : availability.reason,
          }),
        );
      }
      return Effect.tryPromise({
        try: async () => run(current),
        catch: (error) =>
          new FwaiSyncRpcError({
            message: error instanceof FwaiSyncError ? error.message : errorMessage(error),
          }),
      });
    });

  const methods = {
    snapshot,
    updates: Stream.unwrap(
      Effect.gen(function* () {
        const subscription = yield* PubSub.subscribe(updates);
        const first: FwaiLocalSyncUpdate = { type: "snapshot", snapshot: yield* snapshot };
        return Stream.concat(Stream.succeed(first), Stream.fromSubscription(subscription));
      }),
    ),
    create: (input: FwaiSyncBindingCreateInput) => withManager((current) => current.create(input)),
    remove: (bindingId: string) => withManager((current) => current.remove(bindingId)),
    pause: (bindingId: string) => withManager((current) => current.pause(bindingId)),
    resume: (bindingId: string) => withManager((current) => current.resume(bindingId)),
    flush: (bindingId: string) => withManager((current) => current.flush(bindingId)),
    setUploadLimit: (bindingId: string, bytesPerSecond: number | null) =>
      withManager((current) => current.setUploadLimit(bindingId, bytesPerSecond)),
    confirmDeletions: (bindingId: string) =>
      withManager((current) => current.confirmDeletions(bindingId)),
    discardDeletions: (bindingId: string) =>
      withManager((current) => current.discardDeletions(bindingId)),
    setDeletionGuard: (bindingId: string, guard: FwaiSyncDeletionGuard | null) =>
      withManager((current) => current.setDeletionGuard(bindingId, guard)),
    listEvents: (bindingId?: string) => withManager((current) => current.listEvents(bindingId)),
    restoreConflictCopy: (bindingId: string, eventId: string) =>
      withManager((current) => current.restoreConflictCopy(bindingId, eventId)),
    rescanLocal: (bindingId: string, mode?: "judge" | "baseline") =>
      withManager((current) => current.rescanLocal(bindingId, mode)),
  };
  const done = { type: "done" } as const;
  const command = Effect.fn("FwaiLocalSync.command")(function* (input: FwaiLocalSyncCommand) {
    switch (input.type) {
      case "list":
        return { type: "snapshot" as const, snapshot: yield* snapshot };
      case "create":
        return { type: "binding" as const, view: yield* methods.create(input.input) };
      case "remove":
        return yield* Effect.as(methods.remove(input.bindingId), done);
      case "pause":
        return yield* Effect.as(methods.pause(input.bindingId), done);
      case "resume":
        return yield* Effect.as(methods.resume(input.bindingId), done);
      case "flush":
        return { type: "flush" as const, result: yield* methods.flush(input.bindingId) };
      case "setUploadLimit":
        return yield* Effect.as(
          methods.setUploadLimit(input.bindingId, input.bytesPerSecond),
          done,
        );
      case "confirmDeletions":
        return yield* Effect.as(methods.confirmDeletions(input.bindingId), done);
      case "discardDeletions":
        return yield* Effect.as(methods.discardDeletions(input.bindingId), done);
      case "setDeletionGuard":
        return yield* Effect.as(methods.setDeletionGuard(input.bindingId, input.guard), done);
      case "listEvents":
        return { type: "events" as const, events: yield* methods.listEvents(input.bindingId) };
      case "restoreConflictCopy":
        return yield* Effect.as(methods.restoreConflictCopy(input.bindingId, input.eventId), done);
    }
  });
  const service = FwaiLocalSync.of({ ...methods, command });
  // Local execution re-reads a synced folder around each command (the sync barrier).
  yield* device.setSyncRescan((bindingId, mode) =>
    methods.rescanLocal(bindingId, mode).pipe(Effect.map((hold) => hold ?? null)),
  );

  if (reasonNow !== null || !platform.supported || mutagen === undefined) {
    if (off === null)
      yield* Effect.logInfo("cloud sync is not running here", { reason: reasonNow });
    return service;
  }

  const config = yield* ServerConfig.ServerConfig;
  const path = yield* Path.Path;
  const power = yield* HostPowerMonitor.HostPowerMonitor;
  const startRuntime = yield* SyncRuntimeStarter;
  const executable = yield* HostProcess.ExecutablePath;
  const services = yield* Effect.context<never>();
  const runFork = Effect.runForkWith(services);
  const runPromise = Effect.runPromiseWith(services);
  const syncDir = path.join(config.stateDir, "fwai-sync");
  const accountFile = path.join(syncDir, ACCOUNT_FILE);

  const publish = (update: FwaiLocalSyncUpdate) => runFork(PubSub.publish(updates, update));
  const publishSnapshot = Effect.flatMap(snapshot, (current) =>
    PubSub.publish(updates, { type: "snapshot", snapshot: current }),
  );

  // Remembered so another account's bindings start held after a restart, before the link is up.
  const savedAccount = yield* fileSystem.readFileString(accountFile).pipe(
    Effect.flatMap(decodeAccount),
    Effect.map((saved): string | null => saved.environmentId),
    Effect.orElseSucceed(() => null),
  );
  if (savedAccount !== null) {
    yield* SubscriptionRef.set(accountEnvironment, EnvironmentId.make(savedAccount));
  }

  /** The environment's sync agent URL over the live link, only for the account's environment. */
  const agentUrl = Effect.fn("FwaiLocalSync.agentUrl")(function* (environmentId: string) {
    const link = yield* device.links.pipe(
      Stream.filter((current) => current !== null),
      Stream.runHead,
      Effect.timeoutOption(AGENT_URL_TIMEOUT),
      Effect.map((found) => Option.getOrNull(Option.flatten(found))),
    );
    if (link === null || link.environmentId !== environmentId) return null;
    return yield* link.syncAgentUrl.pipe(
      Effect.tapError((error) => Effect.logInfo("cloud sync ticket failed", { error })),
      Effect.orElseSucceed(() => null),
    );
  });

  /** One `fwai.sync.settle` over the live link to the binding's environment. */
  const settleOnCloud = Effect.fn("FwaiLocalSync.settleOnCloud")(function* (
    environmentId: string,
    input: FwaiSyncSettleInput,
  ) {
    const link = yield* device.links.pipe(Stream.runHead, Effect.map(Option.getOrNull));
    if (link === null || link.environmentId !== environmentId) {
      return yield* new FwaiSyncRpcError({ message: "The cloud environment is not linked." });
    }
    return yield* link.client["fwai.sync.settle"](input).pipe(
      Effect.catchCause((cause) =>
        Effect.fail(
          new FwaiSyncRpcError({
            // An environment from before `fwai.sync.settle` answers an unknown tag.
            message: Cause.pretty(cause).includes("Unknown request tag")
              ? SETTLE_UNSUPPORTED
              : errorMessage(Cause.squash(cause)),
          }),
        ),
      ),
    );
  });

  const syncedFoldersNow = Effect.gen(function* () {
    const account = yield* SubscriptionRef.get(accountEnvironment);
    return (manager?.list() ?? [])
      .filter((view) => account === null || view.binding.environmentId === account)
      .slice(0, 64)
      .map(({ binding }) => ({
        bindingId: binding.id,
        remotePath: binding.remotePath,
        localPath: binding.localPath,
      }));
  });
  const bindingsChanged = Effect.gen(function* () {
    yield* SubscriptionRef.update(bindingsVersion, (version) => version + 1);
    yield* device.setSyncedFolders(yield* syncedFoldersNow);
    yield* publishSnapshot;
  });

  const startSync = Effect.gen(function* () {
    const running = yield* Effect.acquireRelease(
      Effect.tryPromise({
        try: () =>
          startRuntime({
            sync: platform.sync,
            syncDir,
            daemonLogPath: path.join(config.logsDir, "mutagen-daemon.log"),
            binary: mutagen,
            nodeExecutable: executable,
            requestAgentUrl: (environmentId) => runPromise(agentUrl(environmentId)),
            settleOnCloud: (environmentId, input) =>
              runPromise(settleOnCloud(environmentId, input)).catch((error: unknown) => {
                throw error instanceof Error && error.message === SETTLE_UNSUPPORTED
                  ? new CloudSettleUnsupported(error.message)
                  : error;
              }),
            accountEnvironment: savedAccount,
            onStatus: (status) => publish({ type: "status", status }),
            onBindingsChanged: () => runFork(bindingsChanged),
            onEvent: (event) => publish({ type: "event", event }),
            log: (message, fields) => runFork(Effect.logInfo(message, fields ?? {})),
          }),
        catch: errorMessage,
      }),
      (started) =>
        Effect.promise(async () => {
          manager = null;
          await started.stop();
        }),
    );
    manager = running.manager;
    availability = { available: true };
    yield* bindingsChanged;
    // Every device reads this computer's notifications from the cloud environment. Only once sync
    // runs: a report before would clear its holds there until the bindings load.
    yield* reportNotificationsToCloud(device, {
      ...methods,
      listEvents: () => methods.listEvents(),
    });
    // An agent in the cloud environment drives this computer's sync of folders with it.
    yield* manageFromCloud(device, { snapshot, command });
    yield* Effect.logInfo("cloud sync started in the local server", {
      mutagen,
      version: running.version,
      daemonPid: running.daemonPid,
    });

    // Only the signed-in account's environment runs; the others wait for their account.
    yield* device.accountEnvironment.pipe(
      Stream.filter((environmentId) => environmentId !== null),
      Stream.changes,
      Stream.runForEach((environmentId) =>
        Effect.gen(function* () {
          yield* SubscriptionRef.set(accountEnvironment, environmentId);
          yield* encodeAccount({ environmentId }).pipe(
            Effect.flatMap((text) => fileSystem.writeFileString(accountFile, text)),
            Effect.ignoreCause({ log: true, message: "cloud sync account was not saved" }),
          );
          yield* Effect.promise(() => running.manager.setAccountEnvironment(environmentId));
          yield* bindingsChanged;
        }),
      ),
      Effect.forkScoped,
    );

    // After sleep the transport sockets are likely dead: probe them and reconnect at once.
    yield* power.streamChanges.pipe(
      Stream.map((current) => current.suspended),
      Stream.changes,
      Stream.filter((suspended) => !suspended),
      Stream.runForEach(() => Effect.sync(() => running.manager.networkChanged())),
      Effect.forkScoped,
    );

    // One flush channel on the live link, registering this computer's bindings for its
    // environment; opened again when the link or that set of bindings changes.
    yield* Stream.zipLatest(device.links, SubscriptionRef.changes(bindingsVersion)).pipe(
      Stream.map(([link]) => {
        if (link === null) return { link, bindings: [], key: "" };
        const bindings = running.manager
          .list()
          .filter((view) => view.binding.environmentId === link.environmentId)
          .slice(0, 64)
          .map(registrationOf);
        return { link, bindings, key: JSON.stringify(bindings) };
      }),
      Stream.changesWith((left, right) => left.link === right.link && left.key === right.key),
      Stream.switchMap(({ link, bindings }) =>
        link === null ? Stream.empty : serveFlushes(running.manager, link, bindings),
      ),
      Stream.runDrain,
      Effect.forkScoped,
    );
    return yield* Effect.never;
  });

  yield* reportHoldsToDesktop(methods.updates);

  // In the background: the daemon can take seconds to come up, and the server must not wait.
  yield* startSync.pipe(
    Effect.scoped,
    Effect.catch((reason) =>
      Effect.gen(function* () {
        availability = { available: false, reason: `Cloud sync could not start: ${reason}` };
        yield* Effect.logWarning("cloud sync could not start", { reason });
        yield* publishSnapshot;
      }),
    ),
    Effect.forkScoped,
  );

  return service;
});

export const layer = Layer.effect(FwaiLocalSync, make);
