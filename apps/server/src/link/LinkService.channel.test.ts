import { assert, it } from "@effect/vitest";
import * as NodeCryptoLayer from "@effect/platform-node/NodeCrypto";
import {
  EnvironmentId,
  EventId,
  LinkChainId,
  LinkGroupId,
  MessageId,
  NodeId,
  type OrchestrationV2Run,
  ThreadId,
} from "@t3tools/contracts";
import type { LinkGroupView, LinkTaskBody } from "@t3tools/contracts/fwai/relayApi";
import type {
  RelayLinkDelivery,
  RelayLinkEnvelope,
  RelayLinkEnvelopeBody,
  RelayLinkReceipt,
} from "@t3tools/contracts/relay";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Result from "effect/Result";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as LinkChannelPort from "../fwai/relayMessages/link/LinkChannelPort.ts";
import { ShareAcceptedSignal } from "../fwai/relayMessages/share/ShareAcceptedSignal.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import {
  inEnvironmentDatabase,
  layerEnvironment,
  seedThread,
  sendUserMessage,
} from "../orchestration-v2/fwai/fwaiRuntime.testkit.ts";
import { linkPeerId } from "./LinkDecider.ts";
import * as LinkRelay from "./LinkRelay.ts";
import * as LinkService from "./LinkService.ts";
import * as LinkStore from "./LinkStore.ts";

// Thread links over the message channel: a task a silent peer may still take waits queued under
// its deadline, the deadline syncs before it fails anything, and the old path stays as it was.

const organization = { id: "org_1", role: "member" as const, projectIds: [] };

type Sent =
  | LinkChannelPort.LinkOutgoing
  | {
      readonly type: "link.task";
      readonly body: Omit<LinkTaskBody, "relay" | "view"> & { readonly view?: LinkGroupView };
    };

/** A delivery waiting at an end; one that fails waits for the next sync, as the channel retries. */
type Delivery = Effect.Effect<void, LinkChannelPort.LinkInboundRetry>;

/** One environment's end of the channel in miniature. Its markers outlive restarts. */
interface ChannelEnd {
  open: boolean;
  /** False: a sync fails, as with no network. */
  online: boolean;
  /** An old version: tasks are "unsupported", other messages go the old way. */
  old: boolean;
  /** Asleep or not syncing: what is sent here waits until this end syncs. */
  held: boolean;
  readonly markers: Map<string, LinkChannelPort.LinkPendingTask>;
  readonly sent: Array<Sent>;
  readonly inbox: Array<Delivery>;
  readonly waits: Array<Duration.Input>;
  readonly settles: Queue.Queue<string>;
  live: Instance | undefined;
}

/** What one LinkService instance sees of its end; a crash or restart retires it. */
interface Instance {
  alive: boolean;
  readonly events: Queue.Queue<LinkChannelPort.LinkChannelEvent>;
  readonly synced: Queue.Queue<void>;
  readonly reconcile: Queue.Queue<void>;
}

type Inside = <A, E>(effect: Effect.Effect<A, E, EnvironmentServices>) => Effect.Effect<A, E>;

interface Net {
  readonly owners: Record<string, string>;
  readonly ends: Map<string, ChannelEnd>;
  readonly inside: Map<string, Inside>;
  /** The old HTTP path. */
  readonly http: {
    readonly online: Set<string>;
    readonly receivers: Map<
      string,
      (delivery: RelayLinkDelivery) => Effect.Effect<RelayLinkReceipt>
    >;
    readonly sent: Array<RelayLinkEnvelope>;
    calls: number;
  };
  /** Runs while an assignment waits for its answer. */
  beforeAnswer?: ((taskId: string) => Effect.Effect<void>) | undefined;
  /** The relay's final refusal of a message, if any. */
  refuse?: ((message: LinkChannelPort.LinkOutgoing) => string | undefined) | undefined;
  /** Runs after each message is sent, and delivered unless held. */
  watch?: ((message: Sent) => Effect.Effect<void>) | undefined;
}

const makeNet = (owners: Record<string, string>): Net => ({
  owners,
  ends: new Map(),
  inside: new Map(),
  http: { online: new Set(), receivers: new Map(), sent: [], calls: 0 },
});

const relationOf = (net: Net, from: string, to: string) =>
  net.owners[from] === net.owners[to] ? ("same_account" as const) : ("shared" as const);

const infoOf = (net: Net, from: string, to: string): LinkChannelPort.LinkInboundInfo => ({
  relay: {
    relation: relationOf(net, from, to),
    actingOrganization: organization,
    senderPublicKey: `key:${from}`,
  },
});

interface Addressed {
  readonly linkId: LinkGroupId;
  readonly sender: { readonly environmentId: EnvironmentId; readonly threadId: ThreadId };
  readonly target: { readonly environmentId: EnvironmentId; readonly threadId: ThreadId };
}

/** What the channel hands LinkService: the old delivery, with the relay's word on the sender. */
const deliveryOf = (net: Net, at: Addressed, body: RelayLinkEnvelopeBody): RelayLinkDelivery => ({
  id: `${body.kind}:${at.linkId}`,
  linkId: at.linkId,
  sender: at.sender,
  target: at.target,
  body,
  actingAccountId: net.owners[at.sender.environmentId]!,
  actingOrganization: organization,
  relation: relationOf(net, at.sender.environmentId, at.target.environmentId),
  receivedAt: "2026-12-29T00:00:00.000Z",
});

const viewBody = (view: LinkGroupView): RelayLinkEnvelopeBody => ({
  kind: "member-joined",
  linkName: view.linkName,
  status: view.status,
  members: [...view.members],
  version: view.version,
});

/** A channel message as the old envelope body carries it. */
const envelopeBody = (message: LinkChannelPort.LinkOutgoing): RelayLinkEnvelopeBody | null => {
  switch (message.type) {
    case "link.view":
      return message.body.view === null
        ? {
            kind: "member-left",
            ...(message.body.reason === undefined ? {} : { reason: message.body.reason }),
          }
        : viewBody(message.body.view);
    case "link.membership":
      return message.body.held
        ? { kind: "member-held", version: message.body.version }
        : {
            kind: "member-left",
            ...(message.body.reason === undefined ? {} : { reason: message.body.reason }),
          };
    case "link.cancel":
      return { kind: "cancel", taskId: message.body.taskId, stoppedBy: message.body.stoppedBy };
    case "link.status":
      return {
        kind: "status",
        taskId: message.body.taskId,
        state: message.body.state,
        ...(message.body.ask === true ? { ask: true as const } : {}),
      };
    case "link.result":
      return {
        kind: "result",
        taskId: message.body.taskId,
        outcome: message.body.outcome,
        text: message.body.text,
        ...(message.body.stoppedBy === undefined ? {} : { stoppedBy: message.body.stoppedBy }),
      };
    case "link.activity": {
      const entry = message.body.entries.at(-1);
      return entry === undefined ? null : { kind: "activity", entry };
    }
    case "link.answer":
      return null;
  }
};

