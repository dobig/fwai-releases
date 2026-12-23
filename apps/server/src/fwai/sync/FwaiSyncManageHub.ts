// fwai: the cloud end of `fwai.sync.serveManage` (dobig/fwai_code#641). Each computer's local server
// keeps the stream open over its cloud link; an agent in the cloud environment sends a local sync
// command down it and waits for the computer's `fwai.sync.answerManage`.
import {
  type AuthAccountPrincipal,
  type AuthSessionId,
  type FwaiLocalDeviceId,
  type FwaiLocalDeviceRef,
  FwaiLocalSyncCommand,
  type FwaiLocalSyncCommandResult,
  type FwaiSyncManageAnswer,
  type FwaiSyncManageServeInput,
  type FwaiSyncManageServerMessage,
  FwaiSyncRpcError,
} from "@t3tools/contracts";
import type * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SecureRandom from "effect/crypto/SecureRandom";

import { isCollaboratorPrincipal } from "../../threadShare/ThreadAccessPolicy.ts";

/** Confirming or bringing back a batch can move many files before the computer answers. */
const DEFAULT_TIMEOUT = Duration.minutes(2);

export interface SyncManageCaller {
  readonly principal?: AuthAccountPrincipal | undefined;
  readonly sessionId: AuthSessionId;
}

export class FwaiSyncManageHub extends Context.Service<
  FwaiSyncManageHub,
  {
    /** Registers the caller's computer until the stream ends; carries `ready`, then commands. */
    readonly serve: (
      caller: SyncManageCaller,
      input: FwaiSyncManageServeInput,
    ) => Stream.Stream<FwaiSyncManageServerMessage, FwaiSyncRpcError>;
    /** A computer's answer to a command sent to it; late answers and other sessions' are dropped. */
    readonly answer: (
      caller: SyncManageCaller,
      answer: FwaiSyncManageAnswer,
    ) => Effect.Effect<void, FwaiSyncRpcError>;
    /** The computers whose channel is open now. */
    readonly computers: Effect.Effect<ReadonlyArray<FwaiLocalDeviceRef>>;
    /** Runs one local sync command on a connected computer and waits for what it did. */
    readonly run: (
      deviceId: FwaiLocalDeviceId,
      command: FwaiLocalSyncCommand,
      timeout?: Duration.Duration,
    ) => Effect.Effect<FwaiLocalSyncCommandResult, FwaiSyncRpcError>;
  }
>()("t3/fwai/sync/FwaiSyncManageHub") {}

interface Connection {
  readonly sessionId: string;
  readonly device: FwaiLocalDeviceRef;
  readonly messages: Queue.Queue<FwaiSyncManageServerMessage, Cause.Done>;
}

interface Pending {
  readonly connection: Connection;
  readonly answer: Deferred.Deferred<FwaiLocalSyncCommandResult, FwaiSyncRpcError>;
}

const failure = (message: string) => new FwaiSyncRpcError({ message });
const encodeCommand = Schema.encodeEffect(FwaiLocalSyncCommand);

const make = Effect.gen(function* () {
  const random = yield* SecureRandom.SecureRandom;
  const connections = new Map<FwaiLocalDeviceId, Connection>();
  const pending = new Map<string, Pending>();

  const release = Effect.fn("FwaiSyncManageHub.release")(function* (connection: Connection) {
    // Unlisted before its requests fail, so a caller acting on the failure never picks it again.
    if (connections.get(connection.device.deviceId) === connection) {
      connections.delete(connection.device.deviceId);
    }
    for (const [requestId, entry] of pending) {
      if (entry.connection !== connection) continue;
      pending.delete(requestId);
      yield* Deferred.fail(
        entry.answer,
        failure(`${connection.device.name} went offline before it answered.`),
      );
    }
    yield* Queue.end(connection.messages);
  });

  const serve: FwaiSyncManageHub["Service"]["serve"] = (caller, input) =>
    Stream.unwrap(
      Effect.gen(function* () {
        if (isCollaboratorPrincipal(caller.principal)) {
          return yield* failure("Only the environment's owner can serve a computer's sync.");
        }
        const connection: Connection = {
          sessionId: caller.sessionId,
          device: input.device,
          messages: yield* Queue.unbounded<FwaiSyncManageServerMessage, Cause.Done>(),
        };
        // A new link from the same computer replaces one that has not timed out yet.
        const previous = connections.get(input.device.deviceId);
        connections.set(input.device.deviceId, connection);
        if (previous !== undefined) yield* release(previous);
        yield* Effect.addFinalizer(() => release(connection));
        yield* Queue.offer(connection.messages, { type: "ready" });
        return Stream.fromQueue(connection.messages);
      }),
    );

  const answer: FwaiSyncManageHub["Service"]["answer"] = Effect.fn("FwaiSyncManageHub.answer")(
    function* (caller, input) {
      const entry = pending.get(input.requestId);
      if (entry === undefined || entry.connection.sessionId !== caller.sessionId) return;
      pending.delete(input.requestId);
      if ("error" in input) yield* Deferred.fail(entry.answer, failure(input.error));
      else yield* Deferred.succeed(entry.answer, input.result);
    },
  );

  const run: FwaiSyncManageHub["Service"]["run"] = Effect.fn("FwaiSyncManageHub.run")(function* (
    deviceId,
    command,
    timeout = DEFAULT_TIMEOUT,
  ) {
    const connection = connections.get(deviceId);
    if (connection === undefined) {
      return yield* failure("That computer is not connected to this cloud environment.");
    }
    const requestId = yield* random.uuidV4();
    const entry: Pending = {
      connection,
      answer: yield* Deferred.make<FwaiLocalSyncCommandResult, FwaiSyncRpcError>(),
    };
    pending.set(requestId, entry);
    return yield* encodeCommand(command).pipe(
      Effect.orDie,
      Effect.flatMap((encoded) =>
        Queue.offer(connection.messages, { type: "command", requestId, command: encoded }),
      ),
      Effect.andThen(Deferred.await(entry.answer)),
      Effect.timeoutOrElse({
        duration: timeout,
        orElse: () => Effect.fail(failure(`${connection.device.name} did not answer in time.`)),
      }),
      Effect.ensuring(Effect.sync(() => pending.delete(requestId))),
    );
  });

  return FwaiSyncManageHub.of({
    serve,
    answer,
    computers: Effect.sync(() => [...connections.values()].map((entry) => entry.device)),
    run,
  });
});

export const layer = Layer.effect(FwaiSyncManageHub, make);
