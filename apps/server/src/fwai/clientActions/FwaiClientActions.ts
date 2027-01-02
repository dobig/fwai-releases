// fwai: the server's end of client actions. Each owner client keeps `fwai.clientActions.serve`
// open; a tool's request goes to the session whose message started the calling run and waits for
// `fwai.clientActions.respond`. With that session not serving, it fails at once: no other client
// is asked, except for a request that allows a stand-in signed in to the same account.
import {
  type AuthAccountPrincipal,
  type AuthSessionId,
  FWAI_CLIENT_ACTION_TIMEOUT_MS,
  type FwaiClientAction,
  FwaiClientActionError,
  type FwaiClientActionRequest,
  FwaiClientActionRequestId,
  type FwaiClientActionResponse,
  type FwaiClientActionResult,
  FwaiClientActionRpcError,
  type FwaiClientActionServeInput,
  type FwaiClientActionSurface,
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

/** The WebSocket session calling `serve` or `respond`. */
export interface FwaiClientActionCaller {
  readonly sessionId: AuthSessionId;
  readonly principal?: AuthAccountPrincipal | undefined;
}

/** Where a request goes: the session whose message started the run, and what it needs. */
export interface FwaiClientActionTarget {
  readonly sessionId: string;
  readonly threadId?: string | undefined;
  /** The kinds of client the action works on; any when absent. */
  readonly surfaces?: ReadonlyArray<FwaiClientActionSurface> | undefined;
  readonly timeout?: Duration.Duration | undefined;
  /**
   * With that session not serving, the newest client serving that says it is signed in to the
   * account that session last said it was. Only for what that account may do from any client.
   */
  readonly sameAccountStandIn?: boolean | undefined;
}

export class FwaiClientActions extends Context.Service<
  FwaiClientActions,
  {
    /** Makes the caller's session serve client actions until the stream ends. */
    readonly serve: (
      caller: FwaiClientActionCaller,
      input: FwaiClientActionServeInput,
    ) => Stream.Stream<FwaiClientActionRequest, FwaiClientActionRpcError>;
    /** `serve` as a scoped effect: the session serves until `Scope` closes. */
    readonly connect: (
      caller: FwaiClientActionCaller,
      input: FwaiClientActionServeInput,
    ) => Effect.Effect<
      Stream.Stream<FwaiClientActionRequest>,
      FwaiClientActionRpcError,
      Scope.Scope
    >;
    /** A serving client's answer to one of its requests. */
    readonly respond: (
      caller: FwaiClientActionCaller,
      response: FwaiClientActionResponse,
    ) => Effect.Effect<void, FwaiClientActionRpcError>;
    /** Runs `action` in the target session's client and waits for its answer. */
    readonly request: (
      target: FwaiClientActionTarget,
      action: FwaiClientAction,
    ) => Effect.Effect<FwaiClientActionResult, FwaiClientActionError>;
  }
>()("t3/fwai/clientActions/FwaiClientActions") {}

interface Executor {
  readonly sessionId: string;
  readonly surface: FwaiClientActionSurface;
  readonly accountId: string | undefined;
  /** Connection order: the highest is the most recently connected. */
  readonly order: number;
  readonly requests: Queue.Queue<FwaiClientActionRequest, Cause.Done>;
}

interface Pending {
  readonly executor: Executor;
  readonly action: FwaiClientAction["action"];
  readonly answer: Deferred.Deferred<FwaiClientActionResult, FwaiClientActionError>;
}

const SURFACE_NAMES: Record<FwaiClientActionSurface, string> = {
  web: "the web app",
  desktop: "the desktop app",
  mobile: "the mobile app",
};

export const makeWith = (options?: { readonly timeoutMs?: number }) => {
  const defaultTimeout = Duration.millis(options?.timeoutMs ?? FWAI_CLIENT_ACTION_TIMEOUT_MS);
  // A session may serve on several connections (two tabs, a reconnect before the old socket
  // closed); the newest one is asked.
  const serving = new Map<string, Array<Executor>>();
  const pending = new Map<FwaiClientActionRequestId, Pending>();
  // The account each session last said it was signed in to, kept after it stops serving: a stand-in
  // must match the account of a client that is gone.
  const accounts = new Map<string, string>();
  let connections = 0;

  const newest = (sessionId: string) => serving.get(sessionId)?.at(-1);

  /** The most recently connected client of the same account, for a session not serving. */
  const standIn = (target: FwaiClientActionTarget) => {
    const accountId = accounts.get(target.sessionId);
    if (accountId === undefined) return undefined;
    let chosen: Executor | undefined;
    for (const executors of serving.values()) {
      for (const executor of executors) {
        if (
          executor.accountId === accountId &&
          (target.surfaces === undefined || target.surfaces.includes(executor.surface)) &&
          (chosen === undefined || executor.order > chosen.order)
        ) {
          chosen = executor;
        }
      }
    }
    return chosen;
  };

  /** Ends one connection's stream; requests it had not answered fail now, not at the timeout. */
  const release = Effect.fn("FwaiClientActions.release")(function* (executor: Executor) {
    const remaining = (serving.get(executor.sessionId) ?? []).filter((entry) => entry !== executor);
    if (remaining.length === 0) serving.delete(executor.sessionId);
    else serving.set(executor.sessionId, remaining);
    yield* Queue.end(executor.requests);
    for (const [requestId, entry] of pending) {
      if (entry.executor !== executor) continue;
      pending.delete(requestId);
      yield* Deferred.fail(
        entry.answer,
        new FwaiClientActionError({
          code: "no_answer",
          message: "The client disconnected before it answered.",
        }),
      );
    }
  });

  const connect: FwaiClientActions["Service"]["connect"] = Effect.fn("FwaiClientActions.connect")(
    function* (caller, input) {
      if (isCollaboratorPrincipal(caller.principal)) {
        return yield* new FwaiClientActionRpcError({
          code: "not_owner",
          message: "Only the environment owner's own clients serve client actions.",
        });
      }
      const executor: Executor = {
        sessionId: caller.sessionId,
        surface: input.surface,
        accountId: input.accountId,
        order: ++connections,
        requests: yield* Queue.unbounded<FwaiClientActionRequest, Cause.Done>(),
      };
      if (input.accountId === undefined) accounts.delete(caller.sessionId);
      else accounts.set(caller.sessionId, input.accountId);
      // Registered with its cleanup in one step, so an interruption cannot leave it serving.
      yield* Effect.uninterruptible(
        Effect.addFinalizer(() => release(executor)).pipe(
          Effect.andThen(
            Effect.sync(() =>
              serving.set(caller.sessionId, [...(serving.get(caller.sessionId) ?? []), executor]),
            ),
          ),
        ),
      );
      return Stream.fromQueue(executor.requests);
    },
  );

  const serve: FwaiClientActions["Service"]["serve"] = (caller, input) =>
    Stream.unwrap(connect(caller, input));

  const respond: FwaiClientActions["Service"]["respond"] = Effect.fn("FwaiClientActions.respond")(
    function* (caller, response) {
      const entry = pending.get(response.requestId);
      // An answer after the request gave up is dropped.
      if (entry === undefined) return;
      if (entry.executor.sessionId !== caller.sessionId) {
        return yield* new FwaiClientActionRpcError({
          code: "not_serving",
          message: "This session was not asked this request.",
        });
      }
      pending.delete(response.requestId);
      const { outcome } = response;
      if (outcome.type === "ok" && outcome.result.action !== entry.action) {
        return yield* Deferred.fail(
          entry.answer,
          new FwaiClientActionError({
            code: "client_failed",
            message: "The client answered a different action; it may need an update.",
          }),
        );
      }
      yield* outcome.type === "ok"
        ? Deferred.succeed(entry.answer, outcome.result)
        : Deferred.fail(
            entry.answer,
            new FwaiClientActionError({ code: "client_failed", message: outcome.message }),
          );
    },
  );

  const request: FwaiClientActions["Service"]["request"] = Effect.fn("FwaiClientActions.request")(
    function* (target, action) {
      const notConnected = new FwaiClientActionError({
        code: "client_not_connected",
        message:
          "The client you sent this message from is not connected now. Open this thread in that client and ask again.",
      });
      // Only before the request is handed to any client: one handed over and lost is never sent
      // again elsewhere, which could do it twice.
      const executor =
        newest(target.sessionId) ??
        (target.sameAccountStandIn === true ? standIn(target) : undefined);
      if (executor === undefined) return yield* notConnected;
      if (target.surfaces !== undefined && !target.surfaces.includes(executor.surface)) {
        const needed = target.surfaces.map((surface) => SURFACE_NAMES[surface]).join(" or ");
        return yield* new FwaiClientActionError({
          code: "wrong_client",
          message: `This works only from ${needed}; this message came from ${SURFACE_NAMES[executor.surface]}.`,
        });
      }
      const requestId = FwaiClientActionRequestId.make(SecureRandom.uuidV4Unsafe());
      const answer = yield* Deferred.make<FwaiClientActionResult, FwaiClientActionError>();
      pending.set(requestId, { executor, action: action.action, answer });
      return yield* Queue.offer(executor.requests, {
        requestId,
        request: action,
        ...(target.threadId === undefined ? {} : { threadId: target.threadId }),
      }).pipe(
        Effect.flatMap((offered) => (offered ? Deferred.await(answer) : Effect.fail(notConnected))),
        Effect.timeoutOrElse({
          duration: target.timeout ?? defaultTimeout,
          orElse: () =>
            Effect.fail(
              new FwaiClientActionError({
                code: "no_answer",
                message: "The client did not answer in time.",
              }),
            ),
        }),
        Effect.ensuring(Effect.sync(() => pending.delete(requestId))),
      );
    },
  );

  return FwaiClientActions.of({ serve, connect, respond, request });
};

export const layer = Layer.sync(FwaiClientActions, () => makeWith());