const handlersOf = (net: Net, env: string) =>
  net.inside.get(env)!(LinkChannelPort.LinkInbound.use((inbound) => inbound.handlers)).pipe(
    Effect.orDie,
  );

/** Hands something to an end at once, or into its inbox while it is held or when it fails. */
const deliverTo = (net: Net, env: string, delivery: Delivery) =>
  Effect.suspend(() => {
    const end = net.ends.get(env)!;
    if (end.held) {
      end.inbox.push(delivery);
      return Effect.void;
    }
    return delivery.pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("A channel delivery failed; it waits for the next sync", { cause }).pipe(
          Effect.andThen(Effect.sync(() => end.inbox.push(delivery))),
        ),
      ),
    );
  });

/** Runs what waited for an end, in order (or as `order` puts it). */
const drain = (
  net: Net,
  env: string,
  order: (items: ReadonlyArray<Delivery>) => ReadonlyArray<Delivery> = (items) => items,
) =>
  Effect.gen(function* () {
    const end = net.ends.get(env)!;
    for (const delivery of order(end.inbox.splice(0))) {
      yield* delivery.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("A channel delivery failed again", { cause }).pipe(
            Effect.andThen(Effect.sync(() => end.inbox.push(delivery))),
          ),
        ),
      );
    }
  });

/** A successful sync: what waited is delivered, then LinkService hears of it. */
const sync = (net: Net, env: string) =>
  drain(net, env).pipe(
    Effect.andThen(Effect.suspend(() => Queue.offer(net.ends.get(env)!.live!.synced, undefined))),
  );

const portOf = (
  net: Net,
  env: string,
  instance: Instance,
): LinkChannelPort.LinkChannelPortService => {
  const end = net.ends.get(env)!;
  const closed = () => !instance.alive || !end.open;
  return {
    open: Effect.sync(() => !closed()),
    sendTask: (input) =>
      Effect.gen(function* () {
        if (closed()) return yield* new LinkChannelPort.LinkChannelError({ reason: "closed" });
        yield* input.record;
        const taskId = input.task.task.taskId;
        const from = input.task.sender;
        const to = input.task.target;
        const createdAtMs = DateTime.toEpochMillis(yield* DateTime.now);
        end.markers.set(taskId, { taskId, createdAtMs, current: true });
        end.sent.push({
          type: "link.task",
          body: { ...input.task, ...(input.view === undefined ? {} : { view: input.view }) },
        });
        const target = net.ends.get(to.environmentId)!;
        const wait: { ended: boolean; answer?: LinkChannelPort.LinkTaskAnswer } = {
          ended: false,
        };
        const answerBack = (receipt: RelayLinkReceipt) =>
          deliverTo(
            net,
            from.environmentId,
            Effect.gen(function* () {
              end.markers.delete(taskId);
              const answer: LinkChannelPort.LinkTaskAnswer = {
                linkId: input.task.linkId,
                sender: to,
                target: from,
                taskId,
                accepted: receipt.accepted,
                ...(receipt.code === undefined ? {} : { code: receipt.code }),
                ...(receipt.message === undefined ? {} : { message: receipt.message }),
                ...(receipt.requiresApproval === undefined
                  ? {}
                  : { requiresApproval: receipt.requiresApproval }),
              };
              if (wait.ended) {
                yield* Queue.offer(end.live!.events, { _tag: "LateAnswer", answer });
              } else {
                wait.answer = answer;
              }
            }),
          );
        // The assignee: its run first, then the home's view, then the task.
        const take = Effect.gen(function* () {
          const handlers = yield* handlersOf(net, to.environmentId);
          const delivery = deliveryOf(net, input.task, { kind: "task", ...input.task.task });
          const info = infoOf(net, from.environmentId, to.environmentId);
          const again = yield* handlers.existing(delivery, info);
          if (again !== null) return yield* answerBack(again);
          if (input.view !== undefined) {
            yield* handlers.applyView(deliveryOf(net, input.task, viewBody(input.view)), {
              ...info,
              version: input.view.version,
            });
          }
          yield* answerBack(yield* handlers.receive(delivery, info));
        });
        return {
          answer: (waitFor: Duration.Input) =>
            Effect.gen(function* () {
              end.waits.push(waitFor);
              if (net.beforeAnswer !== undefined) yield* net.beforeAnswer(taskId);
              // The requester clears the marker itself as it goes the old way.
              if (target.old) return "unsupported" as const;
              yield* deliverTo(net, to.environmentId, take);
              wait.ended = true;
              return wait.answer ?? null;
            }),
        };
      }),
    send: (message) =>
      Effect.gen(function* () {
        if (closed()) return yield* new LinkChannelPort.LinkChannelError({ reason: "closed" });
        end.sent.push(message);
        const code = net.refuse?.(message);
        if (code !== undefined) {
          yield* Queue.offer(end.live!.events, { _tag: "Refused", message, code });
          return;
        }
        const to = message.body.target.environmentId;
        const body = envelopeBody(message);
        const target = net.ends.get(to)!;
        if (target.old) {
          // The peer cannot take the channel: into this end's own outbox, the old way.
          if (body !== null) {
            yield* (yield* handlersOf(net, env)).sendLegacy({
              id: `${message.type}:${message.body.linkId}:${to}:${message.body.target.threadId}`,
              linkId: message.body.linkId,
              sender: message.body.sender,
              target: message.body.target,
              body,
            });
          }
        } else {
          yield* deliverTo(
            net,
            to,
            Effect.gen(function* () {
              const handlers = yield* handlersOf(net, to);
              const info = infoOf(net, env, to);
              if (message.type === "link.membership") {
                return yield* handlers.membership(message.body, info);
              }
              if (body === null) return;
              const delivery = deliveryOf(net, message.body, body);
              if (message.type === "link.view") {
                return yield* handlers.applyView(delivery, {
                  ...info,
                  version: message.body.version,
                });
              }
              if (message.type === "link.status" || message.type === "link.result") {
                target.markers.delete(message.body.taskId);
              }
              yield* handlers.receive(delivery, info);
            }),
          );
        }
        if (net.watch !== undefined) yield* net.watch(message);
      }),
    pending: Effect.sync(() => (instance.alive ? [...end.markers.values()] : [])),
    clearPending: (taskId) =>
      Effect.sync(() => {
        if (instance.alive) end.markers.delete(taskId);
      }),
    settle: (taskId) =>
      Effect.gen(function* () {
        if (!instance.alive) return false;
        yield* Queue.offer(end.settles, taskId);
        if (!end.online) return false;
        yield* drain(net, env);
        return true;
      }),
    synced: Stream.fromQueue(instance.synced),
    reconcile: Stream.fromQueue(instance.reconcile),
    events: Stream.fromQueue(instance.events),
  };
};

