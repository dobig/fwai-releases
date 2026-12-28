import {
  RELAY_CLIENT_ACCOUNT_KEY,
  RelayClientAgentBlock,
  RelayClientAgentCancel,
  RelayClientAgentDecide,
  RelayClientAgentDisable,
  RelayClientAgentTopic,
  RelayClientSharesTopic,
  type RelayClientAgentValue,
  type RelayClientSyncRequest,
  type RelayMessageTypeDefinition,
} from "@t3tools/contracts/fwai/relayApi";
import type { RelaySharedThread } from "@t3tools/contracts/relay";
import type { FwaiStage } from "@t3tools/shared/fwaiDesktopIdentity";
import { fwaiFeatureOpen } from "@t3tools/shared/fwaiFeatureStages";
import { decodeRelayJwt } from "@t3tools/shared/relayJwt";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as SubscriptionRef from "effect/SubscriptionRef";

import * as Connectivity from "../../connection/connectivity.ts";
import { mapManagedRelayError } from "../../connection/errors.ts";
import type { ConnectionAttemptError } from "../../connection/model.ts";
import * as ClientCapabilities from "../../platform/capabilities.ts";
import * as ManagedRelay from "../managedRelay.ts";
import {
  ClientSyncTransportFailure,
  make as makeEngine,
  operationHandler,
  topicHandler,
  type ClientSyncEngine,
  type ClientSyncTransport,
  type OperationOutcome,
  type TopicRef,
} from "./clientSyncEngine.ts";

// fwai: threads shared with the account and its personal agent on the relay's message channel.
// Only where `clientSync` is open; elsewhere the share and agent services use the old endpoints as
// before. The engine falls back to them on its own for a relay without the entry (404) or a topic
// or type it does not serve.

/** The environment this build belongs to; unset, the build is prod and the switch decides. */
export class ClientSyncEnvironment extends Context.Reference<FwaiStage>(
  "@t3tools/client-runtime/relay/fwaiSync/agentSharesSync/ClientSyncEnvironment",
  { defaultValue: () => "prod" },
) {}

export const SHARES_TOPIC: TopicRef = {
  topic: RelayClientSharesTopic.topic,
  key: RELAY_CLIENT_ACCOUNT_KEY,
};
export const AGENT_TOPIC: TopicRef = {
  topic: RelayClientAgentTopic.topic,
  key: RELAY_CLIENT_ACCOUNT_KEY,
};

export interface AgentSnapshot {
  /** The last full value read for the signed-in account; none until one arrives. */
  readonly value: Option.Option<RelayClientAgentValue>;
  readonly error: Option.Option<ConnectionAttemptError>;
}

const EMPTY_AGENT_SNAPSHOT: AgentSnapshot = { value: Option.none(), error: Option.none() };

/** An old endpoint's own failure, carried in a `Refused` outcome that never left the device. */
export const LEGACY_FAILED = "legacy_failed";

export interface AgentSharesSync {
  readonly engine: ClientSyncEngine;
  /** What the `agent` topic holds, however it was read. */
  readonly agent: SubscriptionRef.SubscriptionRef<AgentSnapshot>;
  /** Reads the account from the session and follows both topics for it; cheap when unchanged. */
  readonly signIn: Effect.Effect<void>;
  /** Asks for one topic now and waits until the engine has nothing left to do. */
  readonly readNow: (ref: TopicRef) => Effect.Effect<void>;
}

const accountOf = (token: string) =>
  decodeRelayJwt(token).pipe(
    Effect.map((claims) =>
      typeof claims.sub === "string" && claims.sub !== "" ? claims.sub : null,
    ),
    Effect.orElseSucceed(() => null),
  );

const failureOf = (error: ManagedRelay.ManagedRelayClientError): ClientSyncTransportFailure => {
  if (error._tag === "ManagedRelayRequestFailedError") {
    const tag = (error.cause as { readonly _tag?: unknown } | null | undefined)?._tag;
    if (tag === "RelayClientSyncClosedError" || error.status === 404) {
      return new ClientSyncTransportFailure({ reason: "not_found" });
    }
    if (tag === "RelayClientSyncConflictError" || error.status === 409) {
      return new ClientSyncTransportFailure({ reason: "account_mismatch" });
    }
  }
  return new ClientSyncTransportFailure({ reason: "failed" });
};

/** Signs the request like chat; a failure says nothing about what the relay did. */
const relayTransport =
  (
    relay: ManagedRelay.ManagedRelayClient["Service"],
    session: ClientCapabilities.CloudSession["Service"],
  ): ClientSyncTransport =>
  (request: RelayClientSyncRequest) =>
    Effect.gen(function* () {
      const token = yield* session.clerkToken.pipe(
        Effect.tapError((error) =>
          Effect.logDebug("No sign-in for the client sync request", { error: error._tag }),
        ),
        Effect.mapError(() => new ClientSyncTransportFailure({ reason: "not_sent" })),
      );
      return yield* relay
        .chatCall({
          clerkToken: token,
          request: {
            group: "fwaiClientSync",
            target: (urls) => ({ method: "POST", url: urls.syncClientMessages() }),
            call: (client, headers) => client.syncClientMessages({ headers, payload: request }),
          },
        })
        .pipe(Effect.mapError(failureOf));
    });

