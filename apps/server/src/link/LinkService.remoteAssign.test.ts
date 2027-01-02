import { assert, it } from "@effect/vitest";
import * as NodeCryptoLayer from "@effect/platform-node/NodeCrypto";
import {
  EnvironmentId,
  EventId,
  LinkChainId,
  LinkGroupId,
  NodeId,
  type OrchestrationV2Run,
  ThreadId,
} from "@t3tools/contracts";
import type {
  RelayLinkDelivery,
  RelayLinkEnvelope,
  RelayLinkReceipt,
  RelayLinkSendResponse,
} from "@t3tools/contracts/relay";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import type * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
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

// A task sent to another environment is never left running with no one waiting on it, and
// neither side waits on the network while holding what the other side needs.

const organization = { id: "org_1", role: "member" as const, projectIds: [] };

/** fwai Connect in miniature, with hooks for what a real network does to a task in flight. */
interface Network {
  readonly owners: Record<string, string>;
  readonly online: Set<string>;
  readonly receivers: Map<string, (delivery: RelayLinkDelivery) => Effect.Effect<RelayLinkReceipt>>;
  readonly sent: Array<RelayLinkEnvelope>;
  /** Environments the relay says may no longer send to or hear from the asking thread. */
  readonly unauthorized: Set<string>;
  /** Runs before the relay forwards an envelope, as long as the forward takes. */
  beforeDeliver?: ((envelope: RelayLinkEnvelope) => Effect.Effect<void>) | undefined;
  /** Runs once the target answered. */
  afterDeliver?: ((envelope: RelayLinkEnvelope) => Effect.Effect<void>) | undefined;
  /** Runs as the relay is asked who is online. */
  presenceAsked?: (() => Effect.Effect<void>) | undefined;
  /** What the sender hears instead of the receipt: a timeout, a lost answer. */
  answer?:
    | ((
        envelope: RelayLinkEnvelope,
        receipt: RelayLinkReceipt,
      ) => RelayLinkSendResponse | null | undefined)
    | undefined;
}

const makeNetwork = (owners: Record<string, string>): Network => ({
  owners,
  online: new Set(),
  receivers: new Map(),
  sent: [],
  unauthorized: new Set(),
});

const asDelivery = (network: Network, envelope: RelayLinkEnvelope): RelayLinkDelivery => ({
  ...envelope,
  actingAccountId: network.owners[envelope.sender.environmentId]!,
  actingOrganization: organization,
  relation:
    network.owners[envelope.target.environmentId] === network.owners[envelope.sender.environmentId]
      ? "same_account"
      : "shared",
  receivedAt: "2026-12-28T00:00:00.000Z",
});

/** Hands an envelope to its target the way the relay forwards it. */
const deliver = (network: Network, envelope: RelayLinkEnvelope) =>
  network.receivers.get(envelope.target.environmentId)!(asDelivery(network, envelope));

const fakeRelay = (network: Network, self: EnvironmentId): LinkRelay.LinkRelay["Service"] => {
  const reachable = (target: string) => network.online.has(target) && network.receivers.has(target);
  return {
    send: (envelope) =>
      Effect.gen(function* () {
        network.sent.push(envelope);
        if (envelope.sender.environmentId !== self) return { outcome: "not_authorized" as const };
        if (!reachable(envelope.target.environmentId)) return { outcome: "peer_offline" as const };
        yield* network.beforeDeliver?.(envelope) ?? Effect.void;
        const receipt = yield* deliver(network, envelope);
        yield* network.afterDeliver?.(envelope) ?? Effect.void;
        const answer = network.answer?.(envelope, receipt);
        return answer === undefined ? { outcome: "delivered" as const, receipt } : answer;
      }).pipe(
        // As LinkRelay does: no answer in time is no answer.
        Effect.timeoutOption("15 seconds"),
        Effect.map(Option.getOrNull),
      ),
    presence: (request) =>
      Effect.succeed({
        peers: request.targets.map((target) => ({
          ...target,
          authorized: !network.unauthorized.has(target.environmentId),
          online: reachable(target.environmentId),
          relation: "same_account" as const,
        })),
      }).pipe(Effect.tap(() => network.presenceAsked?.() ?? Effect.void)),
  };
};

const layerNetworked = (network: Network, id: EnvironmentId) =>
  Layer.merge(layerEnvironment(id, fakeRelay(network, id)), ProviderContinuationRequests.layer);
type EnvironmentServices = Layer.Success<ReturnType<typeof layerNetworked>>;

const joinNetwork = (network: Network, id: EnvironmentId) =>
  Effect.gen(function* () {
    const context = yield* Layer.build(layerNetworked(network, id));
    const inside = <A, E>(effect: Effect.Effect<A, E, EnvironmentServices>) =>
      Effect.provideContext(effect, context);
    network.receivers.set(id, (delivery) =>
      inside(LinkService.LinkService.use((links) => links.receive(delivery))),
    );
    network.online.add(id);
    return { inside, context };
  });

/**
 * Another link service over the same environment and database: what a restart starts, with
 * nothing in memory, its startup catch-up running. `orchestrator` stands between it and the
 * environment's orchestrator.
 */
const startLinks = (
  network: Network,
  id: EnvironmentId,
  context: Context.Context<EnvironmentServices>,
  orchestrator: Layer.Layer<
    Orchestrator.OrchestratorV2,
    never,
    Orchestrator.OrchestratorV2
  > = Layer.empty as never,
) =>
  Effect.gen(function* () {
    const links = Layer.fresh(LinkService.layer).pipe(
      Layer.provide(orchestrator),
      Layer.provide(Layer.mergeAll(LinkStore.layer, ProjectStore.layer, NodeCryptoLayer.layer)),
      Layer.provide(Layer.succeed(LinkRelay.LinkRelay, fakeRelay(network, id))),
      Layer.provide(
        Layer.succeed(ServerEnvironment.ServerEnvironment, {
          getEnvironmentId: Effect.succeed(id),
          getDescriptor: Effect.die("unused"),
        }),
      ),
    );
    // The stores run over the environment's own SQLite database.
    return yield* Layer.buildWithScope(links, yield* Effect.scope).pipe(
      Effect.provideContext(context),
      inEnvironmentDatabase,
    );
  });