/** A new LinkService's view of the end; the one before it is retired. */
const newInstance = (net: Net, env: string) =>
  Effect.gen(function* () {
    const end = net.ends.get(env)!;
    if (end.live !== undefined) end.live.alive = false;
    const instance: Instance = {
      alive: true,
      events: yield* Queue.unbounded<LinkChannelPort.LinkChannelEvent>(),
      synced: yield* Queue.unbounded<void>(),
      reconcile: yield* Queue.unbounded<void>(),
    };
    end.live = instance;
    return portOf(net, env, instance);
  });

/** fwai Connect's old HTTP path, counting every call. */
const fakeRelay = (net: Net, self: EnvironmentId): LinkRelay.LinkRelay["Service"] => {
  const reachable = (target: string) =>
    net.http.online.has(target) && net.http.receivers.has(target);
  return {
    send: (envelope) =>
      Effect.gen(function* () {
        net.http.calls += 1;
        net.http.sent.push(envelope);
        const target = envelope.target.environmentId;
        if (!reachable(target)) return { outcome: "peer_offline" as const };
        const receipt = yield* net.http.receivers.get(target)!(
          deliveryOf(net, envelope, envelope.body),
        );
        return { outcome: "delivered" as const, receipt };
      }),
    presence: (request) =>
      Effect.sync(() => {
        net.http.calls += 1;
        return {
          peers: request.targets.map((target) => ({
            ...target,
            authorized: true,
            online: reachable(target.environmentId),
            relation: relationOf(net, self, target.environmentId),
          })),
        };
      }),
  };
};

const layerOn = (net: Net, id: EnvironmentId, port: LinkChannelPort.LinkChannelPortService) =>
  Layer.merge(layerEnvironment(id, fakeRelay(net, id)), ProviderContinuationRequests.layer).pipe(
    Layer.provideMerge(
      Layer.merge(Layer.succeed(LinkChannelPort.LinkChannelPort, port), ShareAcceptedSignal.layer),
    ),
  );
type EnvironmentServices = Layer.Success<ReturnType<typeof layerOn>>;

const join = (net: Net, id: EnvironmentId, end: Partial<ChannelEnd> = {}) =>
  Effect.gen(function* () {
    net.ends.set(id, {
      open: true,
      online: true,
      old: false,
      held: false,
      markers: new Map(),
      sent: [],
      inbox: [],
      waits: [],
      settles: yield* Queue.unbounded<string>(),
      live: undefined,
      ...end,
    });
    const context = yield* Layer.build(layerOn(net, id, yield* newInstance(net, id)));
    const inside = <A, E>(effect: Effect.Effect<A, E, EnvironmentServices>) =>
      Effect.provideContext(effect, context);
    net.inside.set(id, inside);
    net.http.receivers.set(id, (delivery) =>
      inside(LinkService.LinkService.use((links) => links.receive(delivery))),
    );
    net.http.online.add(id);
    return { inside, context };
  });

/** The environment stopped: its LinkService does nothing more. */
const crash = (net: Net, id: EnvironmentId) =>
  Effect.sync(() => {
    const live = net.ends.get(id)!.live;
    if (live !== undefined) live.alive = false;
  });

/** A new LinkService over the same database, nothing in memory; its startup catch-up runs. */
const restart = (
  net: Net,
  id: EnvironmentId,
  context: Context.Context<EnvironmentServices>,
  store: Layer.Layer<LinkStore.LinkStore, never, SqlClient.SqlClient> = LinkStore.layer,
) =>
  Effect.gen(function* () {
    const links = Layer.fresh(LinkService.layer).pipe(
      Layer.provide(Layer.mergeAll(store, ProjectStore.layer, NodeCryptoLayer.layer)),
      Layer.provide(Layer.succeed(LinkRelay.LinkRelay, fakeRelay(net, id))),
      Layer.provide(
        Layer.succeed(ServerEnvironment.ServerEnvironment, {
          getEnvironmentId: Effect.succeed(id),
          getDescriptor: Effect.die("unused"),
        }),
      ),
      Layer.provide(Layer.succeed(LinkChannelPort.LinkChannelPort, yield* newInstance(net, id))),
    );
    return yield* Layer.buildWithScope(links, yield* Effect.scope).pipe(
      Effect.provideContext(context),
      inEnvironmentDatabase,
    );
  });

const inStore = <A>(
  use: (store: LinkStore.LinkStore["Service"]) => Effect.Effect<A, LinkStore.LinkStoreError>,
) => LinkStore.LinkStore.use(use).pipe(Effect.provide(LinkStore.layer), inEnvironmentDatabase);

const requesterTask = (threadId: ThreadId, taskId: NodeId) =>
  Orchestrator.OrchestratorV2.use((orchestrator) =>
    orchestrator
      .getThreadProjection(threadId)
      .pipe(Effect.map((projection) => projection.subagents.find((task) => task.id === taskId))),
  );

const runsFor = (threadId: ThreadId, taskId: string) =>
  Orchestrator.OrchestratorV2.use((orchestrator) =>
    orchestrator
      .getThreadProjection(threadId)
      .pipe(
        Effect.map((projection) =>
          projection.runs.filter((run) => run.linkTask?.taskId === taskId),
        ),
      ),
  );

const stillRuns = (runs: ReadonlyArray<OrchestrationV2Run>) =>
  runs.some((run) => !["interrupted", "cancelled", "completed", "failed"].includes(run.status));

/** Stands in for the provider: the run ends, optionally with a final assistant message. */
const endRun = (run: OrchestrationV2Run, status: OrchestrationV2Run["status"], reply?: string) =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const now = yield* DateTime.now;
    yield* sink.write({
      events: [
        ...(reply === undefined
          ? []
          : [
              {
                id: EventId.make(`event:reply:${run.id}`),
                type: "message.updated" as const,
                threadId: run.threadId,
                runId: run.id,
                occurredAt: now,
                payload: {
                  id: MessageId.make(`message:reply:${run.id}`),
                  threadId: run.threadId,
                  runId: run.id,
                  nodeId: null,
                  role: "assistant" as const,
                  text: reply,
                  attachments: [],
                  streaming: false,
                  createdBy: "agent" as const,
                  creationSource: "server" as const,
                  createdAt: now,
                  updatedAt: now,
                },
              },
            ]),
        {
          id: EventId.make(`event:end:${run.id}:${status}`),
          type: "run.updated",
          threadId: run.threadId,
          runId: run.id,
          occurredAt: now,
          payload: { ...run, status, startedAt: run.startedAt ?? now, completedAt: now },
        },
      ],
    });
  });