/** An old endpoint answered, or failed with its own error the services show as before. */
const legacyOutcome = <A>(
  effect: Effect.Effect<A, ManagedRelay.ManagedRelayClientError | ConnectionAttemptError>,
): Effect.Effect<OperationOutcome> =>
  effect.pipe(
    Effect.map((data): OperationOutcome => ({ _tag: "Accepted", data })),
    Effect.catch((error) =>
      Effect.succeed<OperationOutcome>({ _tag: "Refused", code: LEGACY_FAILED, data: error }),
    ),
  );

/** What the engine reaches: the relay and the old endpoints in the app, memory in the dev fixture. */
export interface AgentSharesPorts {
  readonly environment: FwaiStage;
  readonly transport: ClientSyncTransport;
  readonly online: Effect.Effect<boolean>;
  /** The signed-in account, as the relay names it; null when signed out. */
  readonly account: Effect.Effect<string | null>;
  /** Writes a full list of shared threads, the only one that may remove shared environments. */
  readonly applyShares: (threads: ReadonlyArray<RelaySharedThread>) => Effect.Effect<void>;
  /** The old `GET /v1/shared-threads` refresh. */
  readonly legacyShares: Effect.Effect<void>;
  /** A shares read failed; the list stays as it was. */
  readonly sharesFailed: Effect.Effect<void>;
  /** The old agent reads; writes the snapshot itself. */
  readonly legacyAgent: (
    agent: SubscriptionRef.SubscriptionRef<AgentSnapshot>,
  ) => Effect.Effect<void>;
  /** The old endpoint of one operation type. */
  readonly legacyOperation: (type: string, body: unknown) => Effect.Effect<OperationOutcome>;
}

/** The relay side the app does not decide: the entry, the account and the old endpoints. */
export type AgentSharesRelay = (
  app: Pick<AgentSharesPorts, "online" | "applyShares">,
) => Effect.Effect<Omit<AgentSharesPorts, "environment" | "applyShares" | "sharesFailed">>;

/**
 * The relay from somewhere other than the network. Only dev builds set it, to the local chat
 * fixture (fixtures/fwaiPersonalAgentFixture.ts), which runs the channel in any stage.
 */
export class AgentSharesRelayOverride extends Context.Reference<AgentSharesRelay | undefined>(
  "@t3tools/client-runtime/relay/fwaiSync/agentSharesSync/AgentSharesRelayOverride",
  { defaultValue: () => undefined },
) {}

const build = Effect.fn("AgentSharesSync.build")(function* (ports: AgentSharesPorts) {
  const agent = yield* SubscriptionRef.make(EMPTY_AGENT_SNAPSHOT);
  // Offline, a failed read is expected and says nothing new, as the old reads skipped it.
  const whenOnline = (effect: Effect.Effect<void>) =>
    Effect.flatMap(ports.online, (online) => (online ? effect : Effect.void));
  const operation = <B>(definition: RelayMessageTypeDefinition<B>) =>
    operationHandler({
      definition,
      affects: () => [AGENT_TOPIC],
      legacy: ({ body }) => ports.legacyOperation(definition.type, body),
    });
  // The app's own source where it has one (Expo crypto on phones).
  const random = yield* Effect.serviceOption(SecureRandom.SecureRandom);
  const engine = yield* makeEngine({
    transport: ports.transport,
    environment: ports.environment,
    online: ports.online,
    topics: [
      topicHandler({
        definition: RelayClientSharesTopic,
        apply: ({ body }) => ports.applyShares(body.threads),
        // Never sent for an account-wide topic; nothing is removed without a full list.
        gone: () => Effect.void,
        failed: () => whenOnline(ports.sharesFailed),
        legacy: () => ports.legacyShares,
      }),
      topicHandler({
        definition: RelayClientAgentTopic,
        apply: ({ body }) =>
          SubscriptionRef.set(agent, { value: Option.some(body), error: Option.none() }),
        gone: () => Effect.void,
        // As the old read did, so a screen waiting for the first read stops waiting.
        failed: () =>
          whenOnline(
            SubscriptionRef.update(agent, (current) => ({
              ...current,
              error: Option.some(
                mapManagedRelayError(
                  new ManagedRelay.ManagedRelayRequestFailedError({
                    action: "call relay personal agent",
                    cause: null,
                  }),
                ),
              ),
            })),
          ),
        legacy: () => ports.legacyAgent(agent),
      }),
    ],
    operations: [
      operation(RelayClientAgentDecide),
      operation(RelayClientAgentCancel),
      operation(RelayClientAgentBlock),
      operation(RelayClientAgentDisable),
    ],
  }).pipe(
    Effect.provideService(
      SecureRandom.SecureRandom,
      Option.getOrElse(random, () => SecureRandom.make(SecureRandom.randomBytesUnsafe)),
    ),
  );

  let account: string | null = null;
  const signIn = Effect.gen(function* () {
    const next = yield* ports.account;
    if (next !== account) {
      account = next;
      yield* SubscriptionRef.set(agent, EMPTY_AGENT_SNAPSHOT);
    }
    yield* engine.setAccount(next);
    if (next === null) return;
    yield* engine.follow(SHARES_TOPIC);
    yield* engine.follow(AGENT_TOPIC);
  }).pipe(Effect.withSpan("AgentSharesSync.signIn"));

  const readNow = (ref: TopicRef) =>
    signIn.pipe(Effect.andThen(engine.hint(ref)), Effect.andThen(engine.idle));

  return { engine, agent, signIn, readNow } satisfies AgentSharesSync;
});

