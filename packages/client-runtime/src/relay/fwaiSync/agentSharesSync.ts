import {
  RELAY_CLIENT_ACCOUNT_KEY,
  RelayClientAgentBlock,
  RelayClientAgentCancel,
  RelayClientAgentDecide,
  RelayClientAgentDisable,
  RelayClientAgentTopic,
  RelayClientSharesTopic,
  type RelayClientAgentValue,
  type RelayMessageTypeDefinition,
} from "@t3tools/contracts/fwai/relayApi";
import type { RelaySharedThread } from "@t3tools/contracts/relay";
import type { FwaiStage } from "@t3tools/shared/fwaiDesktopIdentity";
import { FWAI_FEATURE_STAGES } from "@t3tools/shared/fwaiFeatureStages";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as SubscriptionRef from "effect/SubscriptionRef";

import * as Connectivity from "../../connection/connectivity.ts";
import { mapManagedRelayError } from "../../connection/errors.ts";
import type { ConnectionAttemptError } from "../../connection/model.ts";
import * as ClientCapabilities from "../../platform/capabilities.ts";
import * as ManagedRelay from "../managedRelay.ts";
import {
  operationHandler,
  topicHandler,
  type ClientSyncTransport,
  type OperationOutcome,
  type TopicRef,
} from "./clientSyncEngine.ts";
import type { FwaiClientSyncShape } from "./clientSyncService.ts";

// fwai: shared threads and the personal agent on the client's one sync engine (FwaiClientSync),
// beside chat. Only where `clientSync` is open; elsewhere the services use the old endpoints. The
// engine falls back to them on its own for a relay without the entry (404) or a topic or type it
// does not serve.

/** The environment this build belongs to; unset, the build is prod and the switch decides. */
export class ClientSyncEnvironment extends Context.Reference<FwaiStage>(
  "@t3tools/client-runtime/relay/fwaiSync/agentSharesSync/ClientSyncEnvironment",
  { defaultValue: () => "prod" },
) {}

/** The stage table the engine opens by; tests bring their own to keep `clientSync` closed. */
export class ClientSyncFeatureStages extends Context.Reference<Readonly<Record<string, FwaiStage>>>(
  "@t3tools/client-runtime/relay/fwaiSync/agentSharesSync/ClientSyncFeatureStages",
  { defaultValue: () => FWAI_FEATURE_STAGES },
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
  /** The client's one engine, shared with chat. */
  readonly engine: FwaiClientSyncShape;
  /** What the `agent` topic holds, however it was read. */
  readonly agent: SubscriptionRef.SubscriptionRef<AgentSnapshot>;
  /** Reads the account from the session and follows both topics for it; cheap when unchanged. */
  readonly signIn: Effect.Effect<void>;
  /** Asks for one topic now and waits for that read alone, never for chat's work. */
  readonly readNow: (ref: TopicRef) => Effect.Effect<void>;
  /** Reads both topics now and nothing else, as their own fallback timer does. */
  readonly readBoth: Effect.Effect<void>;
  /**
   * The sign-in changed: forgets both topics, so a read out now never applies, and the next
   * `signIn` reads them from scratch.
   */
  readonly forget: Effect.Effect<void>;
}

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

