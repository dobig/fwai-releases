// fwai: the server's end of desktop calls. A desktop app on this computer keeps
// `fwai.desktop.serve` open; a call goes down that stream and waits for `fwai.desktop.respond`.
// One desktop serves at a time, and a call with none serving fails at once instead of queueing.
import {
  type AuthAccountPrincipal,
  type AuthSessionId,
  FWAI_DESKTOP_CALL_TIMEOUT_MS,
  type FwaiDesktopCall,
  FwaiDesktopCallError,
  type FwaiDesktopCallOrigin,
  type FwaiDesktopCallResult,
  type FwaiDesktopRequest,
  FwaiDesktopRequestId,
  type FwaiDesktopResponse,
  FwaiDesktopRpcError,
} from "@t3tools/contracts";
import type * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SecureRandom from "effect/crypto/SecureRandom";

import { isCollaboratorPrincipal } from "../../threadShare/ThreadAccessPolicy.ts";
import { DESKTOP_LOCAL_GRANT_SUBJECT } from "./desktopLocalSession.ts";

/**
 * The subject of sessions minted from the desktop bootstrap credential, which only the desktop app
 * that launched this server holds (PairingGrantStore).
 */
export const DESKTOP_BOOTSTRAP_SUBJECT = "desktop-bootstrap";

export { DESKTOP_LOCAL_GRANT_SUBJECT };

/**
 * Remote clients and collaborators pair or sign in some other way, so these subjects are what
 * prove a caller is a desktop app on this computer.
 */
const isLocalDesktopSubject = (subject: string | undefined) =>
  subject === DESKTOP_BOOTSTRAP_SUBJECT || subject === DESKTOP_LOCAL_GRANT_SUBJECT;

/** The WebSocket session calling `serve` or `respond`. */
export interface FwaiDesktopCaller {
  readonly sessionId: AuthSessionId;
  readonly subject?: string | undefined;
  readonly principal?: AuthAccountPrincipal | undefined;
}

export class FwaiDesktopCalls extends Context.Service<
  FwaiDesktopCalls,
  {
    /** Makes the caller this server's desktop until the stream ends; carries its requests. */
    readonly serve: (
      caller: FwaiDesktopCaller,
    ) => Stream.Stream<FwaiDesktopRequest, FwaiDesktopRpcError>;
    /** `serve` as a scoped effect: the desktop serves until `Scope` closes. */
    readonly connect: (
      caller: FwaiDesktopCaller,
    ) => Effect.Effect<Stream.Stream<FwaiDesktopRequest>, FwaiDesktopRpcError, Scope.Scope>;
    /** The serving desktop's answer to one of its requests. */
    readonly respond: (
      caller: FwaiDesktopCaller,
      response: FwaiDesktopResponse,
    ) => Effect.Effect<void, FwaiDesktopRpcError>;
    /**
     * Runs `call` in the serving desktop app and waits for its answer, by default for
     * FWAI_DESKTOP_CALL_TIMEOUT_MS; long operations pass their own `timeout`.
     */
    readonly call: (
      call: FwaiDesktopCall,
      options?: {
        readonly timeout?: Duration.Duration;
        /** Who asked; the desktop shows and logs it. */
        readonly origin?: FwaiDesktopCallOrigin;
      },
    ) => Effect.Effect<FwaiDesktopCallResult, FwaiDesktopCallError>;
  }
>()("t3/fwai/desktop/FwaiDesktopCalls") {}

interface Executor {
  readonly sessionId: string;
  readonly requests: Queue.Queue<FwaiDesktopRequest, Cause.Done>;
}

interface Pending {
  readonly executor: Executor;
  readonly answer: Deferred.Deferred<FwaiDesktopCallResult, FwaiDesktopCallError>;
}

const NOT_CONNECTED =
  "No desktop app is connected to this server. Desktop operations work only while the desktop app is open on the computer that runs this server.";