/** A restart; returns once its startup catch-up has delivered `awaitedId`. */
const restartLinks = (
  network: Network,
  id: EnvironmentId,
  context: Context.Context<EnvironmentServices>,
  awaitedId: string,
) =>
  Effect.gen(function* () {
    const sent = yield* Deferred.make<void>();
    network.afterDeliver = (envelope) =>
      envelope.id === awaitedId ? Deferred.succeed(sent, undefined) : Effect.void;
    yield* startLinks(network, id, context);
    yield* Deferred.await(sent);
    network.afterDeliver = undefined;
  });

/** The orchestrator, except that the first read of `threadId`'s runs waits for `release`. */
const pauseFirstRunsRead = (
  threadId: ThreadId,
  reached: Deferred.Deferred<void>,
  release: Deferred.Deferred<void>,
) =>
  Layer.effect(
    Orchestrator.OrchestratorV2,
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      let paused = false;
      const getThreadRecords: typeof orchestrator.getThreadRecords = (id, fields, filter) =>
        Effect.suspend(() => {
          if (paused || id !== threadId || !fields.some((field) => field === "runs")) {
            return orchestrator.getThreadRecords(id, fields, filter);
          }
          paused = true;
          return Deferred.succeed(reached, undefined).pipe(
            Effect.andThen(Deferred.await(release)),
            Effect.andThen(orchestrator.getThreadRecords(id, fields, filter)),
          );
        });
      return Orchestrator.OrchestratorV2.of({ ...orchestrator, getThreadRecords });
    }),
  );

const inStore = <A>(
  use: (store: LinkStore.LinkStore["Service"]) => Effect.Effect<A, LinkStore.LinkStoreError>,
) => LinkStore.LinkStore.use(use).pipe(Effect.provide(LinkStore.layer), inEnvironmentDatabase);

const runsFor = (threadId: ThreadId, taskId: NodeId) =>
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

const assignCode = (input: Parameters<LinkService.LinkService["Service"]["assign"]>[0]) =>
  LinkService.LinkService.use((links) => links.assign(input)).pipe(
    Effect.result,
    Effect.map((result) => (Result.isFailure(result) ? result.failure.code : "assigned")),
  );

const sentTask = (network: Network) =>
  network.sent.findLast((envelope) => envelope.body.kind === "task")!;
const taskIdOf = (envelope: RelayLinkEnvelope) => NodeId.make(envelope.id.slice("task:".length));
const cancelsSent = (network: Network, taskId: NodeId) =>
  network.sent.filter((envelope) => envelope.id === `cancel:${taskId}`);

const laptop = EnvironmentId.make("env-laptop");
const server = EnvironmentId.make("env-server");
const office = EnvironmentId.make("env-office");

/** One account's laptop and server, a thread on each in one group, the laptop's turn active. */
const pair = (key: string) =>
  Effect.gen(function* () {
    const network = makeNetwork({ [laptop]: "alice", [server]: "alice", [office]: "alice" });
    const onLaptop = yield* joinNetwork(network, laptop);
    const onServer = yield* joinNetwork(network, server);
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
    return { network, onLaptop, onServer, mine, theirs, linkId, assign };
  });

it.effect("two environments assigning to each other at once both get their tasks taken", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { network, onLaptop, onServer, mine, theirs } = yield* pair("mutual");
      yield* onServer.inside(sendUserMessage(theirs, "mutual-server-start", "Check it"));
      // Both tasks are on the wire before either is forwarded.
      const bothSent = yield* Deferred.make<void>();
      let tasks = 0;
      network.beforeDeliver = (envelope) =>
        envelope.body.kind !== "task"
          ? Effect.void
          : Effect.suspend(() => {
              tasks += 1;
              return tasks === 2 ? Deferred.succeed(bothSent, undefined) : Deferred.await(bothSent);
            });
      const toServer = yield* onLaptop
        .inside(assignCode({ callerThreadId: mine, peerId: linkPeerId(theirs), task: "Deploy" }))
        .pipe(Effect.forkChild);
      const toLaptop = yield* onServer
        .inside(assignCode({ callerThreadId: theirs, peerId: linkPeerId(mine), task: "Bump" }))
        .pipe(Effect.forkChild);
      assert.equal(yield* Fiber.join(toServer), "assigned");
      assert.equal(yield* Fiber.join(toLaptop), "assigned");
    }),
  ),
);

it.effect("while a task waits on its peer, the chain shows it queued and refuses a cycle", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { network, onLaptop, mine, theirs, linkId, assign } = yield* pair("waiting");
      let loopBack: RelayLinkReceipt | undefined;
      let chainStatus: ReadonlyArray<string> = [];
      network.beforeDeliver = (envelope) =>
        envelope.body.kind !== "task" || envelope.target.environmentId !== server
          ? Effect.void
          : Effect.gen(function* () {
              const body = envelope.body;
              if (body.kind !== "task") return;
              const chain = yield* onLaptop.inside(
                LinkService.LinkService.use((links) => links.getChain(body.chainId)),
              );
              chainStatus = chain.tasks.map((task) => `${task.status}:${task.prompt}`);
              // The server's thread assigns back on the same chain before the laptop heard back.
              loopBack = yield* deliver(network, {
                id: "task:loop-back",
                linkId,
                sender: { environmentId: server, threadId: theirs },
                target: { environmentId: laptop, threadId: mine },
                body: { ...body, taskId: NodeId.make("link-task:loop-back"), hop: 2 },
              });
            }).pipe(Effect.orDie);
      assert.equal(yield* assign("Deploy to staging"), "assigned");
      assert.equal(loopBack?.code, "cycle");
      assert.deepEqual(chainStatus, ["queued:Deploy to staging"]);
    }),
  ),
);

