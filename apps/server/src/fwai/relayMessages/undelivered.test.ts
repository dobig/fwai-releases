import { assert, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts";
import {
  defineRelayMessageType,
  LINK_MESSAGE_TYPE_PREFIX,
  type RelayMessagesSyncRequest,
  type RelayUndeliveredBody,
  SHARE_MESSAGE_TYPE_PREFIX,
  VAULT_MESSAGE_TYPE_PREFIX,
} from "@t3tools/contracts/fwai/relayApi";
import type { FwaiStage } from "@t3tools/shared/fwaiDesktopIdentity";
import { FWAI_FEATURE_STAGES } from "@t3tools/shared/fwaiFeatureStages";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import createChannelTables from "../../persistence/fwai/Migrations/027_RelayMessages.ts";
import { FwaiFeatureGate } from "../fwaiFeatureGate.ts";
import * as LinkChannelPort from "./link/LinkChannelPort.ts";
import * as RelayMessageChannel from "./RelayMessageChannel.ts";
import * as RelayMessageTypes from "./RelayMessageTypes.ts";
import { ShareAcceptedSignal } from "./share/ShareAcceptedSignal.ts";
import {
  type DesktopFeatureMessages,
  featureDesktopMessages,
  withUndelivered,
} from "./undelivered.ts";

const Note = defineRelayMessageType({
  type: "test.note",
  latest: false,
  maxTtlSeconds: 600,
  body: Schema.Struct({ text: Schema.String }),
});
const binding = { relayUrl: "https://relay.example.test", accountId: "acct", credential: "cred" };

const withStage = (
  environment: FwaiStage,
  stages: Readonly<Record<string, FwaiStage>> = FWAI_FEATURE_STAGES,
) => Effect.provideService(FwaiFeatureGate, { environment, stages, rpcs: {}, httpPaths: {} });

/** The table as before these features opened on staging and prod. */
const DEV_ONLY = {
  ...FWAI_FEATURE_STAGES,
  shareMessages: "dev",
  linkMessages: "dev",
  vaultMessages: "dev",
} as const;

/** The first sync request a channel with these types makes, if any within an hour. */
const firstRequest = (types: ReadonlyArray<RelayMessageTypes.DesktopMessageHandling<unknown>>) =>
  Effect.gen(function* () {
    const calls = yield* Queue.unbounded<RelayMessagesSyncRequest>();
    const database = yield* Layer.build(
      Layer.effect(
        SqlClient.SqlClient,
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* createChannelTables;
          return sql;
        }),
      ).pipe(Layer.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
    );
    yield* Layer.build(
      RelayMessageChannel.layer.pipe(
        Layer.provide([
          Layer.succeedContext(database),
          RelayMessageTypes.layer(types),
          Layer.succeed(RelayMessageChannel.RelayMessageBinding, {
            read: Effect.succeed(binding),
            peek: Effect.succeed(binding),
          }),
          Layer.succeed(RelayMessageChannel.RelayMessageTransport, {
            sync: (_, request) =>
              Queue.offer(calls, request).pipe(
                Effect.as({
                  _tag: "Ok" as const,
                  response: { results: [], receive: [], more: false },
                }),
              ),
          }),
          Layer.succeed(RelayMessageChannel.RelayMessageReconnects, Stream.empty),
          SecureRandom.layerWebCrypto,
        ]),
      ),
    );
    yield* TestClock.adjust("1 hour");
    return yield* Queue.poll(calls);
  });

const notice = (type: string): RelayUndeliveredBody => ({
  id: "00000000-0000-4000-8000-000000000001",
  type,
  key: "k",
  reason: "expired",
});

it.effect("registers only the vault hint, where its switch is open, so nothing more is sent", () =>
  Effect.gen(function* () {
    for (const [stage, stages, open] of [
      ["dev", DEV_ONLY, ["vault.changed"]],
      ["prod", DEV_ONLY, []],
      ["prod", FWAI_FEATURE_STAGES, ["vault.changed"]],
    ] as const) {
      const features = yield* featureDesktopMessages().pipe(withStage(stage, stages));
      assert.deepStrictEqual(
        features.map((feature) => feature.definition.type),
        [...open],
      );
      const types = [
        RelayMessageTypes.handling({ definition: Note, handle: () => Effect.void }),
        ...features,
      ];
      const request = yield* firstRequest(types);
      assert.isTrue(request._tag === "Some");
      if (request._tag === "Some") {
        assert.deepStrictEqual(request.value.accepts, [Note.type, ...open]);
        assert.deepStrictEqual(request.value.send, []);
      }
    }
    // Closed, they leave the channel silent.
    assert.strictEqual(
      (yield* firstRequest(yield* featureDesktopMessages().pipe(withStage("prod", DEV_ONLY))))._tag,
      "None",
    );
  }).pipe(Effect.scoped),
);