export const makeWith = (options?: { readonly timeoutMs?: number }) => {
  const defaultTimeout = Duration.millis(options?.timeoutMs ?? FWAI_DESKTOP_CALL_TIMEOUT_MS);
  let current: Executor | undefined;
  const pending = new Map<FwaiDesktopRequestId, Pending>();

  /** Ends a desktop's stream; calls it had not answered fail now rather than at the timeout. */
  const release = Effect.fn("FwaiDesktopCalls.release")(function* (executor: Executor) {
    if (current === executor) current = undefined;
    yield* Queue.end(executor.requests);
    for (const [requestId, entry] of pending) {
      if (entry.executor !== executor) continue;
      pending.delete(requestId);
      yield* Deferred.fail(
        entry.answer,
        new FwaiDesktopCallError({
          code: "no_answer",
          message: "The desktop app disconnected before it answered.",
        }),
      );
    }
  });

  const connect: FwaiDesktopCalls["Service"]["connect"] = Effect.fn("FwaiDesktopCalls.connect")(
    function* (caller) {
      if (!isLocalDesktopSubject(caller.subject) || isCollaboratorPrincipal(caller.principal)) {
        return yield* new FwaiDesktopRpcError({
          code: "not_local",
          message: "Only a desktop app on this server's computer may serve its desktop calls.",
        });
      }
      const executor: Executor = {
        sessionId: caller.sessionId,
        requests: yield* Queue.unbounded<FwaiDesktopRequest, Cause.Done>(),
      };
      // A desktop connecting again (a new socket before the old one closed) replaces it.
      const previous = current;
      current = executor;
      if (previous !== undefined) yield* release(previous);
      yield* Effect.addFinalizer(() => release(executor));
      yield* Effect.logInfo("desktop app serving desktop calls");
      return Stream.fromQueue(executor.requests);
    },
  );

  const serve: FwaiDesktopCalls["Service"]["serve"] = (caller) => Stream.unwrap(connect(caller));

  const respond: FwaiDesktopCalls["Service"]["respond"] = Effect.fn("FwaiDesktopCalls.respond")(
    function* (caller, response) {
      const entry = pending.get(response.requestId);
      // An answer after the call gave up is dropped.
      if (entry === undefined) return;
      if (entry.executor.sessionId !== caller.sessionId) {
        return yield* new FwaiDesktopRpcError({
          code: "not_serving",
          message: "This session was not asked this request.",
        });
      }
      pending.delete(response.requestId);
      const { outcome } = response;
      yield* outcome.type === "ok"
        ? Deferred.succeed(entry.answer, outcome.result)
        : Deferred.fail(
            entry.answer,
            new FwaiDesktopCallError({ code: "desktop_failed", message: outcome.message }),
          );
    },
  );

  const call: FwaiDesktopCalls["Service"]["call"] = Effect.fn("FwaiDesktopCalls.call")(
    function* (request, callOptions) {
      const notConnected = new FwaiDesktopCallError({
        code: "desktop_not_connected",
        message: NOT_CONNECTED,
      });
      const executor = current;
      if (executor === undefined) return yield* notConnected;
      const requestId = FwaiDesktopRequestId.make(SecureRandom.uuidV4Unsafe());
      const answer = yield* Deferred.make<FwaiDesktopCallResult, FwaiDesktopCallError>();
      pending.set(requestId, { executor, answer });
      const origin = callOptions?.origin;
      if (
        !(yield* Queue.offer(executor.requests, {
          requestId,
          call: request,
          ...(origin === undefined ? {} : { origin }),
        }))
      ) {
        pending.delete(requestId);
        return yield* notConnected;
      }
      return yield* Deferred.await(answer).pipe(
        Effect.timeoutOrElse({
          duration: callOptions?.timeout ?? defaultTimeout,
          orElse: () =>
            Effect.fail(
              new FwaiDesktopCallError({
                code: "no_answer",
                message: "The desktop app did not answer in time.",
              }),
            ),
        }),
        Effect.ensuring(Effect.sync(() => pending.delete(requestId))),
      );
    },
  );

  return FwaiDesktopCalls.of({ serve, connect, respond, call });
};

export const layer = Layer.sync(FwaiDesktopCalls, () => makeWith());