it.effect("a task the peer may have taken is called back when the answer is unclear", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const unclear: ReadonlyArray<readonly [string, RelayLinkSendResponse | null]> = [
        // The relay gave up at 8 seconds; the peer took it at 9.
        ["relay timeout", { outcome: "peer_offline" }],
        [
          "unavailable",
          { outcome: "delivered", receipt: { accepted: false, code: "unavailable" } },
        ],
        ["no answer", null],
      ];
      for (const [name, response] of unclear) {
        const { network, onLaptop, onServer, theirs, assign } = yield* pair(`unclear-${name}`);
        network.answer = (envelope) => (envelope.body.kind === "task" ? response : undefined);
        assert.equal(yield* assign(), "peer_offline", name);
        const taskId = taskIdOf(sentTask(network));
        assert.isTrue(stillRuns(yield* onServer.inside(runsFor(theirs, taskId))), name);
        assert.isNull(yield* onLaptop.inside(inStore((store) => store.getTask(taskId))), name);

        yield* onLaptop.inside(LinkService.LinkService.use((links) => links.flushOutbox));
        assert.lengthOf(cancelsSent(network, taskId), 1, name);
        const runs = yield* onServer.inside(runsFor(theirs, taskId));
        assert.lengthOf(runs, 1, name);
        assert.isFalse(stillRuns(runs), name);
        // Taking it back was no one's stop: the agent may try again in the same chain.
        network.answer = undefined;
        assert.equal(yield* assign(), "assigned", name);
      }
    }),
  ),
);

it.effect("a clear refusal sends no cancel", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const refusals: ReadonlyArray<readonly [string, RelayLinkSendResponse, string]> = [
        ["relay rate limit", { outcome: "rate_limited" }, "rate_limited"],
        [
          "peer refused",
          { outcome: "delivered", receipt: { accepted: false, code: "not_authorized" } },
          "not_authorized",
        ],
      ];
      for (const [name, response, code] of refusals) {
        const { network, onLaptop, assign } = yield* pair(`refused-${name}`);
        network.answer = (envelope) => (envelope.body.kind === "task" ? response : undefined);
        assert.equal(yield* assign(), code, name);
        const taskId = taskIdOf(sentTask(network));
        yield* onLaptop.inside(LinkService.LinkService.use((links) => links.flushOutbox));
        assert.lengthOf(cancelsSent(network, taskId), 0, name);
        assert.isNull(yield* onLaptop.inside(inStore((store) => store.getTask(taskId))), name);
      }
    }),
  ),
);

it.effect("a stop while the peer decides calls the task back once it is taken", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { network, onLaptop, onServer, mine, theirs, assign } = yield* pair("stop-waiting");
      network.beforeDeliver = (envelope) =>
        envelope.body.kind !== "task"
          ? Effect.void
          : onLaptop
              .inside(
                LinkService.LinkService.use((links) =>
                  links.stopTask({
                    requesterThreadId: mine,
                    taskId: taskIdOf(envelope),
                    stoppedBy: "the user",
                  }),
                ),
              )
              .pipe(Effect.orDie);
      assert.equal(yield* assign(), "chain_stopped");
      network.beforeDeliver = undefined;
      const taskId = taskIdOf(sentTask(network));
      yield* onLaptop.inside(LinkService.LinkService.use((links) => links.flushOutbox));
      assert.lengthOf(cancelsSent(network, taskId), 1);
      assert.isFalse(stillRuns(yield* onServer.inside(runsFor(theirs, taskId))));
    }),
  ),
);

it.effect("after a crash, startup calls back only the tasks it never recorded", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { network, onLaptop, onServer, mine, theirs, linkId, assign } = yield* pair("crash");
      // Recorded before the crash: it must keep running.
      assert.equal(yield* assign("Recorded"), "assigned");
      const recorded = taskIdOf(sentTask(network));

      const intent = (taskId: string, createdAtMs: number, requester = mine) =>
        ({
          taskId: NodeId.make(taskId),
          linkId: LinkGroupId.make(linkId),
          chainId: LinkChainId.make(`chain:${taskId}`),
          parentTaskId: null,
          hop: 1,
          requester: { environmentId: laptop, threadId: requester },
          assignee: { environmentId: server, threadId: theirs },
          createdAtMs,
        }) satisfies LinkStore.LinkTaskIndexRow;
      // Sent in this order; the catch-up calls them back in it.
      const notSent = intent("link-task:not-sent", 1);
      const taken = intent("link-task:taken", 2);
      // Its requester's record cannot be read, so whether it was recorded is unknown.
      const unreadable = intent("link-task:unreadable", 3, ThreadId.make("thread:gone"));
      yield* onLaptop.inside(
        inStore((store) =>
          Effect.forEach([notSent, taken, unreadable], (row) => store.recordTask(row)),
        ),
      );
      // The laptop stopped after the server took this one, before recording it.
      const receipt = yield* deliver(network, {
        id: `task:${taken.taskId}`,
        linkId,
        sender: taken.requester,
        target: taken.assignee,
        body: {
          kind: "task",
          taskId: taken.taskId,
          chainId: taken.chainId,
          hop: 1,
          parentTaskId: null,
          text: "Taken before the crash",
          sender: { threadTitle: "fwai_code thread", projectTitle: "fwai_code", purpose: "" },
          requesterRuntimeMode: "full-access",
        },
      });
      assert.isTrue(receipt.accepted);
      assert.isTrue(stillRuns(yield* onServer.inside(runsFor(theirs, taken.taskId))));

      yield* restartLinks(network, laptop, onLaptop.context, `cancel:${taken.taskId}`);

      assert.lengthOf(cancelsSent(network, notSent.taskId), 1);
      assert.lengthOf(cancelsSent(network, taken.taskId), 1);
      assert.lengthOf(cancelsSent(network, unreadable.taskId), 0);
      assert.lengthOf(cancelsSent(network, recorded), 0);
      assert.isFalse(stillRuns(yield* onServer.inside(runsFor(theirs, taken.taskId))));
      assert.isTrue(stillRuns(yield* onServer.inside(runsFor(theirs, recorded))));
      const left = yield* onLaptop.inside(
        inStore((store) =>
          Effect.forEach([notSent, taken, unreadable], (row) => store.getTask(row.taskId)),
        ),
      );
      assert.deepEqual(
        left.map((row) => row?.taskId ?? null),
        [null, null, unreadable.taskId],
      );
    }),
  ),
);

