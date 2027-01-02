import {
  RelayChatInviteUnavailableError,
  RelayChatNotFoundError,
  RelayChatRefusedCode,
  RelayChatRefusedError,
} from "@t3tools/contracts";
import {
  CHAT_OPERATION_NOT_FOUND,
  RELAY_CLIENT_SYNC_ONLINE_TTL_SECONDS,
  RELAY_MESSAGES_MAX_BODY_BYTES,
  RelayMessageRefusal,
  relayMessageJsonBytes,
  type RelayMessageTypeDefinition,
} from "@t3tools/contracts/fwai/relayApi";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { ManagedRelayRequestFailedError } from "../managedRelay.ts";
import { LEGACY_FAILED } from "./agentSharesSync.ts";
import { ClientOperationOffline, ClientOperationUnknown } from "./clientOperationErrors.ts";
import type { OperationOutcome } from "./clientSyncEngine.ts";

// fwai: chat operations on the message channel, a person's own (U4b) and contact and group
// management (U4c), as the chat services see them: a refusal comes back as the old endpoint's
// error, an old endpoint the engine fell back to answers with its own value, and one sent without
// an answer is "unknown", never a failure.

/** What an operation answered: on the channel, its short `data`; the old way, the old answer. */
export type ChatOperationAnswer =
  | { readonly _tag: "Channel"; readonly data: unknown }
  | { readonly _tag: "Legacy"; readonly value: unknown };

const LEGACY_ANSWER = Symbol.for(
  "@t3tools/client-runtime/relay/fwaiSync/chatOperationsSync/legacy",
);

interface LegacyAnswer {
  readonly [LEGACY_ANSWER]: unknown;
}

const isLegacyAnswer = (data: unknown): data is LegacyAnswer =>
  typeof data === "object" && data !== null && LEGACY_ANSWER in data;

/** An old endpoint the engine handed the operation to; its error is kept to fail with as before. */
export const legacyChatOutcome = <A, E>(
  effect: Effect.Effect<A, E>,
): Effect.Effect<OperationOutcome> =>
  effect.pipe(
    Effect.map((value): OperationOutcome => ({
      _tag: "Accepted",
      data: { [LEGACY_ANSWER]: value } satisfies LegacyAnswer,
    })),
    Effect.catch((error) =>
      Effect.succeed<OperationOutcome>({ _tag: "Refused", code: LEGACY_FAILED, data: error }),
    ),
  );

const isRefusedCode = Schema.is(RelayChatRefusedCode);
const TRACE_ID = "client-sync";

/** The error the old endpoint answers with for this refusal code. */
const chatRefusalError = (code: string): ManagedRelayRequestFailedError => {
  if (code === CHAT_OPERATION_NOT_FOUND) {
    return new ManagedRelayRequestFailedError({
      action: "call relay chat",
      cause: new RelayChatNotFoundError({ code: CHAT_OPERATION_NOT_FOUND, traceId: TRACE_ID }),
      status: 404,
    });
  }
  if (code === "invite_unavailable") {
    return new ManagedRelayRequestFailedError({
      action: "call relay chat",
      cause: new RelayChatInviteUnavailableError({ code, traceId: TRACE_ID }),
      status: 404,
    });
  }
  return new ManagedRelayRequestFailedError({
    action: "call relay chat",
    cause: isRefusedCode(code) ? new RelayChatRefusedError({ code, traceId: TRACE_ID }) : null,
    ...(isRefusedCode(code) ? { status: 403 } : {}),
  });
};

/**
 * A body the channel cannot take (the engine dies on one) fails as a typed request error before
 * anything is sent, so screens and agent tools read it as the old endpoint's failure.
 */
export const checkChatOperationBody = <B>(definition: RelayMessageTypeDefinition<B>) => {
  const decode = Schema.decodeUnknownOption(definition.body);
  return (body: B): Effect.Effect<void, ManagedRelayRequestFailedError> =>
    Option.isSome(decode(body)) && relayMessageJsonBytes(body) <= RELAY_MESSAGES_MAX_BODY_BYTES
      ? Effect.void
      : Effect.fail(
          new ManagedRelayRequestFailedError({
            action: "call relay chat",
            cause: new Error(`${definition.type}: the request is not valid`),
          }),
        );
};

export type ChatOperationError =
  | ManagedRelayRequestFailedError
  | ClientOperationOffline
  | ClientOperationUnknown;

/**
 * How an operation ended, as the chat services answer. `L` is the old endpoints' own error, which
 * a fallback to them fails with; `stale` is what an account change answers.
 */
const settleChatOperation = <L, S>(
  outcome: OperationOutcome,
  stale: () => S,
): Effect.Effect<ChatOperationAnswer, L | S | ChatOperationError> => {
  switch (outcome._tag) {
    case "Accepted":
      return Effect.succeed(
        isLegacyAnswer(outcome.data)
          ? { _tag: "Legacy", value: outcome.data[LEGACY_ANSWER] }
          : { _tag: "Channel", data: outcome.data },
      );
    case "Refused":
      if (outcome.code === LEGACY_FAILED) return Effect.fail(outcome.data as L);
      // Closed past its ttl: it did not run, but the person was never told it failed.
      if (outcome.code === RelayMessageRefusal.expired) {
        return Effect.fail(new ClientOperationUnknown());
      }
      return Effect.fail(chatRefusalError(outcome.code));
    case "Offline":
      return Effect.fail(new ClientOperationOffline());
    case "Dropped":
      return Effect.fail(stale());
    case "Unknown":
    case "Replaced":
    case "Withdrawn":
      return Effect.fail(new ClientOperationUnknown());
  }
};

/**
 * Waits for how a sent operation ended. Past its ttl without an answer the engine keeps closing
 * it; the person hears "unknown" now, and the next sync shows what happened.
 */
export const withinTtl = (send: Effect.Effect<OperationOutcome>) =>
  send.pipe(
    Effect.timeoutOption(Duration.seconds(RELAY_CLIENT_SYNC_ONLINE_TTL_SECONDS)),
    Effect.map(Option.getOrElse((): OperationOutcome => ({ _tag: "Unknown" }))),
  );

/** Sends one operation and answers as the chat services do, within its ttl. */
export const awaitChatOperation = <L, S>(
  send: Effect.Effect<OperationOutcome>,
  stale: () => S,
): Effect.Effect<ChatOperationAnswer, L | S | ChatOperationError> =>
  withinTtl(send).pipe(Effect.flatMap((outcome) => settleChatOperation<L, S>(outcome, stale)));