const latestSequence = EventSink.EventSinkV2.use((sink) => sink.latestSequence());

/** The requester's task once a result reached it. */
const awaitResult = (threadId: ThreadId, taskId: NodeId, afterSequence: number) =>
  EventSink.EventSinkV2.use((sink) =>
    sink.stream({ threadId, afterSequence, eventType: "subagent.updated" }).pipe(
      Stream.flatMap((stored) =>
        stored.event.type === "subagent.updated" &&
        stored.event.payload.id === taskId &&
        stored.event.payload.result !== null
          ? Stream.make(stored.event.payload)
          : Stream.empty,
      ),
      Stream.runHead,
      Effect.map(Option.getOrThrow),
    ),
  );

/** The message the continuation worker queues on the requester when a result wakes it. */
const awaitWake = (threadId: ThreadId) =>
  EventSink.EventSinkV2.use((sink) =>
    sink.stream({ threadId, afterSequence: 0, eventType: "message.updated" }).pipe(
      Stream.flatMap((stored) =>
        stored.event.type === "message.updated" &&
        stored.event.payload.delegatedCompletion !== undefined
          ? Stream.make(stored.event.payload.delegatedCompletion)
          : Stream.empty,
      ),
      Stream.runHead,
      Effect.map(Option.getOrThrow),
    ),
  );

const assignCode = (input: Parameters<LinkService.LinkService["Service"]["assign"]>[0]) =>
  LinkService.LinkService.use((links) => links.assign(input)).pipe(
    Effect.result,
    Effect.map((result) =>
      Result.isFailure(result)
        ? { code: result.failure.code, taskId: undefined }
        : { code: "assigned", taskId: result.success.taskId },
    ),
  );

const sentOf = <T extends Sent["type"]>(end: ChannelEnd, type: T) =>
  end.sent.filter(
    (message): message is Extract<Sent, { readonly type: T }> => message.type === type,
  );

const cancelsFor = (end: ChannelEnd, taskId: string) =>
  sentOf(end, "link.cancel").filter((message) => message.body.taskId === taskId);

/** Resolves once `count` messages matching `match` were sent. */
const awaitSent = (net: Net, match: (message: Sent) => boolean, count = 1) =>
  Effect.gen(function* () {
    const done = yield* Deferred.make<void>();
    let seen = 0;
    net.watch = (message) =>
      match(message) && ++seen === count ? Deferred.succeed(done, undefined) : Effect.void;
    return Deferred.await(done);
  });

const laptop = EnvironmentId.make("env-laptop");
const server = EnvironmentId.make("env-server");

/** One account's laptop (the home) and server, a thread on each in one group. */
const pair = (
  key: string,
  ends: { readonly laptop?: Partial<ChannelEnd>; readonly server?: Partial<ChannelEnd> } = {},
) =>
  Effect.gen(function* () {
    const net = makeNet({ [laptop]: "alice", [server]: "alice" });
    const onLaptop = yield* join(net, laptop, ends.laptop);
    const onServer = yield* join(net, server, ends.server);
    const mine = yield* onLaptop.inside(seedThread(`${key}-laptop`, "fwai_code"));
    const theirs = yield* onServer.inside(seedThread(`${key}-server`, "staging"));
    const { linkId } = yield* onLaptop.inside(
      LinkService.LinkService.use((links) =>
        links.create({
          name: key,
          members: [
            { threadId: mine, purpose: "owns fwai_code" },
            { threadId: theirs, environmentId: server, purpose: "owns staging", title: "staging" },
          ],
        }),
      ),
    );
    yield* onLaptop.inside(sendUserMessage(mine, `${key}-start`, "Ship it"));
    const assign = (task = "Deploy to staging") =>
      onLaptop.inside(assignCode({ callerThreadId: mine, peerId: linkPeerId(theirs), task }));
    return {
      net,
      onLaptop,
      onServer,
      mine,
      theirs,
      linkId,
      assign,
      laptopEnd: net.ends.get(laptop)!,
      serverEnd: net.ends.get(server)!,
    };
  });

it.effect(
  "an old peer's busy thread keeps the task queued past 11 minutes and a restart, then returns its result",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { net, onLaptop, onServer, mine, theirs, assign, laptopEnd } = yield* pair("old", {
          server: { old: true, open: false },
        });
        // The group view reached the old server the old way.
        assert.isAbove(
          net.http.sent.filter((envelope) => envelope.body.kind === "member-joined").length,
          0,
        );
        const busy = yield* onServer.inside(sendUserMessage(theirs, "old-busy", "A long job"));
        const { code, taskId } = yield* assign();
        assert.equal(code, "assigned");
        assert.deepEqual(laptopEnd.waits.map(Duration.toMillis), [15_000]);
        // The old path has no deadline: no marker is left.
        assert.equal(laptopEnd.markers.size, 0);
        const afterSequence = yield* onLaptop.inside(latestSequence);

        yield* TestClock.adjust("12 minutes");
        assert.equal((yield* onLaptop.inside(requesterTask(mine, taskId!)))?.status, "pending");
        yield* crash(net, laptop);
        yield* restart(net, laptop, onLaptop.context);
        yield* TestClock.adjust("12 minutes");
        const waiting = yield* onLaptop.inside(requesterTask(mine, taskId!));
        assert.equal(waiting?.status, "pending");
        assert.equal(waiting?.result, null);
        assert.equal(
          net.http.sent.filter((envelope) => envelope.body.kind === "cancel").length +
            cancelsFor(laptopEnd, taskId!).length,
          0,
        );

        yield* onServer.inside(endRun(busy, "completed"));
        const [peerRun] = yield* onServer.inside(runsFor(theirs, taskId!));
        yield* onServer.inside(endRun(peerRun!, "completed", "Deployed 1.4.2 to staging."));
        const done = yield* onLaptop.inside(awaitResult(mine, taskId!, afterSequence));
        assert.equal(done.status, "completed");
        assert.equal(done.result, "Deployed 1.4.2 to staging.");
      }),
    ),
);