it.effect("a task delivered again is taken again, runs once, and can still be cancelled", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { network, onServer, theirs, assign } = yield* pair("again");
      assert.equal(yield* assign(), "assigned");
      const task = sentTask(network);
      const taskId = taskIdOf(task);
      // The first answer was lost and the task comes again.
      assert.deepEqual(yield* deliver(network, task), { accepted: true, requiresApproval: false });
      // The server stopped after starting the run, before recording the task.
      yield* onServer.inside(inStore((store) => store.deleteTask(taskId)));
      assert.isTrue((yield* deliver(network, task)).accepted);
      assert.lengthOf(yield* onServer.inside(runsFor(theirs, taskId)), 1);
      assert.isNotNull(yield* onServer.inside(inStore((store) => store.getTask(taskId))));

      const cancel = yield* deliver(network, {
        id: `cancel:${taskId}`,
        linkId: task.linkId,
        sender: task.sender,
        target: task.target,
        body: { kind: "cancel", taskId, stoppedBy: "the user" },
      });
      assert.isTrue(cancel.accepted);
      assert.isFalse(stillRuns(yield* onServer.inside(runsFor(theirs, taskId))));
    }),
  ),
);

it.effect("a cancel arriving while its task is being taken is not dropped", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { network, onServer, mine, theirs, linkId } = yield* pair("cancel-race");
      const reached = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      // The server takes the task slowly: its first look at its runs waits.
      const slow = yield* startLinks(
        network,
        server,
        onServer.context,
        pauseFirstRunsRead(theirs, reached, release),
      );
      network.receivers.set(server, (delivery) =>
        LinkService.LinkService.use((links) => links.receive(delivery)).pipe(
          Effect.provideContext(slow),
        ),
      );
      const taskId = NodeId.make("link-task:race");
      const sender = { environmentId: laptop, threadId: mine };
      const target = { environmentId: server, threadId: theirs };
      const taking = yield* deliver(network, {
        id: `task:${taskId}`,
        linkId,
        sender,
        target,
        body: {
          kind: "task",
          taskId,
          chainId: LinkChainId.make("chain:race"),
          hop: 1,
          parentTaskId: null,
          text: "Deploy",
          sender: { threadTitle: "fwai_code thread", projectTitle: "fwai_code", purpose: "" },
          requesterRuntimeMode: "full-access",
        },
      }).pipe(Effect.forkChild);
      yield* Deferred.await(reached);
      const cancelling = yield* deliver(network, {
        id: `cancel:${taskId}`,
        linkId,
        sender,
        target,
        body: { kind: "cancel", taskId, stoppedBy: "the user" },
      }).pipe(Effect.forkChild);
      // The cancel gets as far as it can while the task is half taken.
      yield* Effect.yieldNow;
      yield* Deferred.succeed(release, undefined);
      assert.isTrue((yield* Fiber.join(taking)).accepted);
      assert.isTrue((yield* Fiber.join(cancelling)).accepted);
      assert.isFalse(stillRuns(yield* onServer.inside(runsFor(theirs, taskId))));
    }),
  ),
);

it.effect("leaving a group and a cancel return without waiting on an unreachable peer", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { network, onServer, mine, theirs, assign } = yield* pair("unreachable");
      const onOffice = yield* joinNetwork(network, office);
      const officeThread = yield* onOffice.inside(seedThread("unreachable-office", "docs"));
      const { linkId: serverGroup } = yield* onServer.inside(
        LinkService.LinkService.use((links) =>
          links.create({
            name: "Docs",
            members: [
              { threadId: theirs, purpose: "owns staging" },
              { threadId: officeThread, environmentId: office, purpose: "owns docs" },
            ],
          }),
        ),
      );
      assert.equal(yield* assign(), "assigned");
      const fromLaptop = sentTask(network);
      const taskId = taskIdOf(fromLaptop);
      const serverRun = (yield* onServer.inside(runsFor(theirs, taskId)))[0]!;
      // The server's run hands part of the task on to the office.
      assert.equal(
        yield* onServer.inside(
          assignCode({ callerThreadId: theirs, peerId: linkPeerId(officeThread), task: "Docs" }),
        ),
        "assigned",
        serverRun.status,
      );
      const derived = taskIdOf(sentTask(network));

      // From here the office holds every request open, as a machine that went away does.
      network.beforeDeliver = (envelope) =>
        envelope.target.environmentId === office ? Effect.never : Effect.void;
      const cancel = yield* deliver(network, {
        id: `cancel:${taskId}`,
        linkId: fromLaptop.linkId,
        sender: { environmentId: laptop, threadId: mine },
        target: fromLaptop.target,
        body: { kind: "cancel", taskId, stoppedBy: "the user" },
      });
      assert.isTrue(cancel.accepted);
      assert.isFalse(stillRuns(yield* onServer.inside(runsFor(theirs, taskId))));
      const queued = yield* onServer.inside(inStore((store) => store.listOutbox));
      assert.isTrue(queued.some(({ envelope }) => envelope.id === `cancel:${derived}`));

      const left = yield* deliver(network, {
        id: "left:office",
        linkId: serverGroup,
        sender: { environmentId: office, threadId: officeThread },
        target: { environmentId: server, threadId: theirs },
        body: { kind: "member-left", reason: "user" },
      });
      assert.isTrue(left.accepted);
    }),
  ),
);

