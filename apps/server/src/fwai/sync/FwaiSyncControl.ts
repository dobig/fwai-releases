// fwai: cloud sync as an agent drives it (dobig/fwai_code#641): on a computer, the desktop UI's
// `fwai.localSync.command`; in a cloud environment, the same commands down each computer's
// `fwai.sync.serveManage`. A computer on an older fwai still gets flushes down the barrier's
// channel and held deletions down the notification center's.
import {
  type EnvironmentId,
  FWAI_NOTIFICATION_CLOUD_DEVICE_ID,
  type FwaiLocalDeviceId,
  type FwaiLocalDeviceRef,
  type FwaiLocalSyncCommand,
  type FwaiLocalSyncCommandResult,
  type FwaiNotificationEntry,
  type FwaiSyncManageToolInput,
  type FwaiSyncManageToolResult,
  FwaiSyncRpcError,
  type FwaiSyncSnapshotsToolInput,
  type FwaiSyncSnapshotsToolResult,
  type FwaiSyncStatusToolInput,
  type FwaiSyncStatusToolResult,
  OrchestratorMcpFailure,
} from "@t3tools/contracts";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as FwaiLocalSync from "../localSync/FwaiLocalSync.ts";
import { isCloudEnvironment } from "../localExec/LocalExecService.ts";
import * as FwaiNotificationCenter from "../notifications/FwaiNotificationCenter.ts";
import * as FwaiSyncBarrier from "./FwaiSyncBarrier.ts";
import * as FwaiSyncManageHub from "./FwaiSyncManageHub.ts";
import * as FwaiSyncSnapshots from "./FwaiSyncSnapshots.ts";
import {
  EVENT_LIMIT,
  latestEvents,
  trimmedBarrierFlush,
  trimmedFlush,
  trimmedView,
} from "./syncToolLimits.ts";

const DEFAULT_PAGE = 20;
/** A flush the cloud asks of a computer waits through reconnects for up to this, as a command's. */
const CLOUD_FLUSH_TIMEOUT = Duration.seconds(30);
/** How long status waits for a computer's own view before falling back to what is kept here. */
const CLOUD_READ_TIMEOUT = Duration.seconds(10);

/** The environment's owner, as the notification center sees a caller, and where it runs. */
export interface SyncCaller extends FwaiNotificationCenter.NotificationCaller {
  readonly environmentId: EnvironmentId;
}

type Run = (
  command: FwaiLocalSyncCommand,
) => Effect.Effect<FwaiLocalSyncCommandResult, FwaiSyncRpcError>;

const isFailure = Schema.is(OrchestratorMcpFailure);

const invalid = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });

const syncError = (message: string) => new FwaiSyncRpcError({ message });

const missing = (name: string, action: string) => invalid(`${action} needs \`${name}\`.`);

const required = <A>(value: A | undefined, name: string, action: string) =>
  value === undefined ? Effect.fail(missing(name, action)) : Effect.succeed(value);

const outdated = (name: string) =>
  `${name} runs an older fwai, which takes only flush, confirm_deletions and discard_deletions from a cloud environment. Update fwai on that computer, or make this change there.`;

const offline = (name: string | undefined) =>
  `${name ?? "The computer holding that folder"} is offline. Open fwai on it, or try again when it is online.`;

const isSyncNotice = (entry: FwaiNotificationEntry, bindingId: string | undefined) =>
  entry.deviceId !== FWAI_NOTIFICATION_CLOUD_DEVICE_ID &&
  "bindingId" in entry.subject &&
  (bindingId === undefined || entry.subject.bindingId === bindingId);

/** A path inside a synced folder as the history UI sends it, or a failure naming the argument. */
const relativePath = (path: string, name: string, action: string) => {
  const relative = path
    .trim()
    .replace(/^\/+/u, "")
    .replace(/^(?:\.\/)+/u, "")
    .replace(/\/+$/u, "");
  return relative === "" || relative === "."
    ? Effect.fail(
        invalid(
          `${action}: \`${name}\` must name a file or folder inside root, relative to it; "${path}" names root itself.`,
        ),
      )
    : Effect.succeed(relative);
};