/** A task the server took while the laptop slept, its result waiting at the relay. */
const takenWhileAsleep = (key: string) =>
  Effect.gen(function* () {
    const setup = yield* pair(key, { server: { held: true } });
    const { net, onLaptop, onServer, theirs, assign, laptopEnd, serverEnd } = setup;
    const { code, taskId } = yield* assign();
    // The server said nothing within 15 seconds: the task waits queued, under its deadline.
    assert.equal(code, "assigned");
    assert.deepEqual(laptopEnd.waits.map(Duration.toMillis), [15_000]);
    assert.isTrue(laptopEnd.markers.has(taskId!));
    const queued = yield* onLaptop.inside(requesterTask(setup.mine, taskId!));
    assert.equal(queued?.status, "pending");
    const afterSequence = yield* onLaptop.inside(latestSequence);

    laptopEnd.held = true;
    serverEnd.held = false;
    const resultSent = yield* awaitSent(net, (message) => message.type === "link.result");
    yield* sync(net, server);
    const [peerRun] = yield* onServer.inside(runsFor(theirs, taskId!));
    yield* onServer.inside(endRun(peerRun!, "completed", "Deployed 1.4.2 to staging."));
    yield* resultSent;
    return { ...setup, taskId: taskId!, afterSequence };
  });

it.effect("a requester asleep past the deadline syncs first and shows the peer's real result", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { onLaptop, mine, taskId, afterSequence, laptopEnd } =
        yield* takenWhileAsleep("asleep");
      yield* TestClock.adjust("1 hour");
      const done = yield* onLaptop.inside(awaitResult(mine, taskId, afterSequence));
      assert.equal(done.status, "completed");
      assert.equal(done.result, "Deployed 1.4.2 to staging.");
      assert.equal(yield* Queue.take(laptopEnd.settles), taskId);
      assert.lengthOf(cancelsFor(laptopEnd, taskId), 0);
      assert.equal(laptopEnd.markers.size, 0);
    }),
  ),
);

it.effect("a requester restarted past the deadline syncs first and shows the real result", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { net, onLaptop, mine, taskId, afterSequence, laptopEnd } =
        yield* takenWhileAsleep("restarted");
      yield* crash(net, laptop);
      yield* TestClock.adjust("1 hour");
      yield* restart(net, laptop, onLaptop.context);
      const done = yield* onLaptop.inside(awaitResult(mine, taskId, afterSequence));
      assert.equal(done.status, "completed");
      assert.equal(done.result, "Deployed 1.4.2 to staging.");
      assert.lengthOf(cancelsFor(laptopEnd, taskId), 0);
    }),
  ),
);

it.effect(
  "a peer that never answers fails the task at 11 minutes, only once a sync goes through, and a late take is cancelled",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { net, onLaptop, onServer, mine, theirs, assign, laptopEnd, serverEnd } = yield* pair(
          "broken",
          { server: { held: true } },
        );
        const { taskId } = yield* assign();
        const afterSequence = yield* onLaptop.inside(latestSequence);

        // The laptop is offline when the deadline comes: nothing is judged yet.
        laptopEnd.online = false;
        yield* TestClock.adjust("11 minutes");
        assert.equal(yield* Queue.take(laptopEnd.settles), taskId);
        assert.equal((yield* onLaptop.inside(requesterTask(mine, taskId!)))?.result, null);
        assert.lengthOf(cancelsFor(laptopEnd, taskId!), 0);

        // Back online, the next sync judges it: failed, the requester woken, the peer told.
        laptopEnd.online = true;
        yield* sync(net, laptop);
        const failed = yield* onLaptop.inside(awaitResult(mine, taskId!, afterSequence));
        assert.equal(failed.status, "failed");
        yield* onLaptop.inside(awaitWake(mine));
        assert.lengthOf(cancelsFor(laptopEnd, taskId!), 1);
        assert.equal(laptopEnd.markers.size, 0);

        // The server takes it only now; its answer gets one more cancel, and the run stops.
        const recancelled = yield* awaitSent(
          net,
          (message) => message.type === "link.cancel" && message.body.taskId === taskId,
        );
        yield* sync(net, server);
        yield* recancelled;
        assert.isAtLeast(cancelsFor(laptopEnd, taskId!).length, 2);
        serverEnd.held = false;
        yield* drain(net, server);
        assert.isFalse(stillRuns(yield* onServer.inside(runsFor(theirs, taskId!))));
      }),
    ),
);

it.effect("a marker of an earlier binding fails its task at once on restart, without a sync", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { net, onLaptop, mine, assign, laptopEnd } = yield* pair("rebound", {
        server: { held: true },
      });
      const { taskId } = yield* assign();
      const afterSequence = yield* onLaptop.inside(latestSequence);
      yield* crash(net, laptop);
      laptopEnd.markers.set(taskId!, { ...laptopEnd.markers.get(taskId!)!, current: false });
      yield* restart(net, laptop, onLaptop.context);
      const failed = yield* onLaptop.inside(awaitResult(mine, taskId!, afterSequence));
      assert.equal(failed.status, "failed");
      assert.equal(yield* Queue.size(laptopEnd.settles), 0);
    }),
  ),
);

it.effect(
  "a silent peer on a chain stopped meanwhile gets no task, and the task is called back",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { net, onLaptop, mine, assign, laptopEnd } = yield* pair("stopped", {
          server: { held: true },
        });
        net.beforeAnswer = (taskId) =>
          onLaptop
            .inside(
              LinkService.LinkService.use((links) =>
                links.stopTask({
                  requesterThreadId: mine,
                  taskId: NodeId.make(taskId),
                  stoppedBy: LinkService.userStopper,
                }),
              ),
            )
            .pipe(Effect.orDie);
        const { code } = yield* assign();
        assert.equal(code, "chain_stopped");
        const [task] = sentOf(laptopEnd, "link.task");
        const taskId = NodeId.make(task!.body.task.taskId);
        assert.isUndefined(yield* onLaptop.inside(requesterTask(mine, taskId)));
        assert.isNull(yield* onLaptop.inside(inStore((store) => store.getTask(taskId))));
        assert.lengthOf(cancelsFor(laptopEnd, taskId), 1);
        assert.equal(laptopEnd.markers.size, 0);
      }),
    ),
);