it.effect("a home ignores an old-path leave from before the member was added back", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { network, onLaptop, mine, theirs, linkId } = yield* pair("left-before-rejoin");
      const member = { environmentId: server, threadId: theirs };
      const members = LinkService.LinkService.use((links) => links.snapshot).pipe(
        Effect.map(
          (snapshot) =>
            snapshot.groups
              .find((group) => group.linkId === linkId)
              ?.members.filter((candidate) => candidate.threadId === theirs).length ?? 0,
        ),
      );
      const leave = (version: number) =>
        deliver(network, {
          id: `left:${linkId}:${server}:${theirs}`,
          linkId,
          sender: member,
          target: { environmentId: laptop, threadId: mine },
          body: { kind: "member-left", reason: "user", version },
        });
      const setMember = (input: {
        readonly threadId: ThreadId;
        readonly environmentId?: EnvironmentId;
      }) =>
        onLaptop.inside(
          LinkService.LinkService.use((links) =>
            links.setMember({ linkId, ...input, purpose: "owns staging" }),
          ),
        );
      // A third member, so the group outlives the server's removal.
      yield* setMember({
        threadId: yield* onLaptop.inside(seedThread("left-before-rejoin-docs", "docs")),
      });
      const { version: before } = yield* onLaptop.inside(
        inStore((store) => store.groupVersions(linkId, member)),
      );
      yield* onLaptop.inside(
        LinkService.LinkService.use((links) => links.removeMember({ linkId, ...member })),
      );
      yield* setMember(member);
      assert.equal(yield* onLaptop.inside(members), 1);

      // Sent while it still held the view from before its removal: the re-add stands.
      assert.isTrue((yield* leave(before)).accepted);
      assert.equal(yield* onLaptop.inside(members), 1);
      // As of the view it was added back at, it leaves.
      const { joined } = yield* onLaptop.inside(
        inStore((store) => store.groupVersions(linkId, member)),
      );
      assert.isTrue((yield* leave(joined!)).accepted);
      assert.equal(yield* onLaptop.inside(members), 0);
    }),
  ),
);

it.effect(
  "an old-path removal from the home is ordered by the version that removed the member",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { network, onLaptop, onServer, mine, theirs, linkId } =
          yield* pair("removal-version");
        const home = { environmentId: laptop, threadId: mine };
        const target = { environmentId: server, threadId: theirs };
        const members = [
          { ...home, purpose: "owns fwai_code", title: "fwai_code", owner: null },
          { ...target, purpose: "owns staging", title: "staging", owner: null },
        ];
        const view = (group: LinkGroupId, version: number) =>
          deliver(network, {
            id: `joined:${group}:${server}:${theirs}`,
            linkId: group,
            sender: home,
            target,
            body: {
              kind: "member-joined",
              linkName: "removal",
              status: "active",
              members,
              version,
            },
          });
        const removal = (group: LinkGroupId, version?: number) =>
          deliver(network, {
            id: `left:${group}:${server}:${theirs}`,
            linkId: group,
            sender: home,
            target,
            body: {
              kind: "member-left",
              reason: "user",
              ...(version === undefined ? {} : { version }),
            },
          });
        const held = (group: LinkGroupId) =>
          onServer.inside(
            inStore((store) => store.listRemoteMemberships).pipe(
              Effect.map((rows) =>
                rows.filter((row) => row.linkId === group).map((row) => row.version),
              ),
            ),
          );
        const leftAt = (group: LinkGroupId) =>
          onServer.inside(inStore((store) => store.leftAt(group, theirs)));

        // The home sends the version that removed the member the old way.
        yield* onLaptop.inside(
          LinkService.LinkService.use((links) => links.removeMember({ linkId, ...target })),
        );
        const { version: removedAt } = yield* onLaptop.inside(
          inStore((store) => store.groupVersions(linkId)),
        );
        const sentRemoval = network.sent.findLast(
          (envelope) => envelope.body.kind === "member-left",
        );
        assert.deepStrictEqual(sentRemoval?.body, {
          kind: "member-left",
          reason: "user",
          version: removedAt,
        });

        const group = LinkGroupId.make("link:removal-version-held");
        assert.isTrue((yield* view(group, 3)).accepted);
        assert.deepStrictEqual(yield* held(group), [3]);
        // From before the view held (added back since): the member keeps its place.
        assert.isTrue((yield* removal(group, 2)).accepted);
        assert.deepStrictEqual(yield* held(group), [3]);
        // Removed at 6; a view at 5 the relay held back lands after it: the group stays gone.
        assert.isTrue((yield* removal(group, 6)).accepted);
        assert.deepStrictEqual(yield* held(group), []);
        assert.strictEqual(yield* leftAt(group), 6);
        assert.isTrue((yield* view(group, 5)).accepted);
        assert.deepStrictEqual(yield* held(group), []);
        // Added back: the group is there again.
        assert.isTrue((yield* view(group, 7)).accepted);
        assert.deepStrictEqual(yield* held(group), [7]);
        // From an older home, or through a relay that drops the field: out, at the version held.
        assert.isTrue((yield* removal(group)).accepted);
        assert.deepStrictEqual(yield* held(group), []);
        assert.strictEqual(yield* leftAt(group), 7);

        // A removal that lands before the view it follows ever did: that view stays out too.
        const unseen = LinkGroupId.make("link:removal-version-unseen");
        assert.isTrue((yield* removal(unseen, 9)).accepted);
        assert.strictEqual(yield* leftAt(unseen), 9);
        assert.isTrue((yield* view(unseen, 8)).accepted);
        assert.deepStrictEqual(yield* held(unseen), []);
        assert.isTrue((yield* view(unseen, 10)).accepted);
        assert.deepStrictEqual(yield* held(unseen), [10]);

        // Holding nothing, a removal from an account the thread is not shared with sets nothing.
        const stranger = LinkGroupId.make("link:removal-version-stranger");
        const planted = yield* network.receivers.get(server)!({
          ...asDelivery(network, {
            id: `left:${stranger}:${server}:${theirs}`,
            linkId: stranger,
            sender: home,
            target,
            body: { kind: "member-left", reason: "user", version: 2 ** 40 },
          }),
          actingAccountId: "mallory",
          relation: "shared",
        });
        assert.isTrue(planted.accepted);
        assert.isNull(yield* leftAt(stranger));
      }),
    ),
);