/** A computer's folders and latest events, as it reports them now; none when it does not answer. */
const liveView = Effect.fn("FwaiSyncControl.liveView")(
  function* (
    hub: FwaiSyncManageHub.FwaiSyncManageHub["Service"],
    computer: FwaiLocalDeviceRef,
    bindingId: string | undefined,
  ) {
    const listed = yield* hub.run(computer.deviceId, { type: "list" }, CLOUD_READ_TIMEOUT);
    if (listed.type !== "snapshot") return Option.none();
    const folders = listed.snapshot.bindings.filter(
      (view) => bindingId === undefined || view.binding.id === bindingId,
    );
    if (folders.length === 0) return Option.some({ ...computer, folders, events: [] });
    const events = yield* hub.run(
      computer.deviceId,
      bindingId === undefined ? { type: "listEvents" } : { type: "listEvents", bindingId },
      CLOUD_READ_TIMEOUT,
    );
    return Option.some({
      ...computer,
      folders,
      events: events.type === "events" ? latestEvents(events.events) : [],
    });
  },
  Effect.catch((error) =>
    Effect.logInfo("a computer did not report its sync", { error }).pipe(Effect.as(Option.none())),
  ),
);

const cloudStatus = Effect.fn("FwaiSyncControl.cloudStatus")(function* (
  caller: SyncCaller,
  input: FwaiSyncStatusToolInput,
) {
  const hub = yield* FwaiSyncManageHub.FwaiSyncManageHub;
  const barrier = yield* FwaiSyncBarrier.FwaiSyncBarrier;
  const center = yield* FwaiNotificationCenter.FwaiNotificationCenter;
  const live = (yield* Effect.forEach(
    yield* hub.computers,
    (computer) => liveView(hub, computer, input.bindingId),
    { concurrency: "unbounded" },
  )).flatMap((view) => (Option.isSome(view) ? [view.value] : []));
  const answered = new Set<string>(live.map((computer) => computer.deviceId));
  const folders = (yield* barrier.list).filter(
    (folder) =>
      (input.bindingId === undefined || folder.bindingId === input.bindingId) &&
      (folder.deviceId === undefined || !answered.has(folder.deviceId)),
  );
  const snapshot = yield* center.snapshot(caller);
  const notices = snapshot.items.filter(
    (entry) => !answered.has(entry.deviceId) && isSyncNotice(entry, input.bindingId),
  );
  return {
    here: "cloud",
    computers: snapshot.computers,
    // A computer without the folder asked about is left out, though it answered.
    live: live.filter((computer) => input.bindingId === undefined || computer.folders.length > 0),
    folders,
    // Newest first: every action waiting, then the latest settled events.
    notices: [
      ...notices.filter((entry) => entry.kind === "action"),
      ...notices.filter((entry) => entry.kind === "info").slice(0, EVENT_LIMIT),
    ],
  } satisfies FwaiSyncStatusToolResult;
});

/** Which folders sync, how each is doing, and what happened lately. */
export const status = Effect.fn("FwaiSyncControl.status")(function* (
  caller: SyncCaller,
  input: FwaiSyncStatusToolInput,
) {
  if (yield* isCloudEnvironment.pipe(Effect.orDie)) return yield* cloudStatus(caller, input);
  const sync = yield* FwaiLocalSync.FwaiLocalSync;
  const snapshot = yield* sync.snapshot;
  const events = snapshot.availability.available ? yield* sync.listEvents(input.bindingId) : [];
  return {
    here: "computer",
    availability: snapshot.availability,
    accountEnvironmentId: snapshot.accountEnvironmentId,
    folders: snapshot.bindings
      .filter((view) => input.bindingId === undefined || view.binding.id === input.bindingId)
      .map(trimmedView),
    events: latestEvents(events),
  } satisfies FwaiSyncStatusToolResult;
});

