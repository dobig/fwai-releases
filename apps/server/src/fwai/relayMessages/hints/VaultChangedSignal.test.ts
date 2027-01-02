import { assert, it } from "@effect/vitest";
import {
  type RelayMessagesSyncRequest,
  VaultChangedMessage,
} from "@t3tools/contracts/fwai/relayApi";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import createChannelTables from "../../../persistence/fwai/Migrations/027_RelayMessages.ts";
import * as RelayMessageChannel from "../RelayMessageChannel.ts";
import * as RelayMessageTypes from "../RelayMessageTypes.ts";
import { hintDesktopMessages } from "./types.ts";
import * as VaultChangedSignal from "./VaultChangedSignal.ts";

const binding = { relayUrl: "https://relay.example.test", accountId: "acct", credential: "cred" };
const HINT_ID = "00000000-0000-4000-8000-000000000001";
const FORGED_ID = "00000000-0000-4000-8000-000000000002";
const hint = (id: string, extra: object = {}) => ({
  id,
  type: VaultChangedMessage.type,
  key: "vault",
  body: { cursor: "42" },
  ...extra,
});

it.effect(
  "a vault.changed delivery signals vault sync once; a redelivery or one from an environment does not",
  () =>
    Effect.gen(function* () {
      const requests = yield* Queue.unbounded<RelayMessagesSyncRequest>();
      // What the relay answers next; nothing once taken.
      const answers: Array<ReadonlyArray<unknown>> = [[hint(HINT_ID)]];
      let signals = 0;
      const signal = VaultChangedSignal.make();
      const counted: VaultChangedSignal.VaultChangedSignalService = {
        changed: Effect.sync(() => void (signals += 1)).pipe(Effect.andThen(signal.changed)),
        subscribe: signal.subscribe,
      };
      const hints = yield* signal.subscribe;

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
      const context = yield* Layer.build(
        RelayMessageChannel.layer.pipe(
          Layer.provide([
            Layer.succeedContext(database),
            Layer.effect(
              RelayMessageTypes.DesktopMessageTypes,
              Effect.map(hintDesktopMessages, (feature) => RelayMessageTypes.make(feature.types)),
            ).pipe(Layer.provide(Layer.succeed(VaultChangedSignal.VaultChangedSignal, counted))),
            Layer.succeed(RelayMessageChannel.RelayMessageBinding, {
              read: Effect.succeed(binding),
              peek: Effect.succeed(binding),
            }),
            Layer.succeed(RelayMessageChannel.RelayMessageTransport, {
              sync: (_, request) =>
                Queue.offer(requests, request).pipe(
                  Effect.as({
                    _tag: "Ok" as const,
                    response: { results: [], receive: answers.shift() ?? [], more: false },
                  }),
                ),
            }),
            Layer.succeed(RelayMessageChannel.RelayMessageReconnects, Stream.empty),
            SecureRandom.layerWebCrypto,
          ]),
        ),
      );
      const catchUp = Context.get(context, RelayMessageChannel.RelayMessageCatchUp);

      yield* hints.pipe(Stream.take(1), Stream.runDrain);
      assert.strictEqual(signals, 1);
      assert.include((yield* Queue.take(requests)).accepts, VaultChangedMessage.type);
      assert.isTrue(yield* catchUp.catchUp(() => true));
      assert.include(
        (yield* Queue.takeAll(requests)).flatMap((request) => request.ack),
        HINT_ID,
      );

      // The relay sends it again (the ack was lost), with one an environment sent.
      answers.push([
        hint(HINT_ID),
        hint(FORGED_ID, { key: "forged", from: { accountId: "acct", environmentId: "other" } }),
      ]);
      assert.isTrue(yield* catchUp.catchUp(() => true));
      assert.include(
        (yield* Queue.takeAll(requests)).flatMap((request) => request.ack),
        FORGED_ID,
      );
      assert.strictEqual(signals, 1);
    }).pipe(Effect.scoped),
);
