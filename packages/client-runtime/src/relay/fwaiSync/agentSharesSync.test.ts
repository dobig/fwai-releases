import { describe, expect, it } from "@effect/vitest";
import {
  AgentRequestId,
  EnvironmentId,
  ThreadId,
  type AgentRequest,
  type AgentRequestStatus,
} from "@t3tools/contracts";
import {
  RelayClientSyncClosedError,
  defineRelayClientTopic,
  defineRelayMessageType,
  type RelayClientAgentValue,
  type RelayClientSyncRequest,
  type RelayClientSyncResponse,
} from "@t3tools/contracts/fwai/relayApi";
import type { RelaySharedThread } from "@t3tools/contracts/relay";
import type { FwaiStage } from "@t3tools/shared/fwaiDesktopIdentity";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Random from "effect/Random";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { TestClock } from "effect/testing";

import type { ConnectionCatalogEntry } from "../../connection/catalog.ts";
import * as Connectivity from "../../connection/connectivity.ts";
import {
  ConnectionBlockedError,
  RelayConnectionTarget,
  type NetworkStatus,
} from "../../connection/model.ts";
import * as EnvironmentRegistry from "../../connection/registry.ts";
import * as ConnectionWakeups from "../../connection/wakeups.ts";
import * as ClientCapabilities from "../../platform/capabilities.ts";
import * as ManagedRelay from "../managedRelay.ts";
import * as RelayPersonalAgent from "../personalAgent.ts";
import * as SharedThreadEvents from "../sharedThreadEvents.ts";
import * as RelaySharedThreads from "../sharedThreads.ts";
import { ClientSyncEnvironment } from "./agentSharesSync.ts";
import { operationHandler, topicHandler, type OperationOutcome } from "./clientSyncEngine.ts";
import * as FwaiClientSync from "./clientSyncService.ts";

// Shares and the personal agent on the clients' message channel, through the real share and agent
// services and engine, against a small model of the relay entry: what one foreground reads, how a
// lost reply and a missing answer end, and when the old endpoints take over.

const OWNER_ENVIRONMENT = EnvironmentId.make("env-owner");
const REQUEST_ID = AgentRequestId.make("areq_1");

const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
/** A session token whose subject is the account, as the relay reads it. */
const TOKEN = `${b64({ alg: "EdDSA", typ: "JWT" })}.${b64({ sub: "usr_me" })}.sig`;

const sharedThread = (environmentId: EnvironmentId): RelaySharedThread => ({
  environmentId,
  threadId: ThreadId.make(`thread-${environmentId}`),
  title: "Shared",
  ownerSub: "usr_owner",
  role: "collaborator",
  targetKind: "project",
  online: true,
});

const agentRequest = (status: AgentRequestStatus): AgentRequest => ({
  id: REQUEST_ID,
  organizationId: "org-1",
  from: {
    accountId: "usr_bob",
    environmentId: EnvironmentId.make("env-bob"),
    threadId: ThreadId.make("bob-thread"),
    threadTitle: "fwai_code",
  },
  toAccountId: "usr_me",
  body: "Can you look at the build?",
  context: null,
  status,
  proposal: null,
  decision: null,
  execution: null,
  reply: null,
  forwardedFrom: null,
  forwardedTo: null,
  createdAt: "2026-12-28T00:00:00.000Z",
  updatedAt: "2026-12-28T00:00:00.000Z",
  expiresAt: "2027-01-04T00:00:00.000Z",
});

const sharedEntry = (environmentId: EnvironmentId): ConnectionCatalogEntry => ({
  target: new RelayConnectionTarget({ environmentId, label: environmentId, shared: true }),
  profile: Option.none(),
  enabled: true,
});

/** A chat-like feature on the other engine (FwaiClientSync): lists and messages kept offline. */
const ChatList = defineRelayClientTopic({
  topic: "test.list",
  kind: "whole",
  body: Schema.Struct({ v: Schema.Number }),
});
const ChatSend = defineRelayMessageType({
  type: "test.chat",
  latest: false,
  maxTtlSeconds: 24 * 60 * 60,
  body: Schema.Struct({ clientMessageId: Schema.String }),
});

