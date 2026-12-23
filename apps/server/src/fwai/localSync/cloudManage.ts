// fwai: a computer's local server carries out the sync commands an agent in its cloud environment
// sends (dobig/fwai_code#641), over `fwai.sync.serveManage`, on the folders it syncs with that
// environment only. An older cloud environment refuses the stream; it is opened again later.
import {
  type EnvironmentId,
  FwaiLocalSyncCommand,
  type FwaiLocalSyncCommandResult,
  type FwaiLocalSyncSnapshot,
  FWAI_SYNC_MANAGE_WS_METHODS as M,
  type FwaiSyncManageAnswer,
  type FwaiSyncManageServeInput,
  type FwaiSyncManageServerMessage,
  FwaiSyncRpcError,
} from "@t3tools/contracts";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import type * as FwaiLocalDevice from "../localDevice/FwaiLocalDevice.ts";
import { latestEvents, trimmedFlush, trimmedView } from "../sync/syncToolLimits.ts";

/** A refused or broken channel (an older cloud environment) is opened again after this. */
const CHANNEL_RETRY = Schedule.spaced(Duration.minutes(1));

/** What the channel needs of cloud sync on this computer. */
export interface ManagedSync {
  readonly snapshot: Effect.Effect<FwaiLocalSyncSnapshot>;
  readonly command: (
    command: FwaiLocalSyncCommand,
  ) => Effect.Effect<FwaiLocalSyncCommandResult, FwaiSyncRpcError>;
}

/** The link's two methods; tests stand the cloud's own service in for them. */
export interface ManageLink {
  readonly environmentId: EnvironmentId;
  readonly serve: (
    input: FwaiSyncManageServeInput,
  ) => Stream.Stream<FwaiSyncManageServerMessage, FwaiSyncRpcError>;
  readonly answer: (answer: FwaiSyncManageAnswer) => Effect.Effect<void, FwaiSyncRpcError>;
}

const decodeCommand = Schema.decodeUnknownEffect(FwaiLocalSyncCommand);

const refused = (message: string) => new FwaiSyncRpcError({ message });
/** An older cloud environment answers `Unknown request tag`; the channel retries either way. */
const linkError = (error: { readonly message: string }) => refused(error.message);

/** Runs one command from `environmentId`'s cloud, on the folders synced with it alone. */
export const runCloudCommand = Effect.fn("FwaiLocalSyncCloudManage.run")(function* (
  sync: ManagedSync,
  environmentId: EnvironmentId,
  encoded: unknown,
) {
  const command = yield* decodeCommand(encoded).pipe(
    Effect.mapError(() =>
      refused("This computer's fwai cannot do that yet. Update fwai on this computer."),
    ),
  );
  const snapshot = yield* sync.snapshot;
  const ours = snapshot.bindings.filter((view) => view.binding.environmentId === environmentId);
  const owns = (bindingId: string) => ours.some((view) => view.binding.id === bindingId);
  switch (command.type) {
    case "list":
      return {
        type: "snapshot",
        snapshot: { ...snapshot, bindings: ours.map(trimmedView) },
      } satisfies FwaiLocalSyncCommandResult;
    case "create": {
      // A cloud environment adds folders for itself only.
      const result = yield* sync.command({
        type: "create",
        input: { ...command.input, environmentId },
      });
      return result.type === "binding" ? { ...result, view: trimmedView(result.view) } : result;
    }
    case "listEvents": {
      if (command.bindingId !== undefined && !owns(command.bindingId)) break;
      const result = yield* sync.command(command);
      if (result.type !== "events") return result;
      return {
        type: "events",
        events: latestEvents(result.events.filter((event) => owns(event.bindingId))),
      } satisfies FwaiLocalSyncCommandResult;
    }
    default: {
      if (!owns(command.bindingId)) break;
      const result = yield* sync.command(command);
      return result.type === "flush" ? { ...result, result: trimmedFlush(result.result) } : result;
    }
  }
  return yield* refused("That folder does not sync with this cloud environment.");
});

/** One channel on a link, until either end closes it. */
export const serveCloudCommands = Effect.fn("FwaiLocalSyncCloudManage.serve")(function* (
  sync: ManagedSync,
  link: ManageLink,
  device: FwaiSyncManageServeInput["device"],
) {
  const handle = (message: FwaiSyncManageServerMessage) =>
    message.type === "ready"
      ? Effect.void
      : runCloudCommand(sync, link.environmentId, message.command).pipe(
          Effect.map((result): FwaiSyncManageAnswer => ({ requestId: message.requestId, result })),
          Effect.catch((error) =>
            Effect.succeed({ requestId: message.requestId, error: error.message }),
          ),
          Effect.flatMap(link.answer),
          Effect.catchCause((cause) =>
            Effect.logWarning("could not answer a cloud sync command", { cause }),
          ),
          Effect.forkDetach,
          Effect.asVoid,
        );
  yield* link.serve({ device }).pipe(Stream.runForEach(handle));
  // The cloud ended the stream (a restart): open it again.
  return yield* refused("The cloud environment closed the channel.");
});

/** Keeps the channel open on each live link, until the server stops. */
export const manageFromCloud = Effect.fn("FwaiLocalSyncCloudManage.manageFromCloud")(function* (
  device: FwaiLocalDevice.FwaiLocalDevice["Service"],
  sync: ManagedSync,
) {
  yield* device.links.pipe(
    Stream.switchMap((link) =>
      link === null
        ? Stream.empty
        : Stream.fromEffect(
            Effect.gen(function* () {
              const state = yield* device.state;
              return yield* serveCloudCommands(
                sync,
                {
                  environmentId: link.environmentId,
                  serve: (input) =>
                    link.client[M.syncManageServe](input).pipe(Stream.mapError(linkError)),
                  answer: (answer) =>
                    link.client[M.syncManageAnswer](answer).pipe(Effect.mapError(linkError)),
                },
                {
                  deviceId: state.device.deviceId,
                  name: state.device.name,
                  ...(state.device.environmentId === undefined
                    ? {}
                    : { environmentId: state.device.environmentId }),
                },
              );
            }),
          ).pipe(
            Stream.tapError((cause) =>
              Effect.logDebug("cloud sync command channel closed", { cause }),
            ),
            Stream.retry(CHANNEL_RETRY),
            Stream.catchCause(() => Stream.empty),
          ),
    ),
    Stream.runDrain,
    Effect.forkScoped,
  );
});
