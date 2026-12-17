// fwai: a desktop's local server reports its notification center items to the account's cloud
// environment over its cloud link, and carries out the actions the owner takes there from any
// device (dobig/fwai_code#473). The desktop's own system notification and tray stay in holdNotice.ts.
import {
  type EnvironmentId,
  FWAI_NOTIFICATION_INFO_LIMIT,
  FWAI_NOTIFICATION_WS_METHODS as M,
  type FwaiLocalSyncSnapshot,
  type FwaiLocalSyncUpdate,
  type FwaiNotificationAction,
  type FwaiNotificationDeviceReport,
  type FwaiNotificationServerMessage,
  type FwaiSyncBindingView,
  type FwaiSyncEvent,
  type FwaiSyncRpcError,
  fwaiNotificationItems,
} from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";

import type * as FwaiLocalDevice from "../localDevice/FwaiLocalDevice.ts";

/** Changes come in bursts (a sync cycle's statuses); one report covers them. */
const REPORT_DEBOUNCE = Duration.seconds(1);
/** A refused or broken channel (an older cloud environment) is opened again after this. */
const CHANNEL_RETRY = Schedule.spaced(Duration.minutes(1));

/** What the reporter needs of cloud sync on this computer. */
export interface ReporterSync {
  readonly snapshot: Effect.Effect<FwaiLocalSyncSnapshot>;
  readonly updates: Stream.Stream<FwaiLocalSyncUpdate>;
  readonly listEvents: () => Effect.Effect<ReadonlyArray<FwaiSyncEvent>, FwaiSyncRpcError>;
  readonly confirmDeletions: (bindingId: string) => Effect.Effect<void, FwaiSyncRpcError>;
  readonly discardDeletions: (bindingId: string) => Effect.Effect<void, FwaiSyncRpcError>;
}

/** This computer's items for one cloud environment: only the folders synced with it. */
export function deviceReport(input: {
  readonly environmentId: EnvironmentId;
  readonly views: ReadonlyArray<FwaiSyncBindingView>;
  readonly events: ReadonlyArray<FwaiSyncEvent>;
  readonly name: string | undefined;
}): FwaiNotificationDeviceReport {
  const views = input.views.filter((view) => view.binding.environmentId === input.environmentId);
  const items = fwaiNotificationItems({ sync: { views, events: input.events } });
  return {
    ...(input.name === undefined ? {} : { name: input.name }),
    syncing: views.length > 0,
    actions: items.filter((item) => item.kind === "action"),
    info: items
      .filter((item) => item.kind === "info")
      .toSorted((left, right) => right.at.localeCompare(left.at))
      .slice(0, FWAI_NOTIFICATION_INFO_LIMIT),
  };
}

/** Runs one action the cloud forwarded; the error text, or null when it was done. */
export const runAction = Effect.fn("FwaiNotificationReporter.runAction")(function* (
  sync: ReporterSync,
  environmentId: EnvironmentId,
  action: FwaiNotificationAction,
  bindingId: string,
) {
  const { bindings } = yield* sync.snapshot;
  if (
    !bindings.some(
      (view) => view.binding.id === bindingId && view.binding.environmentId === environmentId,
    )
  ) {
    return "This folder no longer syncs with this cloud environment.";
  }
  const run = action === "confirmDeletions" ? sync.confirmDeletions : sync.discardDeletions;
  return yield* run(bindingId).pipe(
    Effect.as(null),
    Effect.catch((error) => Effect.succeed(error.message)),
  );
});

/** Keeps a notification channel open on each live link, until the server stops. */
export const reportNotificationsToCloud = Effect.fn("FwaiNotificationReporter.report")(function* (
  device: FwaiLocalDevice.FwaiLocalDevice["Service"],
  sync: ReporterSync,
) {
  const nameNow = device.state.pipe(
    Effect.map((state) => state.device.name),
    Effect.orElseSucceed(() => undefined),
  );
  const reportNow = Effect.fn("FwaiNotificationReporter.reportNow")(function* (
    environmentId: EnvironmentId,
  ) {
    const snapshot = yield* sync.snapshot;
    const events = snapshot.availability.available
      ? yield* sync.listEvents().pipe(Effect.orElseSucceed(() => []))
      : [];
    return deviceReport({ environmentId, views: snapshot.bindings, events, name: yield* nameNow });
  });
  // Sync changes, and a renamed computer.
  const triggers = Stream.merge(
    sync.updates.pipe(Stream.map(() => undefined)),
    device.changes.pipe(
      Stream.map((state) => state.device.name),
      Stream.changes,
      Stream.map(() => undefined),
      Stream.catch(() => Stream.empty),
    ),
  );

  const channel = Effect.fn("FwaiNotificationReporter.channel")(function* (
    link: FwaiLocalDevice.FwaiCloudLinkHandle,
  ) {
    const state = yield* device.state;
    const ready = yield* Deferred.make<void>();
    const handle = (message: FwaiNotificationServerMessage) =>
      message.type === "ready"
        ? Deferred.succeed(ready, undefined).pipe(Effect.asVoid)
        : runAction(sync, link.environmentId, message.action, message.bindingId).pipe(
            Effect.flatMap((error) =>
              link.client[M.notificationsAnswer]({ requestId: message.requestId, error }),
            ),
            Effect.catchCause((cause) =>
              Effect.logWarning("could not answer a notification action", { cause }),
            ),
            Effect.forkDetach,
            Effect.asVoid,
          );
    const messages = link.client[M.notificationsServe]({
      device: {
        deviceId: state.device.deviceId,
        name: state.device.name,
        ...(state.device.environmentId === undefined
          ? {}
          : { environmentId: state.device.environmentId }),
      },
    }).pipe(Stream.mapEffect(handle), Stream.drain);
    // The whole state goes up once the cloud is ready (a backfill after every reconnect), then
    // again whenever it changes; the cloud adds info items once each.
    const reports = Stream.fromEffect(Deferred.await(ready)).pipe(
      Stream.flatMap(() =>
        Stream.concat(Stream.succeed(undefined), triggers.pipe(Stream.debounce(REPORT_DEBOUNCE))),
      ),
      Stream.mapEffect(() => reportNow(link.environmentId)),
      Stream.changesWith((left, right) => JSON.stringify(left) === JSON.stringify(right)),
      Stream.mapEffect((report) => link.client[M.notificationsReport](report)),
      Stream.drain,
    );
    yield* Stream.merge(messages, reports, { haltStrategy: "left" }).pipe(Stream.runDrain);
    // The cloud ended the stream (a restart): open it again.
    return yield* Effect.fail("closed");
  });

  yield* device.links.pipe(
    Stream.switchMap((link) =>
      link === null
        ? Stream.empty
        : Stream.fromEffect(channel(link)).pipe(
            Stream.tapError((cause) => Effect.logDebug("notification channel closed", { cause })),
            Stream.retry(CHANNEL_RETRY),
            Stream.catchCause(() => Stream.empty),
          ),
    ),
    Stream.runDrain,
    Effect.forkScoped,
  );
});