export const make = Effect.fn("AgentSharesSync.make")(function* (input: {
  readonly relay: ManagedRelay.ManagedRelayClient["Service"];
  readonly session: ClientCapabilities.CloudSession["Service"];
  readonly connectivity: Connectivity.Connectivity["Service"];
  readonly applyShares: AgentSharesPorts["applyShares"];
  readonly legacyShares: AgentSharesPorts["legacyShares"];
  readonly sharesFailed: AgentSharesPorts["sharesFailed"];
}) {
  const environment = yield* ClientSyncEnvironment;
  const { relay, session, connectivity } = input;
  const online = Effect.map(connectivity.status, (status) => status !== "offline");
  const override = yield* AgentSharesRelayOverride;
  if (override !== undefined) {
    return yield* build({
      environment: "dev",
      applyShares: input.applyShares,
      sharesFailed: input.sharesFailed,
      ...(yield* override({ online, applyShares: input.applyShares })),
    });
  }
  if (!fwaiFeatureOpen("clientSync", environment)) return null;
  const withToken = <A, E>(
    run: (clerkToken: string) => Effect.Effect<A, E>,
  ): Effect.Effect<A, E | ConnectionAttemptError> => Effect.flatMap(session.clerkToken, run);

  const legacyAgent = Effect.fn("AgentSharesSync.legacyAgent")(function* (
    agent: SubscriptionRef.SubscriptionRef<AgentSnapshot>,
  ) {
    if ((yield* connectivity.status) === "offline") return;
    const read = yield* withToken((clerkToken) =>
      Effect.all([relay.listAgentRequests({ clerkToken }), relay.getAgent({ clerkToken })]).pipe(
        Effect.mapError(mapManagedRelayError),
      ),
    ).pipe(Effect.result);
    if (read._tag === "Failure") {
      yield* SubscriptionRef.update(agent, (current) => ({
        ...current,
        error: Option.some(read.failure),
      }));
      return;
    }
    const [requests, state] = read.success;
    yield* SubscriptionRef.set(agent, {
      value: Option.some({ ...requests, ...state }),
      error: Option.none(),
    });
  });

  const legacyOperation = (type: string, body: unknown): Effect.Effect<OperationOutcome> => {
    switch (type) {
      case RelayClientAgentDecide.type: {
        const input = body as typeof RelayClientAgentDecide.body.Type;
        return legacyOutcome(
          withToken((clerkToken) => relay.decideAgentRequest({ clerkToken, ...input })),
        );
      }
      case RelayClientAgentCancel.type: {
        const input = body as typeof RelayClientAgentCancel.body.Type;
        return legacyOutcome(
          withToken((clerkToken) =>
            relay.cancelAgentRequest({ clerkToken, requestId: input.requestId }),
          ),
        );
      }
      case RelayClientAgentBlock.type: {
        const input = body as typeof RelayClientAgentBlock.body.Type;
        return legacyOutcome(
          withToken((clerkToken) => relay.setAgentBlocked({ clerkToken, ...input })),
        );
      }
      default:
        return legacyOutcome(withToken((clerkToken) => relay.disableAgent({ clerkToken })));
    }
  };

  return yield* build({
    environment,
    transport: relayTransport(relay, session),
    online,
    account: Effect.result(session.clerkToken).pipe(
      Effect.flatMap((token) =>
        token._tag === "Success" ? accountOf(token.success) : Effect.succeed(null),
      ),
    ),
    applyShares: input.applyShares,
    legacyShares: input.legacyShares,
    sharesFailed: input.sharesFailed,
    legacyAgent,
    legacyOperation,
  });
});