it.effect(
  "over the channel: mutual tasks both land, a redelivered task is answered from its run, a loop back is a cycle",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { net, onLaptop, onServer, mine, theirs, linkId, laptopEnd, serverEnd } =
          yield* pair("mutual");
        laptopEnd.held = true;
        serverEnd.held = true;
        yield* onServer.inside(sendUserMessage(theirs, "mutual-server-start", "Check it"));
        // Both tasks are on their way before either is taken.
        const toServer = yield* onLaptop.inside(
          assignCode({ callerThreadId: mine, peerId: linkPeerId(theirs), task: "Deploy" }),
        );
        const toLaptop = yield* onServer.inside(
          assignCode({ callerThreadId: theirs, peerId: linkPeerId(mine), task: "Bump" }),
        );
        assert.deepEqual([toServer.code, toLaptop.code], ["assigned", "assigned"]);
        laptopEnd.held = false;
        serverEnd.held = false;
        yield* sync(net, server);
        yield* sync(net, laptop);
        yield* sync(net, server);
        assert.equal(laptopEnd.markers.size + serverEnd.markers.size, 0);
        assert.lengthOf(yield* onServer.inside(runsFor(theirs, toServer.taskId!)), 1);
        assert.lengthOf(yield* onLaptop.inside(runsFor(mine, toLaptop.taskId!)), 1);
        assert.equal((yield* onLaptop.inside(requesterTask(mine, toServer.taskId!)))?.result, null);
        const sent = toServer;

        const [task] = sentOf(laptopEnd, "link.task");
        const delivery = deliveryOf(net, task!.body, { kind: "task", ...task!.body.task });
        const info = infoOf(net, laptop, server);
        const handlers = yield* handlersOf(net, server);
        assert.deepEqual(yield* handlers.existing(delivery, info), {
          accepted: true,
          requiresApproval: false,
        });
        assert.isTrue((yield* handlers.receive(delivery, info)).accepted);
        assert.lengthOf(yield* onServer.inside(runsFor(theirs, sent.taskId!)), 1);

        // The server's thread assigns back on the laptop's chain while the laptop waits on it.
        const loopBack = yield* (yield* handlersOf(net, laptop)).receive(
          deliveryOf(
            net,
            {
              linkId,
              sender: { environmentId: server, threadId: theirs },
              target: { environmentId: laptop, threadId: mine },
            },
            {
              ...task!.body.task,
              kind: "task",
              taskId: NodeId.make("link-task:loop-back"),
              chainId: LinkChainId.make(task!.body.task.chainId),
              hop: 2,
            },
          ),
          infoOf(net, server, laptop),
        );
        assert.equal(loopBack.code, "cycle");
      }),
    ),
);

it.effect(
  "over the channel across three environments: a run assigns onward, both results return, a loop to the first is a cycle",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const ci = EnvironmentId.make("env-ci");
        const net = makeNet({ [laptop]: "alice", [server]: "alice", [ci]: "alice" });
        const onLaptop = yield* join(net, laptop);
        const onServer = yield* join(net, server);
        const onCi = yield* join(net, ci);
        const mine = yield* onLaptop.inside(seedThread("hops-laptop", "fwai_code"));
        const theirs = yield* onServer.inside(seedThread("hops-server", "staging"));
        const third = yield* onCi.inside(seedThread("hops-ci", "ci"));
        yield* onLaptop.inside(
          LinkService.LinkService.use((links) =>
            links.create({
              name: "hops",
              members: [
                { threadId: mine, purpose: "owns fwai_code" },
                { threadId: theirs, environmentId: server, purpose: "owns staging", title: "s" },
                { threadId: third, environmentId: ci, purpose: "runs the suite", title: "ci" },
              ],
            }),
          ),
        );
        yield* onLaptop.inside(sendUserMessage(mine, "hops-start", "Ship it"));
        const afterLaptop = yield* onLaptop.inside(latestSequence);
        const first = yield* onLaptop.inside(
          assignCode({ callerThreadId: mine, peerId: linkPeerId(theirs), task: "Deploy" }),
        );
        assert.equal(first.code, "assigned");
        // The server's run on that task assigns onward: hop 2 of the same chain.
        const afterServer = yield* onServer.inside(latestSequence);
        const second = yield* onServer.inside(
          assignCode({ callerThreadId: theirs, peerId: linkPeerId(third), task: "Run the suite" }),
        );
        assert.equal(second.code, "assigned");
        const hops = sentOf(net.ends.get(server)!, "link.task").map((task) => task.body.task);
        assert.deepEqual(
          hops.map((task) => [task.chainId, task.hop]),
          [[sentOf(net.ends.get(laptop)!, "link.task")[0]!.body.task.chainId, 2]],
        );
        // ci's run on hop 2 cannot hand work back to the thread waiting at the chain's start.
        const loop = yield* onCi.inside(
          assignCode({ callerThreadId: third, peerId: linkPeerId(mine), task: "Bump" }),
        );
        assert.equal(loop.code, "cycle");

        const [ciRun] = yield* onCi.inside(runsFor(third, second.taskId!));
        yield* onCi.inside(endRun(ciRun!, "completed", "Suite green."));
        const suite = yield* onServer.inside(awaitResult(theirs, second.taskId!, afterServer));
        assert.equal(suite.result, "Suite green.");
        const [serverRun] = yield* onServer.inside(runsFor(theirs, first.taskId!));
        yield* onServer.inside(endRun(serverRun!, "completed", "Deployed after a green suite."));
        const deployed = yield* onLaptop.inside(awaitResult(mine, first.taskId!, afterLaptop));
        assert.equal(deployed.result, "Deployed after a green suite.");
        for (const end of net.ends.values()) assert.equal(end.markers.size, 0);
      }),
    ),
);

it.effect(
  "a task from the home carries the group, so a view still on its way cannot refuse it",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { net, onLaptop, onServer, mine, theirs, assign, laptopEnd } = yield* pair(
          "carried",
          {
            server: { held: true },
          },
        );
        const { code, taskId } = yield* assign();
        assert.equal(code, "assigned");
        const [task] = sentOf(laptopEnd, "link.task");
        const group = (yield* onLaptop.inside(
          LinkService.LinkService.use((links) => links.snapshot),
        )).groups[0]!;
        assert.deepEqual(
          task!.body.view?.members.map((member) => member.threadId),
          group.members.map((member) => member.threadId),
        );
        const { home } = yield* handlersOf(net, server);
        assert.isNull(yield* home(group.linkId, theirs));
        // The view replaced at the relay goes behind the task.
        net.ends.get(server)!.held = false;
        yield* drain(net, server, (items) => items.toReversed());
        // From now on only the home's computer may bring this thread a view.
        assert.equal(yield* home(group.linkId, theirs), laptop);
        assert.isNull(yield* home(group.linkId, mine));
        assert.isNull(yield* home(LinkGroupId.make("link:other"), theirs));
        assert.lengthOf(yield* onServer.inside(runsFor(theirs, taskId!)), 1);
        assert.equal((yield* onLaptop.inside(requesterTask(mine, taskId!)))?.result, null);
      }),
    ),
);