/** The local sync command for an action on one folder, as the desktop UI sends it. */
const folderCommand = (
  input: FwaiSyncManageToolInput,
  bindingId: string,
): FwaiLocalSyncCommand | OrchestratorMcpFailure => {
  switch (input.action) {
    case "remove":
      return { type: "remove", bindingId };
    case "pause":
      return { type: "pause", bindingId };
    case "resume":
      return { type: "resume", bindingId };
    case "flush":
      return { type: "flush", bindingId };
    case "set_upload_limit":
      return input.bytesPerSecond === undefined
        ? missing("bytesPerSecond", input.action)
        : { type: "setUploadLimit", bindingId, bytesPerSecond: input.bytesPerSecond };
    case "restore_conflict_copy":
      return input.eventId === undefined
        ? missing("eventId", input.action)
        : { type: "restoreConflictCopy", bindingId, eventId: input.eventId };
    case "confirm_deletions":
      return { type: "confirmDeletions", bindingId };
    case "discard_deletions":
      return { type: "discardDeletions", bindingId };
    case "set_deletion_guard":
      return input.guard === undefined
        ? missing("guard", input.action)
        : { type: "setDeletionGuard", bindingId, guard: input.guard };
    case "create":
      return invalid("create takes no bindingId.");
  }
};

/** A folder as it is after an operation, read through `run`. */
const folderNow = Effect.fn("FwaiSyncControl.folderNow")(function* (run: Run, bindingId: string) {
  const listed = yield* run({ type: "list" });
  const view =
    listed.type === "snapshot"
      ? listed.snapshot.bindings.find((entry) => entry.binding.id === bindingId)
      : undefined;
  if (view === undefined) return yield* syncError("That folder no longer syncs.");
  return { folder: trimmedView(view) } satisfies FwaiSyncManageToolResult;
});

/** `create`, through `run` on the computer that will hold the folder. */
const createWith = Effect.fn("FwaiSyncControl.createWith")(function* (
  run: Run,
  input: FwaiSyncManageToolInput,
  environmentId: EnvironmentId,
) {
  const result = yield* run({
    type: "create",
    input: {
      localPath: yield* required(input.localPath, "localPath", input.action),
      remotePath: yield* required(input.remotePath, "remotePath", input.action),
      environmentId,
      ...(input.remoteProjectId === undefined ? {} : { remoteProjectId: input.remoteProjectId }),
      ...(input.ignores === undefined ? {} : { ignores: input.ignores }),
      ...(input.bytesPerSecond === undefined
        ? {}
        : { uploadLimitBytesPerSecond: input.bytesPerSecond }),
    },
  });
  if (result.type !== "binding") return yield* invalid("Sync did not create the folder.");
  return { folder: trimmedView(result.view) } satisfies FwaiSyncManageToolResult;
});

/** Any other action on one folder, through `run` on the computer holding it. */
const actWith = Effect.fn("FwaiSyncControl.actWith")(function* (
  run: Run,
  input: FwaiSyncManageToolInput,
  bindingId: string,
) {
  const command = folderCommand(input, bindingId);
  if (isFailure(command)) return yield* command;
  const result = yield* run(command);
  if (command.type === "remove") {
    return { removed: bindingId } satisfies FwaiSyncManageToolResult;
  }
  if (command.type === "flush") {
    if (result.type !== "flush") return yield* invalid("Sync did not flush the folder.");
    return { flush: trimmedFlush(result.result) } satisfies FwaiSyncManageToolResult;
  }
  return yield* folderNow(run, bindingId);
});

/** The connected computer that holds `bindingId`, asking each one. */
const holderOf = Effect.fn("FwaiSyncControl.holderOf")(function* (
  hub: FwaiSyncManageHub.FwaiSyncManageHub["Service"],
  bindingId: string,
) {
  const found = yield* Effect.forEach(
    yield* hub.computers,
    (computer) =>
      hub.run(computer.deviceId, { type: "list" }, CLOUD_READ_TIMEOUT).pipe(
        Effect.map((listed) =>
          listed.type === "snapshot" &&
          listed.snapshot.bindings.some((view) => view.binding.id === bindingId)
            ? Option.some(computer)
            : Option.none<FwaiLocalDeviceRef>(),
        ),
        Effect.orElseSucceed(() => Option.none<FwaiLocalDeviceRef>()),
      ),
    { concurrency: "unbounded" },
  );
  return Option.firstSomeOf(found);
});

