// fwai: the notification center of a cloud environment (dobig/fwai_code#473). Each computer's local
// server keeps a `fwai.notifications.serve` stream open over its cloud link and reports its items;
// the owner's clients read every computer's items here and act on them through the same stream.
import {
  FWAI_NOTIFICATION_BASE_SUBJECTS,
  FWAI_NOTIFICATION_CLOUD_DEVICE_ID,
  type FwaiNotificationSubscribeInput,
  type AuthAccountPrincipal,
  type AuthSessionId,
  type FwaiLocalDeviceId,
  type FwaiLocalDeviceRef,
  type FwaiNotificationActInput,
  type FwaiNotificationAnswer,
  type FwaiNotificationCenterSnapshot,
  type FwaiNotificationDeviceReport,
  type FwaiNotificationItem,
  type FwaiNotificationRefsInput,
  FwaiNotificationRpcError,
  type FwaiNotificationServeInput,
  type FwaiNotificationServerMessage,
} from "@t3tools/contracts";
import type * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import * as SecureRandom from "effect/crypto/SecureRandom";

import { isCollaboratorPrincipal } from "../../threadShare/ThreadAccessPolicy.ts";
import { isCloudEnvironment } from "../localExec/LocalExecService.ts";
import * as Store from "./notificationStore.ts";

/** Confirming or bringing back a batch can move many files before the computer answers. */
const ACT_TIMEOUT = Duration.minutes(2);

export interface NotificationCaller {
  readonly principal?: AuthAccountPrincipal | undefined;
  readonly sessionId: AuthSessionId;
}

/** An action item a computer reported that was not there before: where a push would hook in. */
export interface NewActionItem {
  readonly computer: FwaiLocalDeviceRef;
  readonly item: FwaiNotificationItem;
}

export class FwaiNotificationCenter extends Context.Service<
  FwaiNotificationCenter,
  {
    readonly serve: (
      caller: NotificationCaller,
      input: FwaiNotificationServeInput,
    ) => Stream.Stream<FwaiNotificationServerMessage, FwaiNotificationRpcError>;
    readonly report: (
      caller: NotificationCaller,
      report: FwaiNotificationDeviceReport,
    ) => Effect.Effect<void, FwaiNotificationRpcError>;
    readonly answer: (
      caller: NotificationCaller,
      answer: FwaiNotificationAnswer,
    ) => Effect.Effect<void, FwaiNotificationRpcError>;
    readonly snapshot: (
      caller: NotificationCaller,
    ) => Effect.Effect<FwaiNotificationCenterSnapshot, FwaiNotificationRpcError>;
    /**
     * `snapshot` now, then again on every change, with only the subjects the subscriber reads
     * (the base ones unless it lists more).
     */
    readonly subscribe: (
      caller: NotificationCaller,
      input?: FwaiNotificationSubscribeInput,
    ) => Stream.Stream<FwaiNotificationCenterSnapshot, FwaiNotificationRpcError>;
    readonly markRead: (
      caller: NotificationCaller,
      input: FwaiNotificationRefsInput,
    ) => Effect.Effect<void, FwaiNotificationRpcError>;
    readonly clear: (
      caller: NotificationCaller,
      input: FwaiNotificationRefsInput,
    ) => Effect.Effect<void, FwaiNotificationRpcError>;
    /** Forwards an action to the item's computer and waits for it to answer. */
    readonly act: (
      caller: NotificationCaller,
      input: FwaiNotificationActInput,
    ) => Effect.Effect<void, FwaiNotificationRpcError>;
    /** Seam for push notifications: each new action item, as it arrives. */
    readonly newActionItems: Stream.Stream<NewActionItem>;
    /**
     * Adds an info item about the cloud environment itself, once per id; nothing outside a
     * cloud environment. Whether the item is kept (added now or before). Mobile system push for
     * these can hook in here later.
     */
    readonly addOwnInfo: (item: FwaiNotificationItem) => Effect.Effect<boolean>;
  }
>()("t3/fwai/notifications/FwaiNotificationCenter") {}

interface Connection {
  readonly sessionId: string;
  device: FwaiLocalDeviceRef;
  readonly messages: Queue.Queue<FwaiNotificationServerMessage, Cause.Done>;
}

interface Pending {
  readonly connection: Connection;
  readonly answer: Deferred.Deferred<string | null, FwaiNotificationRpcError>;
}

const rpcError = (code: FwaiNotificationRpcError["code"], message: string) =>
  new FwaiNotificationRpcError({ code, message });

