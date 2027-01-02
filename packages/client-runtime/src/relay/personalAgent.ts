import {
  AgentRequest as AgentRequestSchema,
  type AgentDecision,
  type AgentEnvironmentRecord,
  type AgentRequest,
} from "@t3tools/contracts";
import {
  RELAY_CLIENT_SYNC_ONLINE_TTL_SECONDS,
  RelayMessageRefusal,
  RelayClientAgentBlock,
  RelayClientAgentCancel,
  RelayClientAgentDecide,
  RelayClientAgentDisable,
  RelayClientRefusalReason,
  relayClientAgentKeys,
  type RelayClientAgentValue,
} from "@t3tools/contracts/fwai/relayApi";
import { RelayAgentStateResponse } from "@t3tools/contracts/relay";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import * as AgentSharesSync from "./fwaiSync/agentSharesSync.ts";
import {
  ClientOperationOffline,
  ClientOperationRefused,
  ClientOperationUnknown,
} from "./fwaiSync/clientOperationErrors.ts";
import type { OperationOutcome } from "./fwaiSync/clientSyncEngine.ts";
import * as ManagedRelay from "./managedRelay.ts";
import * as RelaySharedThreads from "./sharedThreads.ts";
import * as Connectivity from "../connection/connectivity.ts";
import { mapManagedRelayError } from "../connection/errors.ts";
import type { ConnectionAttemptError } from "../connection/model.ts";
import * as ClientCapabilities from "../platform/capabilities.ts";

/** The old endpoints' failures, and on the message channel no network, no answer or a refusal. */
export type PersonalAgentOperationError =
  | ManagedRelay.ManagedRelayClientError
  | ConnectionAttemptError
  | ClientOperationOffline
  | ClientOperationUnknown
  | ClientOperationRefused;

export interface RelayPersonalAgentState {
  /** Requests to this account's agent, newest first. */
  readonly inbox: ReadonlyArray<AgentRequest>;
  /** Requests this account sent. */
  readonly outbox: ReadonlyArray<AgentRequest>;
  readonly agent: AgentEnvironmentRecord | null;
  readonly blocked: ReadonlyArray<string>;
  /** The owner once turned the agent off by hand; undefined while nobody said, as an older relay. */
  readonly turnedOff?: boolean | undefined;
  readonly loaded: boolean;
  readonly error: Option.Option<ConnectionAttemptError>;
}

export const EMPTY_RELAY_PERSONAL_AGENT_STATE: RelayPersonalAgentState = {
  inbox: [],
  outbox: [],
  agent: null,
  blocked: [],
  loaded: false,
  error: Option.none(),
};

/**
 * The personal agent inbox (#22) as this account sees it, straight from the relay, so a person
 * can read and decide from any client while their agent environment is offline. The share push
 * channel hints when it changes.
 */
export class RelayPersonalAgent extends Context.Service<
  RelayPersonalAgent,
  {
    readonly state: SubscriptionRef.SubscriptionRef<RelayPersonalAgentState>;
    readonly refresh: Effect.Effect<void>;
    /** As `RelaySharedThreads.refreshOnForeground`, for the agent's inbox. */
    readonly refreshOnForeground: Effect.Effect<void>;
    /** The request as it is now; on the message channel, unknown when its read-back missed. */
    readonly decide: (input: {
      readonly requestId: string;
      readonly decision: AgentDecision;
    }) => Effect.Effect<AgentRequest | undefined, PersonalAgentOperationError>;
    readonly cancel: (
      requestId: string,
    ) => Effect.Effect<AgentRequest | undefined, PersonalAgentOperationError>;
    readonly setBlocked: (input: {
      readonly accountId: string;
      readonly blocked: boolean;
    }) => Effect.Effect<void, PersonalAgentOperationError>;
    readonly disable: Effect.Effect<void, PersonalAgentOperationError>;
    /** Colleagues who can be asked: same organization, an agent, not blocking this account. */
    readonly availability: (
      accountIds: ReadonlyArray<string>,
    ) => Effect.Effect<
      ReadonlyArray<string>,
      ManagedRelay.ManagedRelayClientError | ConnectionAttemptError
    >;
  }
>()("@t3tools/client-runtime/relay/personalAgent/RelayPersonalAgent") {}

/** Replaces one request in the lists it appears in. */
function withRequest<
  S extends {
    readonly inbox: ReadonlyArray<AgentRequest>;
    readonly outbox: ReadonlyArray<AgentRequest>;
  },
>(state: S, request: AgentRequest): S {
  const swap = (list: ReadonlyArray<AgentRequest>) =>
    list.some((entry) => entry.id === request.id)
      ? list.map((entry) => (entry.id === request.id ? request : entry))
      : list;
  return { ...state, inbox: swap(state.inbox), outbox: swap(state.outbox) };
}

const isRefusalReason = Schema.is(RelayClientRefusalReason);