/** The relay entry as far as these topics and operations go; receipts by message id. */
interface RelayModel {
  /** `closed`: the relay's own closed entry; `missing`: an older relay's bare 404. */
  mode: "open" | "closed" | "missing" | "unsupported";
  shares: ReadonlyArray<RelaySharedThread>;
  agent: RelayClientAgentValue;
  failShares: boolean;
  failAgent: boolean;
  /** What every `test.list` key holds, and the keys whose reads fail. */
  chat: number;
  readonly failChat: Set<string>;
  /** Runs the request, then fails its reply, so the client never hears the answer. */
  loseReplies: number;
  /** Runs the request, then waits for this before answering. */
  hold: Deferred.Deferred<void> | null;
  /** Told when the next request reaches the relay. */
  arrived: Deferred.Deferred<void> | null;
  readonly receipts: Map<string, RelayClientSyncResponse["results"][number]>;
  readonly requests: Array<RelayClientSyncRequest>;
  decisions: number;
  readonly legacy: Record<"shares" | "agent" | "decide", number>;
}

const failedReply = () =>
  new ManagedRelay.ManagedRelayRequestFailedError({
    action: "call relay chat",
    transportFailed: true,
    cause: null,
  });

const answer = (model: RelayModel, request: RelayClientSyncRequest): RelayClientSyncResponse => {
  const results: Array<RelayClientSyncResponse["results"][number]> = [];
  for (const raw of request.send) {
    const message = raw as {
      readonly id: string;
      readonly type: string;
      readonly ttlSeconds: number;
      readonly body: { readonly requestId: string };
    };
    const known = model.receipts.get(message.id);
    if (known !== undefined) {
      results.push(known);
      continue;
    }
    if (model.mode === "unsupported") {
      results.push({ id: message.id, refused: "unsupported" } as never);
      continue;
    }
    if (message.type === ChatSend.type) {
      const sent = { id: message.id } as never;
      model.receipts.set(message.id, sent);
      results.push(sent);
      continue;
    }
    let result: RelayClientSyncResponse["results"][number];
    if (message.ttlSeconds === 0) {
      result = { id: message.id, refused: "expired" } as never;
    } else {
      model.decisions += 1;
      model.agent = {
        ...model.agent,
        inbox: model.agent.inbox.map((entry) =>
          entry.id === message.body.requestId ? { ...entry, status: "rejected" } : entry,
        ),
      };
      result = { id: message.id } as never;
    }
    model.receipts.set(message.id, result);
    results.push(result);
  }
  const receive: Array<unknown> = [];
  const pending: Array<RelayClientSyncResponse["pending"][number]> = [];
  const unsupported = new Set<string>();
  for (const item of request.have) {
    if (model.mode === "unsupported") {
      unsupported.add(item.topic);
      continue;
    }
    if (item.topic === ChatList.topic) {
      if (model.failChat.has(item.key)) {
        pending.push({ topic: item.topic, key: item.key, failed: true });
        continue;
      }
      const pos = String(model.chat);
      if (item.pos !== pos) {
        receive.push({ topic: item.topic, key: item.key, pos, body: { v: model.chat } });
      }
      continue;
    }
    if (
      (item.topic === "shares" && model.failShares) ||
      (item.topic === "agent" && model.failAgent)
    ) {
      pending.push({ topic: item.topic, key: item.key, failed: true });
      continue;
    }
    const body = item.topic === "shares" ? { threads: model.shares } : model.agent;
    const pos = JSON.stringify(body);
    if (item.pos !== pos) receive.push({ topic: item.topic, key: item.key, pos, body });
  }
  return { results, receive, unsupported: [...unsupported], pending };
};