it.effect("registers a feature's types only where its stage is open", () =>
  Effect.gen(function* () {
    const typeOf = (type: string): DesktopFeatureMessages => ({
      types: [
        RelayMessageTypes.handling({
          definition: defineRelayMessageType({ type, latest: true, body: Schema.Unknown }),
          handle: () => Effect.void,
        }),
      ],
      undelivered: [],
    });
    const features = {
      shareMessages: Effect.succeed(typeOf("share.grants")),
      linkMessages: Effect.succeed(typeOf("link.view")),
      vaultMessages: Effect.succeed(typeOf("vault.changed")),
    };
    const registered = (stage: FwaiStage, stages: Readonly<Record<string, FwaiStage>>) =>
      featureDesktopMessages(features).pipe(
        withStage(stage, stages),
        Effect.map((types) => types.map((type) => type.definition.type)),
      );
    const all = ["share.grants", "link.view", "vault.changed"];
    assert.deepStrictEqual(yield* registered("dev", DEV_ONLY), all);
    assert.deepStrictEqual(yield* registered("staging", DEV_ONLY), []);
    assert.deepStrictEqual(yield* registered("prod", DEV_ONLY), []);
    assert.deepStrictEqual(yield* registered("staging", FWAI_FEATURE_STAGES), all);
    assert.deepStrictEqual(yield* registered("prod", FWAI_FEATURE_STAGES), all);
  }),
);

it.effect("hands each undelivered notice to the feature its type prefix names, once", () =>
  Effect.gen(function* () {
    const seen: Array<string> = [];
    const feature = (prefix: string): DesktopFeatureMessages => ({
      types: [],
      undelivered: [
        { prefix, onUndelivered: (body) => Effect.sync(() => seen.push(`${prefix}${body.type}`)) },
      ],
    });
    const handlings = withUndelivered([
      feature(SHARE_MESSAGE_TYPE_PREFIX),
      feature(LINK_MESSAGE_TYPE_PREFIX),
    ]);
    const types = RelayMessageTypes.make(handlings);
    assert.deepStrictEqual([...types.keys()], ["relay.undelivered"]);
    const handle = types.get("relay.undelivered")!.handle!;
    const deliver = (body: RelayUndeliveredBody, from?: { accountId: string }) =>
      handle({ id: body.id, type: "relay.undelivered", key: body.id, body, ...(from && { from }) });

    yield* deliver(notice("link.task"));
    yield* deliver(notice("share.grants"));
    yield* deliver(notice(`${VAULT_MESSAGE_TYPE_PREFIX}changed`));
    yield* deliver(notice("linked.task"));
    yield* deliver(notice("link.result"), { accountId: "other" });
    assert.deepStrictEqual(seen, ["link.link.task", "share.share.grants"]);

    assert.deepStrictEqual(withUndelivered([{ types: [], undelivered: [] }]), []);
    assert.throws(() => withUndelivered([feature("link."), feature("link.task")]));
    assert.throws(() => withUndelivered([feature("link."), feature("link.")]));
    const twice = feature("link.");
    assert.throws(() => withUndelivered([twice, twice]));
  }),
);

it.effect("keeps links on their envelopes until the channel provides an open port", () =>
  Effect.gen(function* () {
    const port = yield* LinkChannelPort.LinkChannelPort;
    assert.isFalse(yield* port.open);
    assert.deepStrictEqual(yield* port.pending, []);
    assert.isFalse(yield* port.settle("task-1"));
    let recorded = false;
    const sent = yield* Effect.exit(
      port.sendTask({
        task: {} as never,
        record: Effect.sync(() => {
          recorded = true;
        }),
      }),
    );
    assert.isTrue(Exit.isFailure(sent));
    assert.isFalse(recorded);
    assert.deepStrictEqual(yield* Stream.runCollect(port.events), []);
  }),
);

it.effect("fails inbound link deliveries until LinkService binds, then hands them over", () =>
  Effect.gen(function* () {
    const unboundDefault = yield* LinkChannelPort.LinkInbound;
    assert.isTrue(Exit.isFailure(yield* Effect.exit(unboundDefault.handlers)));

    const context = yield* Layer.build(LinkChannelPort.layerInbound);
    const inbound = Context.get(context, LinkChannelPort.LinkInbound);
    assert.isTrue(Exit.isFailure(yield* Effect.exit(inbound.handlers)));
    const handlers: LinkChannelPort.LinkInboundHandlers = {
      existing: () => Effect.succeed(null),
      applyView: () => Effect.void,
      membership: () => Effect.void,
      receive: () => Effect.succeed({ accepted: true }),
      sendLegacy: () => Effect.void,
      home: () => Effect.succeed(null),
    };
    yield* inbound.bind(handlers);
    assert.strictEqual(yield* inbound.handlers, handlers);
  }).pipe(Effect.scoped),
);

it.effect("tells listeners each thread whose shares the relay accepted", () =>
  Effect.gen(function* () {
    const context = yield* Layer.build(ShareAcceptedSignal.layer);
    const signal = Context.get(context, ShareAcceptedSignal);
    const changes = yield* signal.subscribe;
    const listener = yield* changes.pipe(Stream.take(2), Stream.runCollect, Effect.forkScoped);
    yield* signal.accepted(ThreadId.make("t1"));
    yield* signal.accepted(ThreadId.make("t2"));
    assert.deepStrictEqual(yield* Fiber.join(listener), ["t1", "t2"]);
  }).pipe(Effect.scoped),
);
