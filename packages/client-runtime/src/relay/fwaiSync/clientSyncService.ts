import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as Connectivity from "../../connection/connectivity.ts";
import * as ClientCapabilities from "../../platform/capabilities.ts";
import * as FwaiChatRelay from "../fwaiChatRelay.ts";
import * as ManagedRelay from "../managedRelay.ts";
import { ClientSyncEnvironment } from "./agentSharesSync.ts";
import * as ClientSyncEngine from "./clientSyncEngine.ts";

// fwai: a client's sync engine for features that register topics and operations here (chat so
// far; shares and the agent run their own in agentSharesSync.ts). The share push channel
// (sharedThreads.ts) tells it when the app wakes, the network is back and the push channel
// connects. Closed, or with nothing followed or queued, it never makes a request.

/** The environment the build names, the same one the shares and agent sync read. */
export { ClientSyncEnvironment };

export type FwaiClientSyncShape = Omit<ClientSyncEngine.ClientSyncEngine, "setAccount"> & {
  /** Brings the engine's account in line with the session's; a change drops what it had. */
  readonly syncAccount: Effect.Effect<void>;
};

/** Closed: what a client without the engine has; every feature keeps its old reads. */
const closed: FwaiClientSyncShape = {
  open: false,
  register: () => undefined,
  registerOperations: () => undefined,
  // Never reached: a feature sends on the channel only where it is open.
  send: () => Effect.succeed({ _tag: "Unknown" }),
  syncAccount: Effect.void,
  follow: () => Effect.void,
  unfollow: () => Effect.void,
  submit: () => Effect.succeed(Effect.succeed({ _tag: "Dropped" })),
  withdraw: () => Effect.succeed(false),
  wake: () => Effect.void,
  retry: Effect.void,
  pushConnected: Effect.void,
  hint: () => Effect.void,
  push: (_ref, apply) => apply,
  idle: Effect.void,
};

/** `layer` provides the real one next to the share push channel; elsewhere it is closed. */
export class FwaiClientSync extends Context.Reference<FwaiClientSyncShape>(
  "@t3tools/client-runtime/relay/fwaiSync/clientSyncService/FwaiClientSync",
  { defaultValue: () => closed },
) {}

/** What a failed request says: an older relay without the route answers a bare 404. */
const transportFailureReason = (
  error: unknown,
): ClientSyncEngine.ClientSyncTransportFailure["reason"] => {
  if (typeof error !== "object" || error === null || !("_tag" in error)) return "failed";
  if (error._tag !== "ManagedRelayRequestFailedError") return "failed";
  const status = "status" in error ? error.status : undefined;
  return status === 404 ? "not_found" : status === 409 ? "account_mismatch" : "failed";
};

/** @public */
export const make = Effect.fn("FwaiClientSync.make")(function* () {
  const relay = yield* ManagedRelay.ManagedRelayClient;
  const session = yield* ClientCapabilities.CloudSession;
  const connectivity = yield* Connectivity.Connectivity;
  const environment = yield* ClientSyncEnvironment;

  const transport: ClientSyncEngine.ClientSyncTransport = (request) =>
    session.clerkToken.pipe(
      Effect.flatMap((clerkToken) =>
        relay.chatCall({ clerkToken, request: FwaiChatRelay.syncClientMessages(request) }),
      ),
      Effect.mapError(
        (error) =>
          new ClientSyncEngine.ClientSyncTransportFailure({
            reason: transportFailureReason(error),
          }),
      ),
      Effect.filterOrFail(
        (answer): answer is Exclude<typeof answer, string> => typeof answer !== "string",
        (answer) =>
          new ClientSyncEngine.ClientSyncTransportFailure({
            reason: answer === "closed" ? "not_found" : "account_mismatch",
          }),
      ),
    );

  const engine = yield* ClientSyncEngine.make({
    transport,
    environment,
    online: connectivity.status.pipe(Effect.map((status) => status !== "offline")),
  });

  const syncAccount = session.identity.pipe(
    Effect.map((identity) => Option.getOrNull(Option.map(identity, (it) => it.accountId))),
    Effect.flatMap(engine.setAccount),
  );

  return {
    open: engine.open,
    register: engine.register,
    registerOperations: engine.registerOperations,
    syncAccount,
    send: Effect.fn("FwaiClientSync.send")(function* (input) {
      yield* syncAccount;
      return yield* engine.send(input);
    }),
    follow: Effect.fn("FwaiClientSync.follow")(function* (ref) {
      yield* syncAccount;
      yield* engine.follow(ref);
    }),
    unfollow: engine.unfollow,
    submit: Effect.fn("FwaiClientSync.submit")(function* (input) {
      yield* syncAccount;
      return yield* engine.submit(input);
    }),
    withdraw: engine.withdraw,
    wake: Effect.fn("FwaiClientSync.wake")(function* (reason) {
      yield* syncAccount;
      yield* engine.wake(reason);
    }),
    retry: syncAccount.pipe(Effect.andThen(engine.retry)),
    pushConnected: syncAccount.pipe(Effect.andThen(engine.pushConnected)),
    hint: engine.hint,
    push: engine.push,
    idle: engine.idle,
  } satisfies FwaiClientSyncShape;
});

export const layer = Layer.effect(FwaiClientSync, make()).pipe(
  Layer.provide(SecureRandom.layerWebCrypto),
);