/** What an operation on the message channel ended in, as the old endpoints' errors would. */
const settled = (
  outcome: OperationOutcome,
): Effect.Effect<unknown, PersonalAgentOperationError> => {
  switch (outcome._tag) {
    case "Accepted":
      return Effect.succeed(outcome.data);
    case "Refused":
      if (outcome.code === AgentSharesSync.LEGACY_FAILED) {
        return Effect.fail(outcome.data as PersonalAgentOperationError);
      }
      // Closed past its ttl: it did not run, but the person was never told it failed.
      if (outcome.code === RelayMessageRefusal.expired) {
        return Effect.fail(new ClientOperationUnknown());
      }
      return Effect.fail(
        new ClientOperationRefused({
          code: outcome.code,
          message: isRefusalReason(outcome.data) ? outcome.data.message : outcome.code,
        }),
      );
    case "Offline":
      return Effect.fail(new ClientOperationOffline());
    case "Unknown":
    case "Replaced":
    case "Dropped":
    case "Withdrawn":
      return Effect.fail(new ClientOperationUnknown());
  }
};

/**
 * The inbox on the message channel: the `agent` topic is the state, and every change goes out as an
 * operation that reads the topic back in the same request. An old endpoint the engine falls back to
 * answers with its own value, applied as before.
 */
export const onChannel = Effect.fn("RelayPersonalAgent.onChannel")(function* (
  sync: AgentSharesSync.AgentSharesSync,
  state: SubscriptionRef.SubscriptionRef<RelayPersonalAgentState>,
  availability: RelayPersonalAgent["Service"]["availability"],
) {
  yield* SubscriptionRef.changes(sync.agent).pipe(
    Stream.runForEach((snapshot) =>
      SubscriptionRef.set(
        state,
        Option.match(snapshot.value, {
          onNone: () => ({ ...EMPTY_RELAY_PERSONAL_AGENT_STATE, error: snapshot.error }),
          onSome: (value) => ({
            inbox: value.inbox,
            outbox: value.outbox,
            agent: value.agent,
            blocked: value.blocked,
            turnedOff: value.turnedOff,
            loaded: true,
            error: snapshot.error,
          }),
        }),
      ),
    ),
    Effect.forkScoped,
  );
  const patch = (change: (value: RelayClientAgentValue) => RelayClientAgentValue) =>
    SubscriptionRef.update(sync.agent, (snapshot) => ({
      ...snapshot,
      value: Option.map(snapshot.value, change),
    }));
  // Past its ttl without an answer the engine keeps closing it; the person hears "unknown" now.
  // That includes tries that never left (no sign-in): the engine does not report that per operation.
  const operate = (type: string, key: string, body: unknown) =>
    sync.signIn.pipe(
      Effect.andThen(sync.engine.send({ type, key, body })),
      Effect.timeoutOption(Duration.seconds(RELAY_CLIENT_SYNC_ONLINE_TTL_SECONDS)),
      Effect.flatMap(
        Option.match({
          onNone: () => Effect.fail(new ClientOperationUnknown()),
          onSome: settled,
        }),
      ),
    );
  /** An old endpoint's answer is applied here; the channel's was read back already. */
  const requestAfter = Effect.fn("RelayPersonalAgent.requestAfter")(function* (
    requestId: string,
    data: unknown,
  ) {
    if (isAgentRequest(data)) {
      yield* patch((value) => withRequest(value, data));
      return data;
    }
    const current = Option.getOrUndefined((yield* SubscriptionRef.get(sync.agent)).value);
    return [...(current?.inbox ?? []), ...(current?.outbox ?? [])].find(
      (request) => request.id === requestId,
    );
  });

  return RelayPersonalAgent.of({
    state,
    refresh: sync.readNow(AgentSharesSync.AGENT_TOPIC),
    refreshOnForeground: sync.signIn,
    decide: Effect.fn("RelayPersonalAgent.decide")(function* (input) {
      const data = yield* operate(
        RelayClientAgentDecide.type,
        relayClientAgentKeys.request(input.requestId),
        input,
      );
      return yield* requestAfter(input.requestId, data);
    }),
    cancel: Effect.fn("RelayPersonalAgent.cancel")(function* (requestId) {
      const data = yield* operate(
        RelayClientAgentCancel.type,
        relayClientAgentKeys.request(requestId),
        { requestId },
      );
      return yield* requestAfter(requestId, data);
    }),
    setBlocked: Effect.fn("RelayPersonalAgent.setBlocked")(function* (input) {
      const data = yield* operate(
        RelayClientAgentBlock.type,
        relayClientAgentKeys.block(input.accountId),
        input,
      );
      if (isAgentState(data)) yield* patch((value) => ({ ...value, blocked: data.blocked }));
    }),
    disable: Effect.gen(function* () {
      const data = yield* operate(RelayClientAgentDisable.type, relayClientAgentKeys.agent, {});
      if (isAgentState(data)) yield* patch((value) => ({ ...value, ...data }));
    }).pipe(Effect.withSpan("RelayPersonalAgent.disable")),
    availability,
  });
});