const storeFailed = (message: string) => (cause: unknown) =>
  Effect.logWarning("notification center store failed", { cause }).pipe(
    Effect.andThen(Effect.fail(rpcError("unavailable", message))),
  );

const ownerOnly = (caller: NotificationCaller) =>
  isCollaboratorPrincipal(caller.principal)
    ? Effect.fail(rpcError("not_owner", "Only the environment's owner sees its notifications."))
    : Effect.void;

export const make = Effect.fn("FwaiNotificationCenter.make")(function* (options: {
  readonly cloud: boolean;
}) {
  const sql = yield* SqlClient.SqlClient;
  const random = yield* SecureRandom.SecureRandom;
  const connections = new Map<FwaiLocalDeviceId, Connection>();
  const pending = new Map<string, Pending>();
  const changed = yield* PubSub.sliding<void>(1);
  const added = yield* PubSub.unbounded<NewActionItem>();
  const notify = PubSub.publish(changed, undefined).pipe(Effect.asVoid);
  const nowIso = Effect.map(DateTime.now, DateTime.formatIso);
  const notCloud = rpcError("unavailable", "Notifications are kept in the cloud environment.");

  const release = Effect.fn("FwaiNotificationCenter.release")(function* (connection: Connection) {
    for (const [requestId, entry] of pending) {
      if (entry.connection !== connection) continue;
      pending.delete(requestId);
      yield* Deferred.fail(
        entry.answer,
        rpcError("offline", `${connection.device.name} went offline before it answered.`),
      );
    }
    yield* Queue.end(connection.messages);
    if (connections.get(connection.device.deviceId) !== connection) return;
    connections.delete(connection.device.deviceId);
    yield* notify;
  });

  const serve: FwaiNotificationCenter["Service"]["serve"] = (caller, input) =>
    Stream.unwrap(
      Effect.gen(function* () {
        if (!options.cloud) return yield* notCloud;
        yield* ownerOnly(caller);
        yield* Store.upsertComputer(sql, input.device, yield* nowIso).pipe(
          Effect.catch(storeFailed("This computer could not be registered.")),
        );
        const connection: Connection = {
          sessionId: caller.sessionId,
          device: input.device,
          messages: yield* Queue.unbounded<FwaiNotificationServerMessage, Cause.Done>(),
        };
        // A new link from the same computer replaces one that has not timed out yet.
        const previous = connections.get(input.device.deviceId);
        connections.set(input.device.deviceId, connection);
        if (previous !== undefined) yield* release(previous);
        yield* Effect.addFinalizer(() => release(connection));
        yield* Queue.offer(connection.messages, { type: "ready" });
        yield* notify;
        return Stream.fromQueue(connection.messages);
      }),
    );

  const servedBy = (caller: NotificationCaller) =>
    [...connections.values()].find((connection) => connection.sessionId === caller.sessionId);

  const report: FwaiNotificationCenter["Service"]["report"] = Effect.fn(
    "FwaiNotificationCenter.report",
  )(function* (caller, input) {
    const connection = servedBy(caller);
    if (connection === undefined) {
      return yield* rpcError("not_found", "This session serves no computer.");
    }
    if (input.name !== undefined) connection.device = { ...connection.device, name: input.name };
    const now = yield* Clock.currentTimeMillis;
    const fresh = yield* Store.applyReport(sql, connection.device.deviceId, input, now).pipe(
      Effect.catch(storeFailed("This computer's notifications could not be saved.")),
    );
    for (const item of fresh) {
      yield* PubSub.publish(added, { computer: connection.device, item });
    }
    yield* notify;
  });

  const answer: FwaiNotificationCenter["Service"]["answer"] = Effect.fn(
    "FwaiNotificationCenter.answer",
  )(function* (caller, input) {
    const entry = pending.get(input.requestId);
    // Late answers and other sessions' are dropped.
    if (entry === undefined || entry.connection.sessionId !== caller.sessionId) return;
    pending.delete(input.requestId);
    yield* Deferred.succeed(entry.answer, input.error);
  });

  const snapshotNow = Effect.gen(function* () {
    if (!options.cloud) return { cloud: false, computers: [], items: [] };
    const computers = yield* Store.listComputers(sql);
    const items = yield* Store.listItems(sql);
    return {
      cloud: true,
      computers: computers.map(({ device, syncing, lastReportAt }) => {
        const live = connections.get(device.deviceId);
        return {
          ...(live?.device ?? device),
          online: live !== undefined,
          syncing,
          lastSeenAt: lastReportAt,
        };
      }),
      items: items.map(({ deviceId, item, read }) => ({ ...item, deviceId, read })),
    } satisfies FwaiNotificationCenterSnapshot;
  }).pipe(Effect.catch(storeFailed("The notifications could not be read.")));

  const snapshot: FwaiNotificationCenter["Service"]["snapshot"] = (caller) =>
    ownerOnly(caller).pipe(Effect.andThen(snapshotNow));

  const subscribe: FwaiNotificationCenter["Service"]["subscribe"] = (caller, input) =>
    Stream.unwrap(
      Effect.gen(function* () {
        yield* ownerOnly(caller);
        const readable = new Set<string>([
          ...FWAI_NOTIFICATION_BASE_SUBJECTS,
          ...(input?.subjects ?? []),
        ]);
        const forSubscriber = Effect.map(snapshotNow, (snapshot) => ({
          ...snapshot,
          items: snapshot.items.filter((item) => readable.has(item.subject.type)),
        }));
        const subscription = yield* PubSub.subscribe(changed);
        return Stream.concat(
          Stream.fromEffect(forSubscriber),
          Stream.fromSubscription(subscription).pipe(Stream.mapEffect(() => forSubscriber)),
        );
      }),
    );

  const marking =
    (write: typeof Store.markRead, message: string) =>
    (caller: NotificationCaller, input: FwaiNotificationRefsInput) =>
      Effect.gen(function* () {
        if (!options.cloud) return yield* notCloud;
        yield* ownerOnly(caller);
        if (input.items.length === 0) return;
        yield* write(sql, input.items, yield* nowIso).pipe(Effect.catch(storeFailed(message)));
        yield* notify;
      });

  const act: FwaiNotificationCenter["Service"]["act"] = Effect.fn("FwaiNotificationCenter.act")(
    function* (caller, input) {
      if (!options.cloud) return yield* notCloud;
      yield* ownerOnly(caller);
      const found = yield* Store.findItem(sql, input).pipe(
        Effect.catch(storeFailed("The notification could not be read.")),
      );
      if (
        Option.isNone(found) ||
        found.value.item.kind !== "action" ||
        found.value.item.subject.type !== "sync-deletions-held"
      ) {
        return yield* rpcError("not_found", "This notification has nothing left to do.");
      }
      const connection = connections.get(input.deviceId);
      if (connection === undefined) {
        const computers = yield* Store.listComputers(sql).pipe(Effect.orElseSucceed(() => []));
        const name = computers.find((entry) => entry.device.deviceId === input.deviceId)?.device
          .name;
        return yield* rpcError(
          "offline",
          `${name ?? "The computer"} is offline. Open fwai on it, or try again when it is online.`,
        );
      }
      const requestId = yield* random.uuidV4();
      const entry: Pending = {
        connection,
        answer: yield* Deferred.make<string | null, FwaiNotificationRpcError>(),
      };
      pending.set(requestId, entry);
      yield* Queue.offer(connection.messages, {
        type: "act",
        requestId,
        action: input.action,
        bindingId: found.value.item.subject.bindingId,
      });
      const failure = yield* Deferred.await(entry.answer).pipe(
        Effect.timeoutOrElse({
          duration: ACT_TIMEOUT,
          orElse: () =>
            Effect.fail(rpcError("timeout", `${connection.device.name} did not answer in time.`)),
        }),
        Effect.ensuring(Effect.sync(() => pending.delete(requestId))),
      );
      if (failure !== null) return yield* rpcError("failed", failure);
    },
  );

  const addOwnInfo: FwaiNotificationCenter["Service"]["addOwnInfo"] = Effect.fn(
    "FwaiNotificationCenter.addOwnInfo",
  )(
    function* (item) {
      if (!options.cloud) return false;
      const now = yield* Clock.currentTimeMillis;
      const added = yield* Store.addOwnInfo(sql, FWAI_NOTIFICATION_CLOUD_DEVICE_ID, item, now);
      if (added) yield* notify;
      return true;
    },
    Effect.catch((cause) =>
      Effect.logWarning("notification center store failed", { cause }).pipe(Effect.as(false)),
    ),
  );

  return FwaiNotificationCenter.of({
    serve,
    report,
    answer,
    snapshot,
    subscribe,
    markRead: marking(Store.markRead, "The notifications could not be marked read."),
    clear: marking(Store.clear, "The notifications could not be cleared."),
    act,
    newActionItems: Stream.fromPubSub(added),
    addOwnInfo,
  });
});

export const layer = Layer.effect(
  FwaiNotificationCenter,
  Effect.gen(function* () {
    return yield* make({ cloud: yield* isCloudEnvironment.pipe(Effect.orDie) });
  }),
);