it.effect("a view queued again while the one before it is on the wire stays to be sent", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { network, onLaptop, mine, theirs, linkId } = yield* pair("requeued");
      const view = (version: number): RelayLinkEnvelope => ({
        id: `joined:${linkId}:${server}:${theirs}`,
        linkId,
        sender: { environmentId: laptop, threadId: mine },
        target: { environmentId: server, threadId: theirs },
        body: {
          kind: "member-joined",
          linkName: "requeued",
          status: "active",
          members: [
            {
              environmentId: laptop,
              threadId: mine,
              purpose: "owns fwai_code",
              title: "",
              owner: null,
            },
            {
              environmentId: server,
              threadId: theirs,
              purpose: version === 10 ? "owns staging" : "owns prod",
              title: "staging",
              owner: null,
            },
          ],
          version,
        },
      });
      yield* onLaptop.inside(inStore((store) => store.enqueue(view(10), 0)));
      // While version 10 is on the wire, a change queues version 11 under the same id.
      network.beforeDeliver = (envelope) =>
        envelope.body.kind === "member-joined" && envelope.body.version === 10
          ? onLaptop.inside(inStore((store) => store.enqueue(view(11), 1))).pipe(Effect.orDie)
          : Effect.void;
      yield* onLaptop.inside(LinkService.LinkService.use((links) => links.flushOutbox));
      network.beforeDeliver = undefined;
      const waiting = yield* onLaptop.inside(inStore((store) => store.listOutbox));
      assert.deepEqual(
        waiting.map(({ envelope }) =>
          envelope.body.kind === "member-joined" ? envelope.body.version : envelope.id,
        ),
        [11],
      );
    }),
  ),
);

it.effect("an ask arriving while its task is being taken finds the run, not a lost task", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { network, onServer, mine, theirs, linkId } = yield* pair("ask-race");
      const reached = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      // The server takes the task slowly: its first look at its runs waits.
      const slow = yield* startLinks(
        network,
        server,
        onServer.context,
        pauseFirstRunsRead(theirs, reached, release),
      );
      network.receivers.set(server, (delivery) =>
        LinkService.LinkService.use((links) => links.receive(delivery)).pipe(
          Effect.provideContext(slow),
        ),
      );
      const taskId = NodeId.make("link-task:ask-race");
      const sender = { environmentId: laptop, threadId: mine };
      const target = { environmentId: server, threadId: theirs };
      const taking = yield* deliver(network, {
        id: `task:${taskId}`,
        linkId,
        sender,
        target,
        body: {
          kind: "task",
          taskId,
          chainId: LinkChainId.make("chain:ask-race"),
          hop: 1,
          parentTaskId: null,
          text: "Deploy",
          sender: { threadTitle: "fwai_code thread", projectTitle: "fwai_code", purpose: "" },
          requesterRuntimeMode: "full-access",
        },
      }).pipe(Effect.forkChild);
      yield* Deferred.await(reached);
      const asking = yield* deliver(network, {
        id: `ask:${taskId}`,
        linkId,
        sender,
        target,
        body: { kind: "status", taskId, state: "running", ask: true },
      }).pipe(Effect.forkChild);
      // The ask gets as far as it can while the task is half taken.
      yield* Effect.yieldNow;
      yield* Deferred.succeed(release, undefined);
      assert.isTrue((yield* Fiber.join(taking)).accepted);
      assert.isTrue((yield* Fiber.join(asking)).accepted);
      yield* LinkService.LinkService.use((links) => links.flushOutbox).pipe(
        Effect.provideContext(slow),
      );
      const lost = network.sent.filter(
        (envelope) =>
          envelope.body.kind === "result" &&
          envelope.body.taskId === taskId &&
          envelope.body.outcome === "failed",
      );
      assert.deepEqual(lost, []);
      assert.isTrue(stillRuns(yield* onServer.inside(runsFor(theirs, taskId))));
    }),
  ),
);

it.effect("a run that reports on a task its requester ended is called back", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { network, onLaptop, onServer, mine, theirs, assign } = yield* pair("ended-status");
      assert.equal(yield* assign(), "assigned");
      const task = sentTask(network);
      const taskId = taskIdOf(task);
      // Stopped while the server is away; the cancel then goes missing (a power loss there).
      network.online.delete(server);
      yield* onLaptop.inside(
        LinkService.LinkService.use((links) =>
          links.stopTask({ requesterThreadId: mine, taskId, stoppedBy: "the user" }),
        ),
      );
      yield* onLaptop.inside(inStore((store) => store.dequeue(`cancel:${taskId}`)));
      network.online.add(server);
      const cancelsBefore = cancelsSent(network, taskId).length;
      assert.isTrue(stillRuns(yield* onServer.inside(runsFor(theirs, taskId))));
      // The run says how it goes: the laptop, which ended the task, calls it back.
      const receipt = yield* deliver(network, {
        id: `status:${taskId}`,
        linkId: task.linkId,
        sender: task.target,
        target: task.sender,
        body: { kind: "status", taskId, state: "running" },
      });
      assert.isTrue(receipt.accepted);
      yield* onLaptop.inside(LinkService.LinkService.use((links) => links.flushOutbox));
      assert.lengthOf(cancelsSent(network, taskId), cancelsBefore + 1);
      assert.isFalse(stillRuns(yield* onServer.inside(runsFor(theirs, taskId))));
    }),
  ),
);