const isAgentRequest = Schema.is(AgentRequestSchema);
const isAgentState = Schema.is(RelayAgentStateResponse);

const make = Effect.fn("RelayPersonalAgent.make")(function* () {
  const relay = yield* ManagedRelay.ManagedRelayClient;
  const session = yield* ClientCapabilities.CloudSession;
  const connectivity = yield* Connectivity.Connectivity;
  const shared = yield* RelaySharedThreads.RelaySharedThreads;
  const state = yield* SubscriptionRef.make(EMPTY_RELAY_PERSONAL_AGENT_STATE);
  const lock = yield* Semaphore.make(1);
  const clerkToken = session.clerkToken;

  const refresh = lock
    .withPermits(1)(
      Effect.gen(function* () {
        if ((yield* connectivity.status) === "offline") return;
        const token = yield* Effect.result(clerkToken);
        if (token._tag === "Failure") {
          yield* SubscriptionRef.set(state, EMPTY_RELAY_PERSONAL_AGENT_STATE);
          return;
        }
        const result = yield* Effect.all([
          relay.listAgentRequests({ clerkToken: token.success }),
          relay.getAgent({ clerkToken: token.success }),
        ]).pipe(Effect.mapError(mapManagedRelayError), Effect.result);
        if (result._tag === "Failure") {
          yield* SubscriptionRef.update(state, (previous) => ({
            ...previous,
            error: Option.some(result.failure),
          }));
          return;
        }
        const [requests, agent] = result.success;
        yield* SubscriptionRef.set(state, {
          inbox: requests.inbox,
          outbox: requests.outbox,
          agent: agent.agent,
          blocked: agent.blocked,
          turnedOff: agent.turnedOff,
          loaded: true,
          error: Option.none(),
        });
      }),
    )
    .pipe(Effect.withSpan("RelayPersonalAgent.refresh"));

  const decide: RelayPersonalAgent["Service"]["decide"] = Effect.fn("RelayPersonalAgent.decide")(
    function* (input) {
      const request = yield* relay.decideAgentRequest({
        clerkToken: yield* clerkToken,
        ...input,
      });
      yield* SubscriptionRef.update(state, (current) => withRequest(current, request));
      return request;
    },
  );

  const cancel: RelayPersonalAgent["Service"]["cancel"] = Effect.fn("RelayPersonalAgent.cancel")(
    function* (requestId) {
      const request = yield* relay.cancelAgentRequest({
        clerkToken: yield* clerkToken,
        requestId,
      });
      yield* SubscriptionRef.update(state, (current) => withRequest(current, request));
      return request;
    },
  );

  const setBlocked: RelayPersonalAgent["Service"]["setBlocked"] = Effect.fn(
    "RelayPersonalAgent.setBlocked",
  )(function* (input) {
    const response = yield* relay.setAgentBlocked({
      clerkToken: yield* clerkToken,
      ...input,
    });
    yield* SubscriptionRef.update(state, (current) => ({ ...current, blocked: response.blocked }));
  });

  const disable: RelayPersonalAgent["Service"]["disable"] = Effect.gen(function* () {
    const response = yield* relay.disableAgent({ clerkToken: yield* clerkToken });
    yield* SubscriptionRef.update(state, (current) => ({
      ...current,
      agent: response.agent,
      turnedOff: response.turnedOff,
    }));
  }).pipe(Effect.withSpan("RelayPersonalAgent.disable"));

  const availability: RelayPersonalAgent["Service"]["availability"] = Effect.fn(
    "RelayPersonalAgent.availability",
  )(function* (accountIds) {
    if (accountIds.length === 0) return [];
    return yield* relay.agentAvailability({ clerkToken: yield* clerkToken, accountIds });
  });

  if (shared.agentSync !== null) {
    return yield* onChannel(shared.agentSync, state, availability);
  }

  yield* SubscriptionRef.changes(shared.agentRevision).pipe(
    Stream.runForEach(() => refresh),
    Effect.forkScoped,
  );

  return RelayPersonalAgent.of({
    state,
    refresh,
    refreshOnForeground: refresh,
    decide,
    cancel,
    setBlocked,
    disable,
    availability,
  });
});

const relayLayer = Layer.effect(RelayPersonalAgent, make());

/**
 * The inbox from somewhere other than the relay, in place of `relayLayer`. Only dev builds set it,
 * to the local chat fixture (fixtures/fwaiPersonalAgentFixture.ts); nothing does in production.
 */
export class PersonalAgentLayerOverride extends Context.Reference<
  Layer.Layer<RelayPersonalAgent, never, RelaySharedThreads.RelaySharedThreads> | undefined
>("@t3tools/client-runtime/relay/personalAgent/PersonalAgentLayerOverride", {
  defaultValue: () => undefined,
}) {}

export const layer = Layer.unwrap(
  Effect.gen(function* (): Effect.fn.Return<typeof relayLayer> {
    const override = yield* PersonalAgentLayerOverride;
    return override ?? relayLayer;
  }),
);