it.effect("a status or result that comes the old way ends the deadline of a channel task", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { net, onLaptop, mine, theirs, linkId, assign, laptopEnd } = yield* pair("old-path", {
        server: { held: true },
      });
      const receive = (body: RelayLinkEnvelopeBody) =>
        net.http.receivers.get(laptop)!(
          deliveryOf(
            net,
            {
              linkId,
              sender: { environmentId: server, threadId: theirs },
              target: { environmentId: laptop, threadId: mine },
            },
            body,
          ),
        );
      const { taskId: done } = yield* assign();
      assert.isTrue(laptopEnd.markers.has(done!));
      const result = { kind: "result", taskId: done!, outcome: "completed", text: "done" } as const;
      assert.isTrue((yield* receive(result)).accepted);
      assert.isFalse(laptopEnd.markers.has(done!));

      const { taskId: running } = yield* assign();
      assert.isTrue(laptopEnd.markers.has(running!));
      const status = { kind: "status", taskId: running!, state: "running" } as const;
      assert.isTrue((yield* receive(status)).accepted);
      yield* TestClock.adjust("12 minutes");
      assert.equal((yield* onLaptop.inside(requesterTask(mine, running!)))?.status, "running");
      assert.lengthOf(cancelsFor(laptopEnd, running!), 0);
    }),
  ),
);

it.effect("a result that comes the old way before the task is recorded leaves its deadline", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { net, onLaptop, mine, theirs, linkId, assign, laptopEnd } = yield* pair("old-early", {
        server: { held: true },
      });
      net.beforeAnswer = (taskId) =>
        net.http.receivers.get(laptop)!(
          deliveryOf(
            net,
            {
              linkId,
              sender: { environmentId: server, threadId: theirs },
              target: { environmentId: laptop, threadId: mine },
            },
            { kind: "result", taskId: NodeId.make(taskId), outcome: "completed", text: "done" },
          ),
        ).pipe(Effect.map((receipt) => assert.isTrue(receipt.accepted)));
      const { taskId } = yield* assign();
      assert.isTrue(laptopEnd.markers.has(taskId!));
      yield* TestClock.adjust("12 minutes");
      assert.equal((yield* onLaptop.inside(requesterTask(mine, taskId!)))?.status, "failed");
    }),
  ),
);

it.effect(
  "an intent its marker still waits on, with no record yet, keeps its thread busy on the chain",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { net, onLaptop, mine, theirs, linkId, laptopEnd } = yield* pair("intent", {
          server: { held: true },
        });
        // As a stop leaves it until the startup catch-up reclaims it: the row and its marker only.
        const taskId = NodeId.make("link-task:intent");
        const chainId = LinkChainId.make("chain:intent");
        const createdAtMs = DateTime.toEpochMillis(yield* DateTime.now);
        yield* onLaptop.inside(
          inStore((store) =>
            store.recordTask({
              taskId,
              linkId,
              chainId,
              parentTaskId: null,
              hop: 1,
              requester: { environmentId: laptop, threadId: mine },
              assignee: { environmentId: server, threadId: theirs },
              createdAtMs,
            }),
          ),
        );
        laptopEnd.markers.set(taskId, { taskId, createdAtMs, current: true });
        // The server's run hands work on that chain back to the laptop's thread: a cycle.
        const receipt = yield* net.http.receivers.get(laptop)!(
          deliveryOf(
            net,
            {
              linkId,
              sender: { environmentId: server, threadId: theirs },
              target: { environmentId: laptop, threadId: mine },
            },
            {
              kind: "task",
              taskId: NodeId.make("link-task:back"),
              chainId,
              hop: 2,
              parentTaskId: taskId,
              text: "Back to you",
              sender: { threadTitle: "staging", projectTitle: "staging", purpose: "owns staging" },
              requesterRuntimeMode: "full-access",
            },
          ),
        );
        assert.deepEqual([receipt.accepted, receipt.code], [false, "cycle"]);
      }),
    ),
);

it.effect(
  "a task taken after its deadline failed it is called back, though the deadline's own cancel was lost",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { net, onLaptop, onServer, mine, theirs, assign, laptopEnd, serverEnd } = yield* pair(
          "late-take",
          { server: { held: true } },
        );
        // A busy thread: the task's run would queue there and report no state of its own.
        yield* onServer.inside(sendUserMessage(theirs, "late-take-busy", "A long job"));
        const { taskId } = yield* assign();
        const afterSequence = yield* onLaptop.inside(latestSequence);
        net.refuse = (message) => (message.type === "link.cancel" ? "denied" : undefined);
        yield* TestClock.adjust("11 minutes");
        const failed = yield* onLaptop.inside(awaitResult(mine, taskId!, afterSequence));
        assert.equal(failed.status, "failed");
        assert.lengthOf(cancelsFor(laptopEnd, taskId!), 1);
        net.refuse = undefined;

        // The server takes it only now; its acceptance alone calls the run back.
        const recancelled = yield* awaitSent(
          net,
          (message) => message.type === "link.cancel" && message.body.taskId === taskId,
        );
        serverEnd.held = false;
        yield* sync(net, server);
        yield* recancelled;
        assert.isFalse(stillRuns(yield* onServer.inside(runsFor(theirs, taskId!))));
      }),
    ),
);

it.effect("a view the relay refused goes again once the home's share is accepted", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const net = makeNet({ [laptop]: "alice", [server]: "alice" });
      const onLaptop = yield* join(net, laptop);
      const onServer = yield* join(net, server);
      const mine = yield* onLaptop.inside(seedThread("refused-laptop", "fwai_code"));
      const theirs = yield* onServer.inside(seedThread("refused-server", "staging"));
      let refusals = 0;
      net.refuse = (message) =>
        message.type === "link.view" && refusals++ === 0 ? "denied" : undefined;
      yield* onLaptop.inside(
        LinkService.LinkService.use((links) =>
          links.create({
            name: "refused",
            members: [
              { threadId: mine, purpose: "owns fwai_code" },
              { threadId: theirs, environmentId: server, purpose: "owns staging" },
            ],
          }),
        ),
      );
      assert.lengthOf(yield* onServer.inside(inStore((store) => store.listRemoteMemberships)), 0);
      const resent = yield* awaitSent(net, (message) => message.type === "link.view");
      yield* onLaptop.inside(ShareAcceptedSignal.use((signal) => signal.accepted(mine)));
      yield* resent;
      const [held] = yield* onServer.inside(inStore((store) => store.listRemoteMemberships));
      assert.equal(held?.threadId, theirs);
    }),
  ),
);