const makeHarness = Effect.fn("AgentSharesSyncTest.makeHarness")(function* (input: {
  readonly environment: FwaiStage;
  readonly entries?: ReadonlyArray<ConnectionCatalogEntry>;
}) {
  const model: RelayModel = {
    mode: "open",
    shares: [],
    agent: { inbox: [agentRequest("pending")], outbox: [], agent: null, blocked: [] },
    failShares: false,
    failAgent: false,
    chat: 1,
    failChat: new Set(),
    loseReplies: 0,
    hold: null,
    arrived: null,
    receipts: new Map(),
    requests: [],
    decisions: 0,
    legacy: { shares: 0, agent: 0, decide: 0 },
  };
  const online = yield* SubscriptionRef.make<NetworkStatus>("online");
  /** Each network notice the platform sends, repeats included. */
  const network = yield* Queue.unbounded<NetworkStatus>();
  const signedIn = { value: true };
  /** Holds every sign-in read until it opens, as a slow keychain would. */
  const tokenGate = { value: null as Deferred.Deferred<void> | null };
  const connections = yield* Queue.unbounded<SharedThreadEvents.SharedThreadEventsHandlers>();
  const wakeups = yield* Queue.unbounded<ConnectionWakeups.ConnectionWakeup>();
  const entries = yield* SubscriptionRef.make<ReadonlyMap<EnvironmentId, ConnectionCatalogEntry>>(
    new Map((input.entries ?? []).map((item) => [item.target.environmentId, item])),
  );
  const removed: Array<EnvironmentId> = [];
  const registry = EnvironmentRegistry.EnvironmentRegistry.of({
    entries,
    register: () => Effect.succeed(true),
    remove: (environmentId: EnvironmentId) =>
      SubscriptionRef.update(entries, (current) => {
        removed.push(environmentId);
        const next = new Map(current);
        next.delete(environmentId);
        return next;
      }),
  } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]);
  const unused = () => Effect.die("unused");
  const relay = {
    relayUrl: "https://relay.example.test",
    listSharedThreads: () => Effect.sync(() => ((model.legacy.shares += 1), model.shares)),
    authorizeSharedThreadEvents: () =>
      Effect.succeedSome("wss://relay.example.test/v1/shared-threads/events"),
    listOrgShareRequests: () => Effect.succeed([]),
    listAgentRequests: () =>
      Effect.sync(() => {
        model.legacy.agent += 1;
        return { inbox: model.agent.inbox, outbox: model.agent.outbox };
      }),
    getAgent: () => Effect.succeed({ agent: model.agent.agent, blocked: model.agent.blocked }),
    decideAgentRequest: (call: { readonly requestId: string }) =>
      Effect.sync(() => {
        model.legacy.decide += 1;
        return { ...agentRequest("rejected"), id: call.requestId as AgentRequest["id"] };
      }),
    chatCall: (call: {
      readonly request: {
        readonly group?: string;
        readonly call: (
          client: unknown,
          headers: unknown,
        ) => Effect.Effect<unknown, ManagedRelay.ManagedRelayClientError>;
      };
    }) =>
      call.request.call(
        {
          syncClientMessages: ({ payload }: { readonly payload: RelayClientSyncRequest }) =>
            Effect.gen(function* () {
              model.requests.push(payload);
              if (model.arrived !== null) yield* Deferred.succeed(model.arrived, undefined);
              if (model.mode === "closed") {
                return yield* new ManagedRelay.ManagedRelayRequestFailedError({
                  action: "call relay chat",
                  cause: new RelayClientSyncClosedError({}),
                });
              }
              if (model.mode === "missing") {
                return yield* new ManagedRelay.ManagedRelayRequestFailedError({
                  action: "call relay chat",
                  cause: null,
                  status: 404,
                });
              }
              const response = answer(model, payload);
              if (model.hold !== null) yield* Deferred.await(model.hold);
              if (model.loseReplies > 0) {
                model.loseReplies -= 1;
                return yield* failedReply();
              }
              return response;
            }),
        },
        { authorization: "DPoP token", dpop: "proof" },
      ),
    resetTokenCache: Effect.void,
  };
  const deps = Layer.mergeAll(
    Layer.succeed(
      ManagedRelay.ManagedRelayClient,
      new Proxy(relay, {
        get: (target, key) => (key in target ? target[key as keyof typeof target] : unused),
      }) as unknown as ManagedRelay.ManagedRelayClient["Service"],
    ),
    Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, registry),
    Layer.succeed(
      ClientCapabilities.CloudSession,
      ClientCapabilities.CloudSession.of({
        identity: Effect.succeedSome({ accountId: "usr_me" }),
        clerkToken: Effect.suspend(() =>
          (tokenGate.value === null ? Effect.void : Deferred.await(tokenGate.value)).pipe(
            Effect.andThen(
              signedIn.value
                ? Effect.succeed(TOKEN)
                : Effect.fail(
                    new ConnectionBlockedError({ reason: "authentication", detail: "Signed out." }),
                  ),
            ),
          ),
        ),
      }),
    ),
    Layer.succeed(
      Connectivity.Connectivity,
      Connectivity.Connectivity.of({
        status: SubscriptionRef.get(online),
        changes: Stream.fromQueue(network),
      }),
    ),
    Layer.succeed(
      ConnectionWakeups.ConnectionWakeups,
      ConnectionWakeups.ConnectionWakeups.of({ changes: Stream.fromQueue(wakeups) }),
    ),
    Layer.succeed(SharedThreadEvents.SharedThreadEventsSocket, {
      connect: (_url, handlers) =>
        Queue.offer(connections, handlers).pipe(Effect.andThen(Effect.never)),
    }),
    Layer.succeed(Random.Random, { nextIntUnsafe: () => 0, nextDoubleUnsafe: () => 0.5 }),
    Layer.succeed(ClientSyncEnvironment, input.environment),
  );
  const layer = RelayPersonalAgent.layer.pipe(
    Layer.provideMerge(RelaySharedThreads.layer),
    Layer.provide(deps),
  );
  return { model, online, network, signedIn, tokenGate, connections, wakeups, removed, layer };
});