it.effect("a task its assignee says it lost is called back too, for a copy still on its way", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { network, onLaptop, onServer, theirs, assign } = yield* pair("lost-copy");
      assert.equal(yield* assign(), "assigned");
      const task = sentTask(network);
      const taskId = taskIdOf(task);
      // The server answers an ask that it has no such task, while a copy of it still runs there.
      const receipt = yield* deliver(network, {
        id: `result:${taskId}`,
        linkId: task.linkId,
        sender: task.target,
        target: task.sender,
        body: { kind: "result", taskId, outcome: "failed", text: LinkService.LOST_RESULT },
      });
      assert.isTrue(receipt.accepted);
      yield* onLaptop.inside(LinkService.LinkService.use((links) => links.flushOutbox));
      assert.lengthOf(cancelsSent(network, taskId), 1);
      assert.isFalse(stillRuns(yield* onServer.inside(runsFor(theirs, taskId))));
    }),
  ),
);

it.effect("a run that reports on a task its requester has no record of is called back", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { network, onLaptop, onServer, theirs, assign } = yield* pair("disowned");
      assert.equal(yield* assign(), "assigned");
      const task = sentTask(network);
      const taskId = taskIdOf(task);
      // A power loss rolled the laptop back to before it recorded the task.
      yield* onLaptop.inside(inStore((store) => store.deleteTask(taskId)));
      yield* deliver(network, {
        id: `status:${taskId}`,
        linkId: task.linkId,
        sender: task.target,
        target: task.sender,
        body: { kind: "status", taskId, state: "running" },
      });
      yield* onLaptop.inside(LinkService.LinkService.use((links) => links.flushOutbox));
      assert.lengthOf(cancelsSent(network, taskId), 1);
      assert.isFalse(stillRuns(yield* onServer.inside(runsFor(theirs, taskId))));
    }),
  ),
);

it.effect("a requester whose own binding the relay refuses does not end its tasks", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const cases: ReadonlyArray<readonly [string, ReadonlyArray<string>, string]> = [
        // Only the peer is refused: it can no longer send anything back, so the task ends.
        ["peer refused", [server], "cancel"],
        // This side is refused too: its own binding, which says nothing about the peer.
        ["both refused", [server, laptop], "status"],
      ];
      for (const [name, refused, first] of cases) {
        const { network, onLaptop, mine, assign } = yield* pair(`access-${name}`);
        assert.equal(yield* assign(), "assigned", name);
        const task = sentTask(network);
        const taskId = taskIdOf(task);
        const next = yield* Deferred.make<string>();
        network.beforeDeliver = (envelope) =>
          envelope.id === `cancel:${taskId}` || envelope.id === `ask:${taskId}`
            ? Deferred.succeed(next, envelope.body.kind).pipe(Effect.asVoid)
            : Effect.void;
        for (const environmentId of refused) network.unauthorized.add(environmentId);
        // Someone looks at the chain: the relay is asked about both threads.
        if (task.body.kind !== "task") return assert.fail("not a task");
        const chainId = task.body.chainId;
        yield* onLaptop.inside(LinkService.LinkService.use((links) => links.getChain(chainId)));
        // The task ends and is called back, or the peer is asked after it.
        assert.equal(yield* Deferred.await(next), first, name);
        network.beforeDeliver = undefined;
        const record = (yield* onLaptop.inside(
          Orchestrator.OrchestratorV2.use((orchestrator) => orchestrator.getThreadProjection(mine)),
        )).subagents.find((subagent) => subagent.id === taskId);
        assert.equal(record?.status === "failed", first === "cancel", name);
      }
    }),
  ),
);

/** The thread's run for the task leaving the queue: when, and to what. */
const leftQueue = (threadId: ThreadId, taskId: NodeId) =>
  EventSink.EventSinkV2.use((sink) =>
    sink.stream({ threadId, afterSequence: 0, eventType: "run.updated" }).pipe(
      Stream.flatMap((stored) =>
        stored.event.type === "run.updated" &&
        stored.event.payload.linkTask?.taskId === taskId &&
        stored.event.payload.status !== "queued"
          ? Stream.make(stored.event)
          : Stream.empty,
      ),
      Stream.runHead,
      Effect.map(Option.getOrThrow),
    ),
  );

/**
 * The server's thread busy with a task from the server's own other thread, and the laptop's task
 * queued behind it. `finishOwn` ends the busy run (completed, unless `ended` says otherwise) and
 * returns once its result reached that thread, which the run's end reaction does only after it let
 * the queue go on.
 */