/** The computer to add a folder on: the one named, or the only one connected. */
const computerForCreate = Effect.fn("FwaiSyncControl.computerForCreate")(function* (
  caller: SyncCaller,
  deviceId: FwaiLocalDeviceId | undefined,
) {
  const hub = yield* FwaiSyncManageHub.FwaiSyncManageHub;
  const connected = yield* hub.computers;
  const named = connected.find((computer) => computer.deviceId === deviceId);
  if (named !== undefined) return named;
  if (deviceId === undefined && connected.length === 1) return connected[0]!;
  if (deviceId === undefined && connected.length > 1) {
    const choices = connected.map((computer) => `${computer.name} (${computer.deviceId})`);
    return yield* invalid(
      `Several computers are connected; pass deviceId for one of: ${choices.join(", ")}.`,
    );
  }
  // Not connected here: an older fwai keeps only its other channels open.
  const center = yield* FwaiNotificationCenter.FwaiNotificationCenter;
  const known = (yield* center.snapshot(caller)).computers.filter(
    (computer) => deviceId === undefined || computer.deviceId === deviceId,
  );
  const older = known.find((computer) => computer.online);
  if (older !== undefined) return yield* syncError(outdated(older.name));
  if (deviceId !== undefined) return yield* syncError(offline(known[0]?.name ?? "That computer"));
  return yield* syncError(
    "No computer is connected to this cloud environment. Open fwai on the user's computer first.",
  );
});

/** For a computer on an older fwai: flush down the barrier's channel. */
const flushThroughBarrier = Effect.fn("FwaiSyncControl.flushThroughBarrier")(function* (
  bindingId: string,
) {
  const barrier = yield* FwaiSyncBarrier.FwaiSyncBarrier;
  const folder = (yield* barrier.list).find((entry) => entry.bindingId === bindingId);
  if (folder === undefined) {
    return yield* syncError("No computer syncs that folder with this environment.");
  }
  const flushed = yield* barrier.flush({
    path: folder.remotePath,
    timeout: CLOUD_FLUSH_TIMEOUT,
    ...(folder.deviceId === undefined ? {} : { deviceId: folder.deviceId }),
  });
  return {
    flushed: flushed.filter((entry) => entry.bindingId === bindingId).map(trimmedBarrierFlush),
  } satisfies FwaiSyncManageToolResult;
});

/** For a computer on an older fwai: held deletions down the notification center's channel. */
const decideThroughNotifications = Effect.fn("FwaiSyncControl.decideThroughNotifications")(
  function* (
    caller: SyncCaller,
    action: "confirmDeletions" | "discardDeletions",
    bindingId: string,
  ) {
    const center = yield* FwaiNotificationCenter.FwaiNotificationCenter;
    const snapshot = yield* center.snapshot(caller);
    const held = snapshot.items.find(
      (entry) =>
        entry.kind === "action" &&
        entry.subject.type === "sync-deletions-held" &&
        entry.subject.bindingId === bindingId,
    );
    if (held === undefined) {
      return yield* syncError("No deletions are held for that folder.");
    }
    yield* center.act(caller, { deviceId: held.deviceId, id: held.id, action });
    const computer = snapshot.computers.find((entry) => entry.deviceId === held.deviceId);
    return { doneOn: computer?.name ?? "the user's computer" } satisfies FwaiSyncManageToolResult;
  },
);

/** Why a folder no connected computer holds cannot be changed from here. */
const unreachable = Effect.fn("FwaiSyncControl.unreachable")(function* (
  caller: SyncCaller,
  bindingId: string,
) {
  const barrier = yield* FwaiSyncBarrier.FwaiSyncBarrier;
  const center = yield* FwaiNotificationCenter.FwaiNotificationCenter;
  const folder = (yield* barrier.list).find((entry) => entry.bindingId === bindingId);
  if (folder === undefined) {
    return yield* syncError("No computer syncs that folder with this environment.");
  }
  const computer = (yield* center.snapshot(caller)).computers.find(
    (entry) => entry.deviceId === folder.deviceId,
  );
  return yield* syncError(
    computer?.online === true || (computer === undefined && folder.online)
      ? outdated(computer?.name ?? "The computer holding that folder")
      : offline(computer?.name),
  );
});

