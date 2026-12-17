// fwai: the cloud's way to the user's computers for `run_on_local`. LocalExecHub implements it
// over each local server's `fwai.localExec.serve` stream; the service only sees this interface.
import {
  FwaiLocalDeviceId,
  type FwaiLocalDeviceInfo,
  type FwaiLocalDeviceStatus,
  type FwaiLocalExecReport,
  type FwaiLocalExecRequest,
  type FwaiLocalExecutionId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

/** A computer whose local server is connected now, as it last reported itself. */
export interface LocalExecOnlineDevice {
  readonly info: FwaiLocalDeviceInfo;
  readonly status: FwaiLocalDeviceStatus;
}

/**
 * The computer is not connected, or its connection dropped before it reported `finished`. Nothing
 * is queued: the caller fails the execution.
 */
export class LocalExecChannelOffline extends Schema.TaggedError<LocalExecChannelOffline>()(
  "LocalExecChannelOffline",
  { deviceId: FwaiLocalDeviceId },
) {}

export class LocalExecChannel extends Context.Service<
  LocalExecChannel,
  {
    /** The computer, if its local server is connected now. */
    readonly device: (
      deviceId: FwaiLocalDeviceId,
    ) => Effect.Effect<Option.Option<LocalExecOnlineDevice>>;
    /** Every computer of this environment's account connected now. */
    readonly onlineDevices: Effect.Effect<ReadonlyArray<LocalExecOnlineDevice>>;
    /**
     * Sends `request` to the computer and streams its reports for that execution, in order, ending
     * after `finished`. Fails with `LocalExecChannelOffline` when the computer is not connected or
     * goes away first. Interrupting the stream does not stop the command; `cancel` does.
     */
    readonly execute: (
      deviceId: FwaiLocalDeviceId,
      request: FwaiLocalExecRequest,
    ) => Stream.Stream<FwaiLocalExecReport, LocalExecChannelOffline>;
    /** Asks the computer to kill the execution's process tree; it still reports `finished`. */
    readonly cancel: (
      deviceId: FwaiLocalDeviceId,
      executionId: FwaiLocalExecutionId,
    ) => Effect.Effect<void>;
  }
>()("t3/fwai/localExec/LocalExecChannel") {}

/** What a test computer does with a request: the reports it sends back. */
export type TestDeviceBehavior = (
  request: FwaiLocalExecRequest,
  cancelled: Effect.Effect<void>,
) => Stream.Stream<FwaiLocalExecReport, LocalExecChannelOffline>;

/**
 * A channel for tests: computers come and go with `connect`/`disconnect`, each answers with its
 * behavior, and `requests`/`cancels` record what was sent.
 */
export const makeTest = Effect.sync(() => {
  const devices = new Map<
    FwaiLocalDeviceId,
    { device: LocalExecOnlineDevice; behavior: TestDeviceBehavior }
  >();
  const requests: Array<FwaiLocalExecRequest> = [];
  const cancels: Array<FwaiLocalExecutionId> = [];
  const cancelSignals = new Map<FwaiLocalExecutionId, Queue.Queue<void>>();
  const channel = LocalExecChannel.of({
    device: Effect.fn("LocalExecChannel.device")(function* (deviceId) {
      return yield* Effect.sync(() => Option.fromUndefinedOr(devices.get(deviceId)?.device));
    }),
    onlineDevices: Effect.sync(() => [...devices.values()].map((entry) => entry.device)),
    execute: (deviceId, request) =>
      Stream.unwrap(
        Effect.gen(function* () {
          const entry = devices.get(deviceId);
          if (entry === undefined) {
            return Stream.fail(new LocalExecChannelOffline({ deviceId }));
          }
          requests.push(request);
          const signal = yield* Queue.unbounded<void>();
          cancelSignals.set(request.executionId, signal);
          return entry.behavior(request, Queue.take(signal).pipe(Effect.asVoid));
        }),
      ),
    cancel: Effect.fn("LocalExecChannel.cancel")(function* (_deviceId, executionId) {
      cancels.push(executionId);
      const signal = cancelSignals.get(executionId);
      if (signal !== undefined) yield* Queue.offer(signal, undefined);
    }),
  });
  return {
    channel,
    requests,
    cancels,
    connect: (device: LocalExecOnlineDevice, behavior: TestDeviceBehavior) =>
      Effect.sync(() => {
        devices.set(device.info.deviceId, { device, behavior });
      }),
    disconnect: (deviceId: FwaiLocalDeviceId) =>
      Effect.sync(() => {
        devices.delete(deviceId);
      }),
  };
});