/** What shares and the agent reach besides the engine: the old endpoints and the share list. */
interface AgentSharesPorts {
  readonly online: Effect.Effect<boolean>;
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

/** The relay of the dev fixture: the engine's entry and account, and the old endpoints. */
export interface AgentSharesRelayPorts {
  readonly transport: ClientSyncTransport;
  readonly online: Effect.Effect<boolean>;
  /** The signed-in account, as the relay names it; null when signed out. */
  readonly account: Effect.Effect<string | null>;
  /** The old `GET /v1/shared-threads`: the full list. */
  readonly legacyShares: Effect.Effect<ReadonlyArray<RelaySharedThread>>;
  readonly legacyAgent: AgentSharesPorts["legacyAgent"];
  readonly legacyOperation: AgentSharesPorts["legacyOperation"];
}

/** Built once, by the engine (FwaiClientSync), from the app's network state. */
export type AgentSharesRelay = (app: {
  readonly online: Effect.Effect<boolean>;
}) => Effect.Effect<AgentSharesRelayPorts>;

/**
 * The relay from somewhere other than the network. Only dev builds set it, to the local chat
 * fixture (fixtures/fwaiPersonalAgentFixture.ts), which runs the channel in any stage.
 */
export class AgentSharesRelayOverride extends Context.Reference<AgentSharesRelay | undefined>(
  "@t3tools/client-runtime/relay/fwaiSync/agentSharesSync/AgentSharesRelayOverride",
  { defaultValue: () => undefined },
) {}

const build = Effect.fn("AgentSharesSync.build")(function* (
  engine: FwaiClientSyncShape,
  ports: AgentSharesPorts,
) {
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
  engine.register([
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
  ]);
  engine.registerOperations([
    operation(RelayClientAgentDecide),
    operation(RelayClientAgentCancel),
    operation(RelayClientAgentBlock),
    operation(RelayClientAgentDisable),
  ]);

  let account: string | null = null;
  const signIn = Effect.gen(function* () {
    const next = yield* engine.syncAccount;
    if (next !== account) {
      account = next;
      yield* SubscriptionRef.set(agent, EMPTY_AGENT_SNAPSHOT);
    }
    if (next === null) return;
    yield* engine.follow(SHARES_TOPIC);
    yield* engine.follow(AGENT_TOPIC);
  }).pipe(Effect.withSpan("AgentSharesSync.signIn"));

  const readNow = (ref: TopicRef) => signIn.pipe(Effect.andThen(engine.readNow(ref)));
  const readBoth = signIn.pipe(
    Effect.andThen(engine.hint(SHARES_TOPIC)),
    Effect.andThen(engine.hint(AGENT_TOPIC)),
  );
  // A new follow is read without the digest, and an answer to the old one is no longer applied.
  const forget = Effect.gen(function* () {
    yield* engine.unfollow(SHARES_TOPIC);
    yield* engine.unfollow(AGENT_TOPIC);
    account = null;
    yield* SubscriptionRef.set(agent, EMPTY_AGENT_SNAPSHOT);
  }).pipe(Effect.withSpan("AgentSharesSync.forget"));

  return { engine, agent, signIn, readNow, readBoth, forget } satisfies AgentSharesSync;
});

export const make = Effect.fn("AgentSharesSync.make")(function* (input: {
  readonly engine: FwaiClientSyncShape;
  readonly relay: ManagedRelay.ManagedRelayClient["Service"];
  readonly session: ClientCapabilities.CloudSession["Service"];
  readonly connectivity: Connectivity.Connectivity["Service"];
  readonly applyShares: AgentSharesPorts["applyShares"];
  readonly legacyShares: AgentSharesPorts["legacyShares"];
  readonly sharesFailed: AgentSharesPorts["sharesFailed"];
}) {
  const { engine, relay, session, connectivity } = input;
  const fixture = engine.fixture;
  if (fixture !== undefined) {
    return yield* build(engine, {
      online: fixture.online,
      applyShares: input.applyShares,
      legacyShares: Effect.flatMap(fixture.legacyShares, input.applyShares),
      sharesFailed: input.sharesFailed,
      legacyAgent: fixture.legacyAgent,
      legacyOperation: fixture.legacyOperation,
    });
  }
  if (!engine.open) return null;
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

  return yield* build(engine, {
    online: Effect.map(connectivity.status, (status) => status !== "offline"),
    applyShares: input.applyShares,
    legacyShares: input.legacyShares,
    sharesFailed: input.sharesFailed,
    legacyAgent,
    legacyOperation,
  });
});
