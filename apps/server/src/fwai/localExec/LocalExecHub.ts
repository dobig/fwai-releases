// fwai: the cloud end of local execution's channel. Each local server keeps a
// `fwai.localExec.serve` stream open; requests go down it, reports and status come back by RPC.
// A dropped link's running executions wait out the link grace (linkGrace.ts) for the same
// computer to connect again and name them; commands sent to it in that time wait for it too.
import {
  type AuthAccountPrincipal,
  type AuthSessionId,
  type FwaiKnownLocalDevice,
  type FwaiLocalDeviceId,
  type FwaiLocalDeviceStatus,
  type FwaiLocalDevicesSnapshot,
  type FwaiLocalExecReport,
  FwaiLocalExecRpcError,
  type FwaiLocalExecServeInput,
  type FwaiLocalExecServerMessage,
  type FwaiLocalExecutionId,
} from "@t3tools/contracts";
import type * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import { isCollaboratorPrincipal } from "../../threadShare/ThreadAccessPolicy.ts";
import { LocalExecChannel, LocalExecChannelOffline } from "./LocalExecChannel.ts";
import { DEFAULT_LINK_GRACE_MS, linkGraceMs } from "./linkGrace.ts";
import * as Store from "./localDevicesStore.ts";

/** The WebSocket session calling: a local server serving its computer, or a client listing them. */
export interface LocalExecHubCaller {
  readonly principal?: AuthAccountPrincipal | undefined;
  readonly sessionId: AuthSessionId;
}

export class LocalExecHub extends Context.Service<
  LocalExecHub,
  {
    /** Registers the caller's computer until the stream ends; carries its requests. */
    readonly serve: (
      caller: LocalExecHubCaller,
      input: FwaiLocalExecServeInput,
    ) => Stream.Stream<FwaiLocalExecServerMessage, FwaiLocalExecRpcError>;
    /** `serve` as a scoped effect: the computer is online until `Scope` closes. */
    readonly connect: (
      caller: LocalExecHubCaller,
      input: FwaiLocalExecServeInput,
    ) => Effect.Effect<
      Stream.Stream<FwaiLocalExecServerMessage>,
      FwaiLocalExecRpcError,
      Scope.Scope
    >;
    /** A report for an execution sent to the caller's computer; others' are dropped. */
    readonly report: (
      caller: LocalExecHubCaller,
      report: FwaiLocalExecReport,
    ) => Effect.Effect<void, FwaiLocalExecRpcError>;
    /** Replaces the status of the computer the caller serves; its stream stays open. */
    readonly updateStatus: (
      caller: LocalExecHubCaller,
      status: FwaiLocalDeviceStatus,
    ) => Effect.Effect<void, FwaiLocalExecRpcError>;
    /** Every computer this environment knows, online or seen before. */
    readonly devices: Effect.Effect<FwaiLocalDevicesSnapshot, FwaiLocalExecRpcError>;
    /** `devices` now, then again on every change. */
    readonly devicesChanges: Stream.Stream<FwaiLocalDevicesSnapshot, FwaiLocalExecRpcError>;
  }
>()("t3/fwai/localExec/LocalExecHub") {}

interface Connection {
  readonly sessionId: string;
  readonly deviceId: FwaiLocalDeviceId;
  info: FwaiLocalExecServeInput["device"];
  status: FwaiLocalDeviceStatus;
  readonly messages: Queue.Queue<FwaiLocalExecServerMessage, Cause.Done>;
  /** The computer keeps its commands running across a drop and names them when it is back. */
  readonly resumes: boolean;
}

interface Pending {
  /** The link the execution's reports come over; replaced when the computer re-attaches it. */
  connection: Connection;
  readonly reports: Queue.Queue<FwaiLocalExecReport, LocalExecChannelOffline | Cause.Done>;
  lastSeq: number;
  /** Sent again on the next link if the computer was away when it was asked. */
  cancelRequested: boolean;
}

const rpcError = (code: FwaiLocalExecRpcError["code"], message: string) =>
  new FwaiLocalExecRpcError({ code, message });

const storeFailed = (message: string) => (cause: unknown) =>
  Effect.logWarning("local devices could not be saved", { cause }).pipe(
    Effect.andThen(Effect.fail(rpcError("unavailable", message))),
  );