/** In a cloud environment: the action, carried out on the computer holding the folder. */
const manageInCloud = Effect.fn("FwaiSyncControl.manageInCloud")(function* (
  caller: SyncCaller,
  input: FwaiSyncManageToolInput,
) {
  const hub = yield* FwaiSyncManageHub.FwaiSyncManageHub;
  const on =
    (deviceId: FwaiLocalDeviceId): Run =>
    (command) =>
      hub.run(deviceId, command);
  if (input.action === "create") {
    const computer = yield* computerForCreate(caller, input.deviceId);
    // The computer adds the folder for this environment whatever is sent.
    return yield* createWith(on(computer.deviceId), input, caller.environmentId);
  }
  const bindingId = yield* required(input.bindingId, "bindingId", input.action);
  const holder = yield* holderOf(hub, bindingId);
  if (Option.isSome(holder)) return yield* actWith(on(holder.value.deviceId), input, bindingId);
  switch (input.action) {
    case "flush":
      return yield* flushThroughBarrier(bindingId);
    case "confirm_deletions":
      return yield* decideThroughNotifications(caller, "confirmDeletions", bindingId);
    case "discard_deletions":
      return yield* decideThroughNotifications(caller, "discardDeletions", bindingId);
    default:
      return yield* unreachable(caller, bindingId);
  }
});

/** One of the user's own sync operations, as the sync settings and notifications offer it. */
export const manage = Effect.fn("FwaiSyncControl.manage")(function* (
  caller: SyncCaller,
  input: FwaiSyncManageToolInput,
) {
  if (yield* isCloudEnvironment.pipe(Effect.orDie)) return yield* manageInCloud(caller, input);
  const sync = yield* FwaiLocalSync.FwaiLocalSync;
  if (input.action === "create") {
    const environmentId =
      input.environmentId ?? (yield* sync.snapshot).accountEnvironmentId ?? undefined;
    return yield* createWith(
      sync.command,
      input,
      yield* required(environmentId, "environmentId", input.action),
    );
  }
  const bindingId = yield* required(input.bindingId, "bindingId", input.action);
  return yield* actWith(sync.command, input, bindingId);
});

const page = <A>(items: ReadonlyArray<A>, limit: number | undefined) => {
  const size = limit ?? DEFAULT_PAGE;
  return { items: items.slice(0, size), more: items.length > size };
};

/** The cloud environment's history of synced workspace folders. */
export const snapshots = Effect.fn("FwaiSyncControl.snapshots")(function* (
  input: FwaiSyncSnapshotsToolInput,
) {
  const history = yield* FwaiSyncSnapshots.FwaiSyncSnapshots;
  switch (input.action) {
    case "list": {
      const { items, more } = page(yield* history.list(input.root), input.limit);
      return { snapshots: items, more } satisfies FwaiSyncSnapshotsToolResult;
    }
    case "file_versions": {
      const root = yield* required(input.root, "root", input.action);
      const path = yield* relativePath(
        yield* required(input.path, "path", input.action),
        "path",
        input.action,
      );
      const { items, more } = page(yield* history.fileVersions(root, path), input.limit);
      return { versions: items, more } satisfies FwaiSyncSnapshotsToolResult;
    }
    case "create": {
      const root = yield* required(input.root, "root", input.action);
      return {
        snapshot: yield* history.create(root, "manual"),
      } satisfies FwaiSyncSnapshotsToolResult;
    }
    case "restore": {
      const snapshotId = yield* required(input.snapshotId, "snapshotId", input.action);
      if (input.paths !== undefined && input.paths.length === 0) {
        return yield* invalid(
          "restore: `paths` is empty. Omit `paths` to restore the whole folder, or name files or folders relative to root.",
        );
      }
      const paths =
        input.paths === undefined
          ? undefined
          : yield* Effect.forEach(input.paths, (path) => relativePath(path, "paths", input.action));
      return {
        restored: yield* history.restore(snapshotId, paths),
      } satisfies FwaiSyncSnapshotsToolResult;
    }
  }
});
