// fwai: a client's end of client actions. While open it serves `fwai.clientActions.serve` on one
// of its own environments and answers each action that environment's tools ask of it: only the
// runs this client's own messages started reach it. Web, desktop and mobile share this.
import {
  type EnvironmentId,
  type FwaiClientActionRequest,
  type FwaiClientActionResponse,
  type FwaiClientActionServeInput,
  WS_METHODS,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { Atom, type AtomRegistry } from "effect/reactivity";

import { isSharedEnvironmentEntry } from "../connection/catalog.ts";
import type * as EnvironmentRegistry from "../connection/registry.ts";
import { requestInSession, subscribeDynamicWithSession } from "../rpc/client.ts";
import { type EnvironmentCatalogState, enabledEnvironmentIds } from "./connections.ts";
import { followStreamInEnvironment } from "./environmentStreams.ts";

export type FwaiClientActionOutcome = FwaiClientActionResponse["outcome"];

/** An answer with work to do once it is sent, such as stopping the environment that asked. */
export interface FwaiClientActionAnswer {
  readonly outcome: FwaiClientActionOutcome;
  readonly afterAnswer: () => void;
}

/** Answers one action from `environmentId`; a throw becomes an `error` outcome. */
export type FwaiClientActionHandler = (
  request: FwaiClientActionRequest,
  environmentId: EnvironmentId,
) => Promise<FwaiClientActionOutcome | FwaiClientActionAnswer>;

const isAnswer = (
  value: FwaiClientActionOutcome | FwaiClientActionAnswer,
): value is FwaiClientActionAnswer => "afterAnswer" in value;

/** Answers a server without the method (or a refusal) at most this often. */
const RETRY_REFUSED_AFTER = "2 minutes";

/** The answer every client gives `info`: what it said it is when it started serving. */
export const fwaiClientInfoOutcome = (
  client: FwaiClientActionServeInput,
): FwaiClientActionOutcome => ({
  type: "ok",
  result: {
    action: "info",
    client: {
      surface: client.surface,
      ...(client.appVersion === undefined ? {} : { appVersion: client.appVersion }),
    },
  },
});

/** Runs `handle`, turning a throw into an `error` outcome so the tool hears why. */
const safeFwaiClientActionOutcome = async (
  handle: FwaiClientActionHandler,
  request: FwaiClientActionRequest,
  environmentId: EnvironmentId,
): Promise<FwaiClientActionAnswer> => {
  try {
    const answer = await handle(request, environmentId);
    return isAnswer(answer) ? answer : { outcome: answer, afterAnswer: () => undefined };
  } catch (error) {
    return {
      outcome: {
        type: "error",
        message: error instanceof Error && error.message !== "" ? error.message : String(error),
      },
      afterAnswer: () => undefined,
    };
  }
};

function createFwaiClientActionResponder<R, E>(input: {
  readonly runtime: Atom.AtomRuntime<EnvironmentRegistry.EnvironmentRegistry | R, E>;
  readonly registry: AtomRegistry.AtomRegistry;
}) {
  /** Serves `environmentId`, across reconnects, until the returned function is called. */
  return (
    environmentId: EnvironmentId,
    client: FwaiClientActionServeInput,
    handle: FwaiClientActionHandler,
  ): (() => void) => {
    const requests = subscribeDynamicWithSession(
      WS_METHODS.clientActionsServe,
      () => Effect.succeed(client),
      {
        onDefect: (cause) => Effect.logWarning("client actions channel failed", { cause }),
        onExpectedFailure: (cause) => Effect.logInfo("client actions channel refused", { cause }),
        retryExpectedFailureAfter: RETRY_REFUSED_AFTER,
      },
    ).pipe(
      Stream.mapEffect(
        ([session, request]) =>
          Effect.promise(() => safeFwaiClientActionOutcome(handle, request, environmentId)).pipe(
            Effect.flatMap(({ outcome, afterAnswer }) =>
              requestInSession(session, WS_METHODS.clientActionsRespond, {
                requestId: request.requestId,
                outcome,
              }).pipe(Effect.ensuring(Effect.sync(afterAnswer))),
            ),
            Effect.catchCause((cause) =>
              Effect.logWarning("client action answer failed", { cause }),
            ),
          ),
        { concurrency: 4 },
      ),
    );
    const atom = input.runtime
      .atom(Stream.runDrain(followStreamInEnvironment(environmentId, requests)))
      .pipe(Atom.withLabel(`fwai-client-actions:${environmentId}`));
    return input.registry.mount(atom);
  };
}

/**
 * Serves every enabled environment the client owns (never a shared one) for as long as it is in
 * the catalog. The responder's stream follows each connection, so a reconnect or a resync does
 * not stop serving. It says which fwai account is signed in here, and serves again when that
 * changes, so a chat send whose own client is gone may use this one only for the same account.
 */
export function startFwaiClientActionsHost<R, E>(input: {
  readonly runtime: Atom.AtomRuntime<EnvironmentRegistry.EnvironmentRegistry | R, E>;
  readonly registry: AtomRegistry.AtomRegistry;
  readonly catalogValueAtom: Atom.Atom<EnvironmentCatalogState>;
  readonly identity: FwaiClientActionServeInput;
  /** The fwai account signed in here; undefined while signed out. */
  readonly accountAtom?: Atom.Atom<string | undefined>;
  readonly handle: FwaiClientActionHandler;
}): () => void {
  const serve = createFwaiClientActionResponder(input);
  const served = new Map<EnvironmentId, () => void>();
  const { accountAtom } = input;
  let account: string | undefined;
  const sync = () => {
    const identity: FwaiClientActionServeInput =
      account === undefined ? input.identity : { ...input.identity, accountId: account };
    const catalog = input.registry.get(input.catalogValueAtom);
    const own = new Set(
      [...enabledEnvironmentIds(catalog)].filter((environmentId) => {
        const entry = catalog.entries.get(environmentId);
        return entry !== undefined && !isSharedEnvironmentEntry(entry);
      }),
    );
    for (const [environmentId, stop] of served) {
      if (own.has(environmentId)) continue;
      stop();
      served.delete(environmentId);
    }
    for (const environmentId of own) {
      if (!served.has(environmentId)) {
        served.set(environmentId, serve(environmentId, identity, input.handle));
      }
    }
  };
  const unsubscribeAccount =
    accountAtom === undefined
      ? () => undefined
      : input.registry.subscribe(accountAtom, (next) => {
          if (next === account) return;
          account = next;
          for (const stop of served.values()) stop();
          served.clear();
          sync();
        });
  if (accountAtom !== undefined) account = input.registry.get(accountAtom);
  const unsubscribe = input.registry.subscribe(input.catalogValueAtom, sync);
  sync();
  return () => {
    unsubscribe();
    unsubscribeAccount();
    for (const stop of served.values()) stop();
    served.clear();
  };
}

export * from "./fwaiGroupAiAction.ts";
export * from "./fwaiProviderSignInAction.ts";