export const makeWith = Effect.fn("LocalExecHub.make")(function* (options?: {
  readonly graceMs?: number;
}) {
  const graceMs = options?.graceMs ?? DEFAULT_LINK_GRACE_MS;
  const scope = yield* Effect.scope;
  const sql = yield* SqlClient.SqlClient;
  const connections = new Map<FwaiLocalDeviceId, Connection>();
  const pending = new Map<FwaiLocalExecutionId, Pending>();
  /** Computers whose resuming link dropped, until their grace ends (epoch millis). */
  const away = new Map<FwaiLocalDeviceId, number>();
  const changed = yield* PubSub.sliding<void>(1);
  const nowIso = Effect.map(DateTime.now, DateTime.formatIso);
  const notify = PubSub.publish(changed, undefined).pipe(Effect.asVoid);

  const goOffline = (executionId: FwaiLocalExecutionId, entry: Pending) => {
    pending.delete(executionId);
    return Queue.fail(
      entry.reports,
      new LocalExecChannelOffline({ deviceId: entry.connection.deviceId }),
    );
  };

  /** Fails the execution if it is still on `connection` once the grace has passed. */
  const expireLater = (executionId: FwaiLocalExecutionId, entry: Pending, connection: Connection) =>
    Effect.sleep(Duration.millis(graceMs)).pipe(
      Effect.andThen(
        Effect.suspend(() =>
          pending.get(executionId) === entry && entry.connection === connection
            ? goOffline(executionId, entry)
            : Effect.void,
        ),
      ),
      Effect.forkIn(scope),
    );

  /**
   * Ends a connection: its stream closes and its unfinished executions go offline, at once or,
   * for a computer that resumes them, once the grace passes without it re-attaching them.
   */
  const release = Effect.fn("LocalExecHub.release")(function* (connection: Connection) {
    for (const [executionId, entry] of pending) {
      if (entry.connection !== connection) continue;
      if (connection.resumes && graceMs > 0) yield* expireLater(executionId, entry, connection);
      else yield* goOffline(executionId, entry);
    }
    yield* Queue.end(connection.messages);
    if (connections.get(connection.deviceId) !== connection) return;
    connections.delete(connection.deviceId);
    if (connection.resumes && graceMs > 0) {
      away.set(connection.deviceId, (yield* Clock.currentTimeMillis) + graceMs);
    }
    yield* Store.touchDevice(sql, connection.deviceId, yield* nowIso).pipe(
      Effect.ignoreCause({ log: true, message: "a local device's last time seen was not saved" }),
    );
    yield* notify;
  });

  const connect: LocalExecHub["Service"]["connect"] = Effect.fn("LocalExecHub.connect")(
    function* (caller, input) {
      // Scopes already keep collaborators and MCP clients out (filesystem write); this is the
      // service's own check that only the owner's sessions serve the owner's computers.
      if (isCollaboratorPrincipal(caller.principal)) {
        return yield* rpcError("not_owner", "Only the environment owner's computers serve it.");
      }
      const { status } = input;
      // The status carries the name the computer goes by now; it wins over the one it started with.
      const device =
        status.name === undefined ? input.device : { ...input.device, name: status.name };
      yield* Store.upsertDevice(sql, device, status, yield* nowIso).pipe(
        Effect.catch(storeFailed("This computer could not be registered.")),
      );
      const connection: Connection = {
        sessionId: caller.sessionId,
        deviceId: device.deviceId,
        info: device,
        status,
        messages: yield* Queue.unbounded<FwaiLocalExecServerMessage, Cause.Done>(),
        resumes: input.executions !== undefined,
      };
      // The same computer connecting again (a new link before the old one timed out) replaces it.
      const previous = connections.get(device.deviceId);
      connections.set(device.deviceId, connection);
      away.delete(device.deviceId);
      if (previous !== undefined) yield* release(previous);
      // Executions waiting from its earlier link: the ones it names carry on over this one.
      const resumed = new Set(input.executions ?? []);
      for (const [executionId, entry] of pending) {
        if (entry.connection === connection || entry.connection.deviceId !== device.deviceId) {
          continue;
        }
        if (!resumed.has(executionId)) {
          yield* goOffline(executionId, entry);
          continue;
        }
        entry.connection = connection;
        if (entry.cancelRequested) {
          yield* Queue.offer(connection.messages, { type: "cancel", executionId });
        }
      }
      // Ones this cloud no longer waits for (it gave up, or restarted) are stopped.
      for (const executionId of resumed) {
        if (pending.get(executionId)?.connection === connection) continue;
        yield* Queue.offer(connection.messages, { type: "cancel", executionId });
      }
      yield* Effect.addFinalizer(() => release(connection));
      yield* notify;
      yield* Effect.logInfo("local computer connected", {
        deviceId: device.deviceId,
        platform: device.platform,
      });
      return Stream.fromQueue(connection.messages);
    },
  );

  const serve: LocalExecHub["Service"]["serve"] = (caller, input) =>
    Stream.unwrap(connect(caller, input));

  const report: LocalExecHub["Service"]["report"] = Effect.fn("LocalExecHub.report")(
    function* (caller, report) {
      const entry = pending.get(report.executionId);
      // Late reports (after a disconnect) and other sessions' are dropped.
      if (entry === undefined || entry.connection.sessionId !== caller.sessionId) return;
      if (report.type === "output") {
        if (report.seq <= entry.lastSeq) return;
        entry.lastSeq = report.seq;
      }
      yield* Queue.offer(entry.reports, report);
      if (report.type === "finished") {
        pending.delete(report.executionId);
        yield* Queue.end(entry.reports);
      }
    },
  );

  const servedBy = (caller: LocalExecHubCaller) =>
    [...connections.values()].find((connection) => connection.sessionId === caller.sessionId);

  const updateStatus: LocalExecHub["Service"]["updateStatus"] = Effect.fn(
    "LocalExecHub.updateStatus",
  )(function* (caller, status) {
    const connection = servedBy(caller);
    if (connection === undefined) {
      return yield* rpcError("not_found", "This session serves no computer.");
    }
    connection.status = status;
    if (status.name !== undefined) connection.info = { ...connection.info, name: status.name };
    yield* Store.updateStatus(sql, connection.deviceId, status, yield* nowIso).pipe(
      Effect.catch(storeFailed("This computer's status could not be saved.")),
    );
    yield* notify;
  });

  const devices: LocalExecHub["Service"]["devices"] = Effect.gen(function* () {
    const stored = yield* Store.listDevices(sql).pipe(
      Effect.catch(storeFailed("The computers could not be read.")),
    );
    const now = yield* nowIso;
    const known = stored.map((device): FwaiKnownLocalDevice => {
      const connection = connections.get(device.info.deviceId);
      return connection === undefined
        ? {
            ...device.info,
            online: false,
            status: device.status,
            firstSeenAt: device.firstSeenAt,
            lastSeenAt: device.lastSeenAt,
          }
        : {
            ...connection.info,
            online: true,
            status: connection.status,
            firstSeenAt: device.firstSeenAt,
            lastSeenAt: now,
          };
    });
    return {
      devices: known.toSorted(
        (left, right) =>
          Number(right.online) - Number(left.online) ||
          right.lastSeenAt.localeCompare(left.lastSeenAt),
      ),
    };
  });

  const devicesChanges: LocalExecHub["Service"]["devicesChanges"] = Stream.unwrap(
    Effect.gen(function* () {
      const subscription = yield* PubSub.subscribe(changed);
      return Stream.concat(
        Stream.fromEffect(devices),
        Stream.fromSubscription(subscription).pipe(Stream.mapEffect(() => devices)),
      );
    }),
  );

  /** The computer's link now, or the next one while a dropped link's grace lasts. */
  const connectionFor = (deviceId: FwaiLocalDeviceId) =>
    Effect.scoped(
      Effect.gen(function* () {
        const changes = yield* PubSub.subscribe(changed);
        while (true) {
          const connection = connections.get(deviceId);
          if (connection !== undefined) return connection;
          const until = away.get(deviceId);
          const now = yield* Clock.currentTimeMillis;
          if (until === undefined || now >= until) return undefined;
          yield* PubSub.take(changes).pipe(Effect.timeoutOption(Duration.millis(until - now)));
        }
      }),
    );

  const online = (connection: Connection) => ({
    info: connection.info,
    status: connection.status,
  });

  const channel = LocalExecChannel.of({
    device: Effect.fn("LocalExecChannel.device")(function* (deviceId) {
      return yield* Effect.sync(() =>
        Option.fromUndefinedOr(connections.get(deviceId)).pipe(Option.map(online)),
      );
    }),
    onlineDevices: Effect.sync(() => [...connections.values()].map(online)),
    execute: (deviceId, request) =>
      Stream.unwrap(
        Effect.gen(function* () {
          const connection = yield* connectionFor(deviceId);
          if (connection === undefined) {
            return Stream.fail(new LocalExecChannelOffline({ deviceId }));
          }
          const entry: Pending = {
            connection,
            reports: yield* Queue.unbounded<
              FwaiLocalExecReport,
              LocalExecChannelOffline | Cause.Done
            >(),
            lastSeq: -1,
            cancelRequested: false,
          };
          pending.set(request.executionId, entry);
          yield* Queue.offer(connection.messages, { type: "execute", request });
          return Stream.fromQueue(entry.reports).pipe(
            Stream.ensuring(
              Effect.sync(() => {
                if (pending.get(request.executionId) === entry) {
                  pending.delete(request.executionId);
                }
              }),
            ),
          );
        }),
      ),
    cancel: Effect.fn("LocalExecChannel.cancel")(function* (deviceId, executionId) {
      const entry = pending.get(executionId);
      if (entry !== undefined) entry.cancelRequested = true;
      const connection = entry?.connection ?? connections.get(deviceId);
      if (connection === undefined || connection.deviceId !== deviceId) return;
      yield* Queue.offer(connection.messages, { type: "cancel", executionId });
    }),
  });

  return {
    hub: LocalExecHub.of({ serve, connect, report, updateStatus, devices, devicesChanges }),
    channel,
  };
});

export const make = makeWith();

/** The hub and, from the same connections, the channel LocalExecService sends commands through. */
export const layer = Layer.effectContext(
  Effect.map(
    Effect.flatMap(linkGraceMs, (graceMs) => makeWith({ graceMs })),
    ({ hub, channel }) =>
      Context.make(LocalExecHub, hub).pipe(Context.add(LocalExecChannel, channel)),
  ),
);