it.effect(
  "reconciling: a member on an old database catches up, a stranger drops its copy, a stale leave is ignored",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const net = makeNet({ [laptop]: "alice", [server]: "alice" });
        const onLaptop = yield* join(net, laptop);
        const onServer = yield* join(net, server);
        const mine = yield* onLaptop.inside(seedThread("recon-laptop", "fwai_code"));
        const docs = yield* onLaptop.inside(seedThread("recon-docs", "docs"));
        const theirs = yield* onServer.inside(seedThread("recon-server", "staging"));
        const links = <A, E>(
          use: (links: LinkService.LinkService["Service"]) => Effect.Effect<A, E>,
        ) => onLaptop.inside(LinkService.LinkService.use(use));
        const { linkId } = yield* links((service) =>
          service.create({
            name: "recon",
            members: [
              { threadId: mine, purpose: "owns fwai_code" },
              { threadId: docs, purpose: "owns docs" },
              { threadId: theirs, environmentId: server, purpose: "owns staging" },
            ],
          }),
        );
        yield* links((service) =>
          service.setMember({
            linkId,
            threadId: theirs,
            environmentId: server,
            purpose: "owns staging and prod",
          }),
        );
        // The server comes back on an older database, holding a group the home no longer has.
        const [current] = yield* onServer.inside(inStore((store) => store.listRemoteMemberships));
        yield* onServer.inside(
          inStore((store) =>
            Effect.andThen(
              store.putRemoteMembership({
                ...current!,
                version: 1,
                members: current!.members.map((member) => ({ ...member, purpose: "stale" })),
              }),
              store.putRemoteMembership({
                ...current!,
                linkId: LinkGroupId.make("link:gone"),
                version: 1,
              }),
            ),
          ),
        );
        const caughtUp = yield* awaitSent(net, (message) => message.type === "link.view", 2);
        yield* Queue.offer(net.ends.get(server)!.live!.reconcile, undefined);
        yield* caughtUp;
        const held = yield* onServer.inside(inStore((store) => store.listRemoteMemberships));
        const group = (yield* links((service) => service.snapshot)).groups[0]!;
        assert.deepEqual(
          held.map((membership) => membership.linkId),
          [linkId],
        );
        assert.deepEqual(
          held[0]!.members.map((member) => [member.threadId, member.purpose]),
          group.members.map((member) => [member.threadId, member.purpose]),
        );

        // Removed and added back: a leave from before the rejoin is stale.
        yield* links((service) =>
          service.removeMember({ linkId, threadId: theirs, environmentId: server }),
        );
        const leftAt = (yield* onLaptop.inside(inStore((store) => store.groupVersions(linkId))))
          .version;
        yield* links((service) =>
          service.setMember({ linkId, threadId: theirs, environmentId: server, purpose: "back" }),
        );
        const handlers = yield* handlersOf(net, laptop);
        const leave = (version: number) =>
          handlers.membership(
            {
              linkId,
              sender: { environmentId: server, threadId: theirs },
              target: { environmentId: laptop, threadId: mine },
              held: false,
              version,
              reason: "share-ended",
            },
            infoOf(net, server, laptop),
          );
        const isMember = links((service) => service.snapshot).pipe(
          Effect.map((snapshot) =>
            snapshot.groups[0]!.members.some((member) => member.threadId === theirs),
          ),
        );
        yield* leave(leftAt);
        assert.isTrue(yield* isMember);
        const rejoinedAt = (yield* onLaptop.inside(inStore((store) => store.groupVersions(linkId))))
          .version;
        yield* leave(rejoinedAt);
        assert.isFalse(yield* isMember);
      }),
    ),
);

const timedCalls = (open: boolean) =>
  Effect.scoped(
    Effect.gen(function* () {
      const { net, assign } = yield* pair(`timers-${open}`, {
        laptop: { open },
        server: { open, held: open },
      });
      assert.equal((yield* assign()).code, "assigned");
      const before = net.http.calls;
      yield* TestClock.adjust("1 hour");
      return net.http.calls - before;
    }),
  );

it.effect("with the channel open nothing reaches the network on a timer", () =>
  Effect.gen(function* () {
    assert.equal(yield* timedCalls(true), 0);
    // Closed, the old timers still ask about the open remote task.
    assert.isAbove(yield* timedCalls(false), 0);
  }),
);

it.effect("a leave an older build queued stays queued while keeping it fails, and goes after", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const net = makeNet({ [laptop]: "alice", [server]: "alice" });
      const onLaptop = yield* join(net, laptop);
      yield* crash(net, laptop);
      const linkId = LinkGroupId.make("link-older");
      const threadId = ThreadId.make("older-member");
      const leave: RelayLinkEnvelope = {
        id: `left:${linkId}:${laptop}:${threadId}`,
        linkId,
        sender: { environmentId: laptop, threadId },
        target: { environmentId: server, threadId: ThreadId.make("older-home") },
        body: { kind: "member-left", version: 2 },
      };
      // As a build from before kept leaves left it: queued, not kept, never adopted.
      yield* onLaptop.inside(inStore((store) => store.enqueue(leave, 0)));
      let failing = true;
      let adopted = false;
      const busy = Layer.effect(
        LinkStore.LinkStore,
        Effect.map(Effect.service(LinkStore.LinkStore), (store) => ({
          ...store,
          leavingAdopted: Effect.suspend(() =>
            failing
              ? Effect.fail(new LinkStore.LinkStoreError({ operation: "leavingAdopted", cause: 0 }))
              : Effect.succeed(adopted),
          ),
          adoptLeaving: (leaves: Parameters<typeof store.adoptLeaving>[0]) =>
            store.adoptLeaving(leaves).pipe(
              Effect.tap(() =>
                Effect.sync(() => {
                  adopted = true;
                }),
              ),
            ),
        })),
      ).pipe(Layer.provide(LinkStore.layer));
      const links = Context.get(
        yield* restart(net, laptop, onLaptop.context, busy),
        LinkService.LinkService,
      );
      const sentLeaves = () => net.http.sent.filter((envelope) => envelope.id === leave.id).length;
      yield* links.flushOutbox;
      assert.lengthOf(yield* onLaptop.inside(inStore((store) => store.listOutbox)), 1);
      assert.strictEqual(sentLeaves(), 0);
      failing = false;
      yield* links.flushOutbox;
      assert.strictEqual(sentLeaves(), 1);
      assert.strictEqual(
        (yield* onLaptop.inside(inStore((store) => store.leaving(linkId, threadId))))?.id,
        leave.id,
      );
    }),
  ),
);