type Harness = Effect.Success<ReturnType<typeof makeHarness>>;

/** Lets forked handlers run, then waits until the engine has nothing left to do. */
const drain = Effect.gen(function* () {
  for (let round = 0; round < 3; round += 1) {
    for (let step = 0; step < 50; step += 1) yield* Effect.yieldNow;
    const shared = yield* RelaySharedThreads.RelaySharedThreads;
    if (shared.agentSync !== null) yield* shared.agentSync.engine.idle;
    yield* (yield* FwaiClientSync.FwaiClientSync).idle;
  }
});

const opened = (harness: Harness) =>
  Effect.gen(function* () {
    const connection = yield* Queue.take(harness.connections);
    yield* connection.onOpen;
    yield* drain;
    return connection;
  });

const services = Effect.all({
  shared: RelaySharedThreads.RelaySharedThreads,
  agent: RelayPersonalAgent.RelayPersonalAgent,
});

const inboxStatus = (agent: RelayPersonalAgent.RelayPersonalAgent["Service"]) =>
  SubscriptionRef.get(agent.state).pipe(Effect.map((state) => state.inbox[0]?.status));

describe("shares and the personal agent on the message channel", () => {
  it.effect("one foreground reads each topic once when nothing changed", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ environment: "dev" });
      yield* Effect.gen(function* () {
        const { shared, agent } = yield* services;
        harness.model.shares = [sharedThread(OWNER_ENVIRONMENT)];
        yield* opened(harness);
        // Signing in follows both topics and the channel opening reads them: one request.
        expect(harness.model.requests).toHaveLength(1);
        expect((yield* SubscriptionRef.get(shared.state)).threads).toEqual(harness.model.shares);
        expect((yield* SubscriptionRef.get(agent.state)).loaded).toBe(true);

        harness.model.requests.length = 0;
        yield* Queue.offer(harness.wakeups, "application-active");
        yield* drain;
        expect(harness.model.requests).toHaveLength(1);
        const [read] = harness.model.requests;
        expect(read!.have.map((item) => item.topic).toSorted()).toEqual(["agent", "shares"]);
        expect(read!.have.every((item) => item.pos !== undefined)).toBe(true);
        expect(harness.model.legacy).toEqual({ shares: 0, agent: 0, decide: 0 });
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect("a hint that comes while a read is out is read once that read ends", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ environment: "dev" });
      yield* Effect.gen(function* () {
        const { agent } = yield* services;
        const connection = yield* opened(harness);
        harness.model.requests.length = 0;

        const hold = yield* Deferred.make<void>();
        const arrived = yield* Deferred.make<void>();
        harness.model.hold = hold;
        harness.model.arrived = arrived;
        yield* Queue.offer(harness.wakeups, "application-active");
        yield* Deferred.await(arrived);
        expect(harness.model.requests).toHaveLength(1);
        // The read already left with the old list; the request is answered meanwhile.
        harness.model.agent = {
          ...harness.model.agent,
          inbox: [agentRequest("accepted")],
        };
        yield* connection.onHint({ type: "agent-requests-changed" });
        harness.model.hold = null;
        yield* Deferred.succeed(hold, undefined);
        yield* drain;
        expect(yield* inboxStatus(agent)).toBe("accepted");
        expect(harness.model.requests).toHaveLength(2);
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect("a decision whose reply was lost is sent again once, with the same id", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ environment: "dev" });
      yield* Effect.gen(function* () {
        const { agent } = yield* services;
        yield* opened(harness);
        harness.model.requests.length = 0;
        harness.model.loseReplies = 1;
        const deciding = yield* agent
          .decide({ requestId: REQUEST_ID, decision: { decision: "reject" } })
          .pipe(Effect.forkChild({ startImmediately: true }));
        yield* drain;
        yield* TestClock.adjust("1 second");
        yield* drain;
        const decided = yield* Fiber.join(deciding);
        expect(decided?.status).toBe("rejected");
        expect(yield* inboxStatus(agent)).toBe("rejected");
        expect(harness.model.decisions).toBe(1);
        const sends = harness.model.requests.flatMap((request) =>
          request.send.map((message) => (message as { readonly id: string }).id),
        );
        expect(sends).toHaveLength(2);
        expect(new Set(sends).size).toBe(1);
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect("no answer within the ttl is unknown, not failed; the closing send settles it", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ environment: "dev" });
      yield* Effect.gen(function* () {
        const { agent } = yield* services;
        yield* opened(harness);
        harness.model.loseReplies = Number.POSITIVE_INFINITY;
        const deciding = yield* agent
          .decide({ requestId: REQUEST_ID, decision: { decision: "reject" } })
          .pipe(Effect.forkChild({ startImmediately: true }));
        for (let second = 0; second < 61; second += 1) {
          yield* drain;
          yield* TestClock.adjust("1 second");
        }
        const exit = yield* Fiber.await(deciding);
        expect(Exit.isFailure(exit) && Exit.findErrorOption(exit)).toMatchObject(
          Option.some({ _tag: "ClientOperationUnknown" }),
        );
        // It ran once on the relay; the closing send finds that receipt and reads the result back.
        harness.model.loseReplies = 0;
        yield* TestClock.adjust("1 minute");
        yield* drain;
        expect(harness.model.decisions).toBe(1);
        expect(yield* inboxStatus(agent)).toBe("rejected");
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect("without a network a decision is refused at once and never sent", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ environment: "dev" });
      yield* Effect.gen(function* () {
        const { agent } = yield* services;
        yield* opened(harness);
        harness.model.requests.length = 0;
        yield* SubscriptionRef.set(harness.online, "offline");
        const exit = yield* agent
          .decide({ requestId: REQUEST_ID, decision: { decision: "reject" } })
          .pipe(Effect.exit);
        expect(Exit.findErrorOption(exit)).toMatchObject(
          Option.some({ _tag: "ClientOperationOffline" }),
        );
        expect(harness.model.requests).toEqual([]);
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect("a failed read never removes a shared environment; a full list does", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        environment: "dev",
        entries: [sharedEntry(OWNER_ENVIRONMENT)],
      });
      yield* Effect.gen(function* () {
        harness.model.failShares = true;
        const connection = yield* opened(harness);
        yield* TestClock.adjust("5 seconds");
        yield* drain;
        expect(harness.model.requests.length).toBeGreaterThan(1);
        expect(harness.removed).toEqual([]);

        harness.model.failShares = false;
        yield* connection.onHint({ type: "shares-changed" });
        yield* drain;
        expect(harness.removed).toEqual([OWNER_ENVIRONMENT]);
      }).pipe(Effect.provide(harness.layer));
    }),
  );
  it.effect("a failed agent read ends the first wait with an error; offline it adds none", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ environment: "dev" });
      yield* Effect.gen(function* () {
        const { agent } = yield* services;
        harness.model.failAgent = true;
        const connection = yield* opened(harness);
        const failed = yield* SubscriptionRef.get(agent.state);
        expect(failed.loaded).toBe(false);
        expect(Option.isSome(failed.error)).toBe(true);

        harness.model.failAgent = false;
        yield* connection.onHint({ type: "agent-requests-changed" });
        yield* drain;
        const read = yield* SubscriptionRef.get(agent.state);
        expect(read.loaded).toBe(true);
        expect(read.error).toEqual(Option.none());

        harness.model.failAgent = true;
        yield* SubscriptionRef.set(harness.online, "offline");
        const sent = harness.model.requests.length;
        yield* connection.onHint({ type: "agent-requests-changed" });
        yield* drain;
        expect(harness.model.requests.length).toBeGreaterThan(sent);
        expect((yield* SubscriptionRef.get(agent.state)).error).toEqual(Option.none());
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect("a reconnect while a foreground read is out reads once more after it", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ environment: "dev" });
      yield* Effect.gen(function* () {
        const { agent } = yield* services;
        yield* opened(harness);
        harness.model.requests.length = 0;

        const hold = yield* Deferred.make<void>();
        const arrived = yield* Deferred.make<void>();
        harness.model.hold = hold;
        harness.model.arrived = arrived;
        // Back after a long time away: a read starts, and the push channel is replaced.
        yield* Queue.offer(harness.wakeups, "application-active-long");
        yield* Deferred.await(arrived);
        const reconnected = yield* Queue.take(harness.connections);
        harness.model.agent = { ...harness.model.agent, inbox: [agentRequest("accepted")] };
        yield* reconnected.onOpen;
        harness.model.hold = null;
        yield* Deferred.succeed(hold, undefined);
        yield* drain;
        // The change made after the first read left is read by the one the reconnect asks for.
        expect(harness.model.requests).toHaveLength(2);
        expect(yield* inboxStatus(agent)).toBe("accepted");
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect("signing out while a read is out never shows the old account's shares", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ environment: "dev" });
      yield* Effect.gen(function* () {
        const { shared } = yield* services;
        yield* opened(harness);
        harness.model.shares = [sharedThread(OWNER_ENVIRONMENT)];

        const hold = yield* Deferred.make<void>();
        const arrived = yield* Deferred.make<void>();
        harness.model.hold = hold;
        harness.model.arrived = arrived;
        yield* Queue.offer(harness.wakeups, "application-active");
        yield* Deferred.await(arrived);
        harness.signedIn.value = false;
        const gate = yield* Deferred.make<void>();
        harness.tokenGate.value = gate;
        yield* Queue.offer(harness.wakeups, "credentials-changed");
        // The old read answers after the list is emptied and before the sign-in is known.
        yield* SubscriptionRef.changes(shared.state).pipe(
          Stream.filter((state) => !state.loaded),
          Stream.take(1),
          Stream.runDrain,
        );
        harness.model.hold = null;
        yield* Deferred.succeed(hold, undefined);
        yield* shared.agentSync!.engine.idle;
        harness.tokenGate.value = null;
        yield* Deferred.succeed(gate, undefined);
        yield* drain;
        expect((yield* SubscriptionRef.get(shared.state)).threads).toEqual([]);
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect("a decision before the push channel opens signs in and is sent", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ environment: "dev" });
      yield* Effect.gen(function* () {
        const { agent } = yield* services;
        const decided = yield* agent.decide({
          requestId: REQUEST_ID,
          decision: { decision: "reject" },
        });
        expect(decided?.status).toBe("rejected");
        expect(harness.model.decisions).toBe(1);
      }).pipe(Effect.provide(harness.layer));
    }),
  );
});