const queuedBehindOwnTask = (key: string) =>
  Effect.gen(function* () {
    const setup = yield* pair(key);
    const { onServer, theirs } = setup;
    const own = yield* onServer.inside(seedThread(`${key}-own`, "ops"));
    const ownTask = yield* onServer.inside(
      LinkService.LinkService.use((links) =>
        links
          .create({
            name: `${key}-own`,
            members: [
              { threadId: own, purpose: "runs ops" },
              { threadId: theirs, purpose: "owns staging" },
            ],
          })
          .pipe(
            Effect.andThen(sendUserMessage(own, `${key}-own-start`, "Check staging")),
            Effect.andThen(
              links.assign({ callerThreadId: own, peerId: linkPeerId(theirs), task: "Logs" }),
            ),
          ),
      ),
    );
    const [busy] = yield* onServer.inside(runsFor(theirs, ownTask.taskId));
    assert.equal(busy?.status, "starting");
    assert.equal(yield* setup.assign(), "assigned");
    const taskId = taskIdOf(sentTask(setup.network));
    const queued = yield* onServer.inside(runsFor(theirs, taskId));
    assert.deepEqual(
      queued.map((run) => run.status),
      ["queued"],
    );
    const finishOwn = (ended: Partial<OrchestrationV2Run> = {}) =>
      onServer.inside(
        Effect.gen(function* () {
          const sink = yield* EventSink.EventSinkV2;
          const now = yield* DateTime.now;
          yield* sink.write({
            events: [
              {
                id: EventId.make(`event:end:${busy!.id}`),
                type: "run.updated",
                threadId: theirs,
                runId: busy!.id,
                occurredAt: now,
                payload: {
                  ...busy!,
                  status: "completed",
                  startedAt: now,
                  completedAt: now,
                  ...ended,
                },
              },
            ],
          });
          yield* sink
            .stream({ threadId: own, afterSequence: 0, eventType: "subagent.updated" })
            .pipe(
              Stream.filter(
                (stored) =>
                  stored.event.type === "subagent.updated" &&
                  stored.event.payload.id === ownTask.taskId &&
                  stored.event.payload.status === (ended.status ?? "completed"),
              ),
              Stream.runHead,
            );
        }),
      );
    return { ...setup, taskId, finishOwn };
  });

const sinceMs = (from: DateTime.Utc, to: DateTime.Utc) =>
  DateTime.toEpochMillis(to) - DateTime.toEpochMillis(from);

it.effect(
  "after a restart, a queued task from another computer waits for its requester at most the limit, then runs once",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { network, onServer, theirs, taskId, finishOwn } =
          yield* queuedBehindOwnTask("ask-first");
        // The restart asks the laptop: still queued here. The laptop still wants it and says no more.
        yield* restartLinks(network, server, onServer.context, `status:${taskId}`);
        const askedAt = yield* DateTime.now;
        assert.deepEqual(
          network.sent.findLast((envelope) => envelope.id === `status:${taskId}`)?.body,
          {
            kind: "status",
            taskId,
            state: "queued",
          },
        );
        const started = yield* onServer.inside(leftQueue(theirs, taskId)).pipe(Effect.forkChild);
        // Its thread frees up meanwhile: the queue leaves it for now.
        yield* finishOwn();
        assert.deepEqual(
          (yield* onServer.inside(runsFor(theirs, taskId))).map((run) => run.status),
          ["queued"],
        );
        yield* TestClock.adjust(LinkService.START_ASK_WAIT);
        const start = yield* Fiber.join(started);
        assert.equal(start.payload.status, "starting");
        assert.equal(sinceMs(askedAt, start.occurredAt), 10_000);
        assert.lengthOf(yield* onServer.inside(runsFor(theirs, taskId)), 1);
        assert.lengthOf(cancelsSent(network, taskId), 0);
      }),
    ),
);

it.effect("after a restart, a queued task whose requester is offline starts without waiting", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { network, onServer, theirs, taskId, finishOwn } =
        yield* queuedBehindOwnTask("ask-offline");
      network.online.delete(laptop);
      const asked = yield* Deferred.make<void>();
      network.presenceAsked = () => Deferred.succeed(asked, undefined).pipe(Effect.asVoid);
      yield* startLinks(network, server, onServer.context);
      yield* Deferred.await(asked);
      const askedAt = yield* DateTime.now;
      const started = yield* onServer.inside(leftQueue(theirs, taskId)).pipe(Effect.forkChild);
      yield* finishOwn();
      // A wait would end only now, too late.
      yield* TestClock.adjust(LinkService.START_ASK_WAIT);
      const start = yield* Fiber.join(started);
      assert.equal(start.payload.status, "starting");
      assert.equal(sinceMs(askedAt, start.occurredAt), 0);
      // Nothing asked the laptop; once started, the run reports itself running as usual.
      const states = network.sent.flatMap((envelope) =>
        envelope.id === `status:${taskId}` && envelope.body.kind === "status"
          ? [envelope.body.state]
          : [],
      );
      assert.notInclude(states, "queued");
      assert.include(states, "running");
    }),
  ),
);

it.effect(
  "after a restart, a failure ahead of an asking task still holds the queue when the task is stopped",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { network, onLaptop, onServer, mine, theirs, taskId, finishOwn } =
          yield* queuedBehindOwnTask("ask-failed");
        const next = yield* onServer.inside(sendUserMessage(theirs, "ask-failed-next", "Next"));
        yield* restartLinks(network, server, onServer.context, `status:${taskId}`);
        // The busy run could not make its worktree: queued work would run in the project checkout.
        yield* finishOwn({
          status: "failed",
          startedAt: null,
          workspacePreparation: { type: "worktree", baseRef: "main" },
        });
        // The laptop's user stops the task while it asks; its run leaves the queue.
        yield* onLaptop.inside(
          LinkService.LinkService.use((links) =>
            links.stopTask({ requesterThreadId: mine, taskId, stoppedBy: "the user" }),
          ),
        );
        yield* onLaptop.inside(LinkService.LinkService.use((links) => links.flushOutbox));
        assert.equal(
          (yield* onServer.inside(leftQueue(theirs, taskId))).payload.status,
          "cancelled",
        );
        yield* TestClock.adjust(LinkService.START_ASK_WAIT);
        const { runs } = yield* onServer.inside(
          Orchestrator.OrchestratorV2.use((orchestrator) =>
            orchestrator.getThreadProjection(theirs),
          ),
        );
        const after = runs.find((run) => run.id === next.id);
        assert.equal(after?.status, "queued");
        assert.isTrue(after?.queueHeld);
      }),
    ),
);