describe("the old endpoints take over", () => {
  it.effect("with the switch closed nothing calls the entry, and a decision runs once", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ environment: "prod" });
      yield* Effect.gen(function* () {
        const { shared, agent } = yield* services;
        expect(shared.agentSync).toBeNull();
        yield* opened(harness);
        yield* agent.decide({ requestId: REQUEST_ID, decision: { decision: "reject" } });
        yield* drain;
        expect(harness.model.requests).toEqual([]);
        expect(harness.model.legacy.shares).toBeGreaterThan(0);
        expect(harness.model.legacy.agent).toBeGreaterThan(0);
        expect(harness.model.legacy.decide).toBe(1);
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect("an older relay (404) reads the old way, and a decision it never saw runs once", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ environment: "dev" });
      yield* Effect.gen(function* () {
        const { agent } = yield* services;
        yield* opened(harness);
        harness.model.mode = "closed";
        const reads = harness.model.legacy.agent;
        const decided = yield* agent.decide({
          requestId: REQUEST_ID,
          decision: { decision: "reject" },
        });
        yield* drain;
        expect(decided?.status).toBe("rejected");
        expect(harness.model.legacy.decide).toBe(1);
        expect(harness.model.decisions).toBe(0);
        expect(harness.model.legacy.agent).toBeGreaterThan(reads);
        expect(yield* inboxStatus(agent)).toBe("rejected");
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect("topics and types the relay calls unsupported go the old way, once", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ environment: "dev" });
      yield* Effect.gen(function* () {
        const { shared, agent } = yield* services;
        harness.model.mode = "unsupported";
        harness.model.shares = [sharedThread(OWNER_ENVIRONMENT)];
        yield* opened(harness);
        expect((yield* SubscriptionRef.get(shared.state)).threads).toEqual(harness.model.shares);
        expect((yield* SubscriptionRef.get(agent.state)).loaded).toBe(true);
        expect(harness.model.legacy.shares).toBe(1);
        expect(harness.model.legacy.agent).toBe(1);

        yield* agent.decide({ requestId: REQUEST_ID, decision: { decision: "reject" } });
        yield* drain;
        expect(harness.model.legacy.decide).toBe(1);
        expect(harness.model.decisions).toBe(0);
      }).pipe(Effect.provide(harness.layer));
    }),
  );
});

const isChatRequest = (request: RelayClientSyncRequest) =>
  request.have.some((item) => item.topic === ChatList.topic) ||
  request.send.some((message) => (message as { readonly type: string }).type === ChatSend.type);

/** Requests each engine made: chat's and the shares-and-agent one's. */
const requestsByEngine = (model: RelayModel) => ({
  chat: model.requests.filter(isChatRequest).length,
  sharesAndAgent: model.requests.filter((request) => !isChatRequest(request)).length,
});

/** Follows two chat lists on the chat engine; `legacy` counts their reads the old way. */
const followChat = Effect.gen(function* () {
  const sync = yield* FwaiClientSync.FwaiClientSync;
  const seen = { values: new Map<string, number>(), legacy: 0 };
  sync.register([
    topicHandler({
      definition: ChatList,
      apply: ({ key, body }) => Effect.sync(() => void seen.values.set(key, body.v)),
      gone: () => Effect.void,
      legacy: () => Effect.sync(() => void (seen.legacy += 1)),
    }),
  ]);
  sync.registerOperations([
    operationHandler({
      definition: ChatSend,
      ttlSeconds: 24 * 60 * 60,
      queueOffline: true,
      legacyAfterUnknown: true,
      legacy: () => Effect.succeed<OperationOutcome>({ _tag: "Accepted" }),
    }),
  ]);
  yield* sync.follow({ topic: ChatList.topic, key: "a" });
  yield* sync.follow({ topic: ChatList.topic, key: "b" });
  yield* drain;
  return { sync, seen };
});

/** Network notices one at a time, each handled before the next, as a phone spreads them out. */
const notices = (harness: Harness, statuses: ReadonlyArray<NetworkStatus>) =>
  Effect.forEach(statuses, (status) =>
    SubscriptionRef.set(harness.online, status).pipe(
      Effect.andThen(Queue.offer(harness.network, status)),
      Effect.andThen(drain),
    ),
  );

describe("network notices and coming back (#1200)", () => {
  it.effect("one return from a long background reads each engine at most twice", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ environment: "dev" });
      yield* Effect.gen(function* () {
        const { shared, agent } = yield* services;
        // A screen on its first mount, before the push channel opens: the first read.
        yield* shared.refreshOnForeground;
        yield* drain;
        expect(requestsByEngine(harness.model)).toEqual({ chat: 0, sharesAndAgent: 1 });
        yield* opened(harness);
        yield* followChat;
        harness.model.requests.length = 0;

        // The wakeup, the network state the phone repeats on every return and path update, the
        // screens that read when the app comes forward, then the replaced push channel opening.
        yield* Queue.offer(harness.wakeups, "application-active-long");
        yield* drain;
        yield* notices(harness, ["online", "online", "online"]);
        yield* Effect.all([shared.refreshOnForeground, agent.refreshOnForeground], {
          concurrency: "unbounded",
        });
        yield* drain;
        const reconnected = yield* Queue.take(harness.connections);
        yield* reconnected.onOpen;
        yield* drain;

        expect(requestsByEngine(harness.model)).toEqual({ chat: 2, sharesAndAgent: 2 });
        expect(harness.model.legacy).toEqual({ shares: 0, agent: 0, decide: 0 });
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect("repeated network notices with nothing waiting send nothing", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ environment: "dev" });
      yield* Effect.gen(function* () {
        yield* opened(harness);
        const { seen } = yield* followChat;
        harness.model.requests.length = 0;

        yield* notices(harness, ["online", "online", "unknown", "online"]);
        expect(harness.model.requests).toEqual([]);
        expect(seen.legacy).toBe(0);
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect("the network coming back, or another network, reads everything a lost push hid", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ environment: "dev" });
      yield* Effect.gen(function* () {
        yield* opened(harness);
        const { seen } = yield* followChat;

        yield* notices(harness, ["offline"]);
        // Changed while offline; its push never arrived.
        harness.model.chat = 2;
        harness.model.requests.length = 0;
        yield* notices(harness, ["online"]);
        expect(requestsByEngine(harness.model)).toEqual({ chat: 1, sharesAndAgent: 0 });
        expect(harness.model.requests[0]!.have.map((item) => item.key).toSorted()).toEqual([
          "a",
          "b",
        ]);
        expect([...seen.values]).toEqual([
          ["a", 2],
          ["b", 2],
        ]);

        // Wi-Fi to cellular: the state stays online and the path changes.
        harness.model.chat = 3;
        harness.model.requests.length = 0;
        yield* Queue.offer(harness.wakeups, "network-changed");
        yield* notices(harness, ["online"]);
        expect(requestsByEngine(harness.model)).toEqual({ chat: 1, sharesAndAgent: 0 });
        expect([...seen.values]).toEqual([
          ["a", 3],
          ["b", 3],
        ]);
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect(
    "a repeated notice sends a failed read and an unanswered message now, nothing else",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness({ environment: "dev" });
        yield* Effect.gen(function* () {
          yield* opened(harness);
          const { sync, seen } = yield* followChat;

          // A read of `a` fails and waits out its backoff (the test clock never moves).
          harness.model.chat = 2;
          harness.model.failChat.add("a");
          yield* sync.hint({ topic: ChatList.topic, key: "a" });
          yield* drain;
          harness.model.failChat.clear();
          harness.model.requests.length = 0;
          yield* notices(harness, ["online"]);
          expect(harness.model.requests.map((request) => request.have)).toEqual([
            [{ topic: ChatList.topic, key: "a", pos: "1" }],
          ]);
          expect(seen.values.get("a")).toBe(2);
          expect(seen.values.get("b")).toBe(1);

          // A message whose reply was lost waits out the send backoff.
          harness.model.loseReplies = 1;
          const outcome = yield* sync.submit({
            type: ChatSend.type,
            key: "conv-1",
            body: { clientMessageId: "m1" },
          });
          yield* drain;
          harness.model.requests.length = 0;
          yield* notices(harness, ["online"]);
          expect(harness.model.requests).toHaveLength(1);
          expect(harness.model.requests[0]!.have).toEqual([]);
          expect(
            harness.model.requests[0]!.send.map((message) => (message as { body: unknown }).body),
          ).toEqual([{ clientMessageId: "m1" }]);
          expect(yield* outcome).toEqual({ _tag: "Accepted" });

          // A message held for the network, which went without a notice reaching this client.
          yield* SubscriptionRef.set(harness.online, "offline");
          const held = yield* sync.submit({
            type: ChatSend.type,
            key: "conv-1",
            body: { clientMessageId: "m2" },
          });
          yield* drain;
          harness.model.requests.length = 0;
          yield* notices(harness, ["online"]);
          expect(harness.model.requests.map((request) => request.have)).toEqual([[]]);
          expect(yield* held).toEqual({ _tag: "Accepted" });
        }).pipe(Effect.provide(harness.layer));
      }),
  );

  it.effect("after falling back to the old endpoints a repeated notice reads nothing", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ environment: "dev" });
      yield* Effect.gen(function* () {
        yield* opened(harness);
        const { sync, seen } = yield* followChat;
        harness.model.mode = "missing";
        yield* sync.hint({ topic: ChatList.topic, key: "a" });
        yield* drain;
        expect(seen.legacy).toBe(2);
        harness.model.requests.length = 0;

        yield* notices(harness, ["online", "online"]);
        expect(seen.legacy).toBe(2);
        expect(harness.model.requests).toEqual([]);

        // The network really coming back still reads the old way.
        yield* notices(harness, ["offline", "online"]);
        expect(seen.legacy).toBe(4);
      }).pipe(Effect.provide(harness.layer));
    }),
  );
});
