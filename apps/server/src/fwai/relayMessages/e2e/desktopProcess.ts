// oxlint-disable-next-line effecttsgo/node-builtin-import -- NodeHttpServer serves a node:http server.
import * as NodeHttp from "node:http";

import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { RELAY_MESSAGES_WAKE_ROUTE } from "@t3tools/contracts/fwai/relayApi";
import { RELAY_LINK_DELIVERY_HEADER } from "@t3tools/shared/relayJwt";
import * as Clock from "effect/Clock";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import {
  E2eForward,
  E2eNotice,
} from "../../../../../../infra/relay/src/fwai/messages/e2e/e2eTypes.ts";
import * as SqlitePersistence from "../../../persistence/Sqlite.ts";
import * as RelayMessageChannel from "../RelayMessageChannel.ts";
import * as RelayMessageTypes from "../RelayMessageTypes.ts";
import { verifyWakeProof } from "../wakeRoute.ts";

// A computer of the end-to-end run (infra/relay/scripts/fwai-messages-e2e.ts): the server's real
// message channel — SQLite file with every server migration, HTTP transport, durable inbox — and its
// wake check, served on a local port. Also serves /e2e/send and /e2e/state for the run.

const env = (name: string) => {
  const value = process.env[name];
  if (value === undefined || value === "") throw new Error(`${name} is required`);
  return value;
};
const port = Number(env("E2E_DESKTOP_PORT"));
const binding = {
  relayUrl: env("E2E_RELAY_URL"),
  accountId: env("E2E_ACCOUNT"),
  credential: env("E2E_CREDENTIAL"),
};
const environmentId = env("E2E_ENVIRONMENT_ID");

const record = Effect.fn("e2e.record")(function* (kind: string, uid: string, at: number) {
  const sql = yield* SqlClient.SqlClient;
  const handledAt = yield* Clock.currentTimeMillis;
  yield* sql`INSERT INTO e2e_log (kind, uid, at, handled_at) VALUES (${kind}, ${uid}, ${at}, ${handledAt})`;
});

const layerTypes = Layer.effect(
  RelayMessageTypes.DesktopMessageTypes,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`CREATE TABLE IF NOT EXISTS e2e_log (rid INTEGER PRIMARY KEY AUTOINCREMENT,
      kind TEXT NOT NULL, uid TEXT NOT NULL, at INTEGER NOT NULL, handled_at INTEGER NOT NULL)`;
    const logged = (kind: string) => (uid: string, at: number) =>
      record(kind, uid, at).pipe(Effect.provideService(SqlClient.SqlClient, sql));
    const uidOf = (body: unknown) =>
      typeof body === "object" && body !== null && "uid" in body ? String(body.uid) : "";
    return RelayMessageTypes.make([
      RelayMessageTypes.handling({
        definition: E2eNotice,
        handle: (delivery) => logged("notice")(delivery.body.uid, delivery.body.at),
        onFailed: (delivery, reason) => logged(`failed:${reason}`)(uidOf(delivery.body), 0),
      }),
      RelayMessageTypes.handling({
        definition: E2eForward,
        handle: (delivery) => logged("forward")(delivery.body.uid, delivery.body.at),
        onRefused: (message, code) => logged(`refused:${code}`)(uidOf(message.body), 0),
        onFailed: (delivery, reason) => logged(`failed:${reason}`)(uidOf(delivery.body), 0),
      }),
    ]);
  }),
);

const SendRequest = Schema.Struct({
  uid: Schema.String,
  toAccount: Schema.String,
  toEnv: Schema.String,
});
const decodeSend = Schema.decodeUnknownEffect(Schema.fromJsonString(SendRequest));

const routes = Layer.mergeAll(
  HttpRouter.add(
    "POST",
    RELAY_MESSAGES_WAKE_ROUTE,
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const verified = yield* verifyWakeProof({
        proof: request.headers[RELAY_LINK_DELIVERY_HEADER],
        body: yield* request.text,
        publicKey: env("E2E_MINT_PUBLIC_KEY"),
        issuer: env("E2E_RELAY_ISSUER"),
        environmentId,
      });
      if (!verified) return HttpServerResponse.empty({ status: 401 });
      yield* (yield* RelayMessageChannel.RelayMessageChannel).wake;
      return HttpServerResponse.empty({ status: 202 });
    }).pipe(Effect.orDie),
  ),
  HttpRouter.add(
    "POST",
    "/e2e/send",
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const input = yield* decodeSend(yield* request.text);
      const sql = yield* SqlClient.SqlClient;
      const channel = yield* RelayMessageChannel.RelayMessageChannel;
      const at = yield* Clock.currentTimeMillis;
      yield* sql.withTransaction(
        Effect.gen(function* () {
          yield* channel.send({
            type: E2eForward.type,
            key: `forward-${input.uid.length % 3}`,
            body: { ...input, at },
            ttlSeconds: 3600,
          });
          yield* sql`INSERT INTO e2e_log (kind, uid, at, handled_at) VALUES ('sent', ${input.uid}, ${at}, ${at})`;
        }),
      );
      return HttpServerResponse.empty({ status: 204 });
    }).pipe(Effect.orDie),
  ),
  HttpRouter.add(
    "GET",
    "/e2e/state",
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const log =
        yield* sql`SELECT kind, uid, at, handled_at AS "handledAt" FROM e2e_log ORDER BY rid`;
      const outbox = yield* sql<{
        readonly n: number;
      }>`SELECT COUNT(*) AS n FROM fwai_message_outbox`;
      const pending = yield* sql<{ readonly n: number }>`
        SELECT COUNT(*) AS n FROM fwai_message_inbox WHERE state = 'pending'`;
      const inbox = yield* sql`SELECT id, received_at AS "receivedAt" FROM fwai_message_inbox`;
      return HttpServerResponse.jsonUnsafe({
        log,
        inbox,
        outbox: Number(outbox[0]?.n),
        pending: Number(pending[0]?.n),
      });
    }).pipe(Effect.orDie),
  ),
);

const layerChannel = RelayMessageChannel.layer.pipe(
  Layer.provide([
    layerTypes,
    Layer.succeed(RelayMessageChannel.RelayMessageBinding, {
      read: Effect.succeed(binding),
      peek: Effect.succeed(binding),
    }),
    RelayMessageChannel.layerTransport,
    Layer.succeed(RelayMessageChannel.RelayMessageReconnects, Stream.empty),
    SecureRandom.layerWebCrypto,
  ]),
);

HttpRouter.serve(routes).pipe(
  Layer.provide(layerChannel),
  Layer.provideMerge(SqlitePersistence.layerFromPath(env("E2E_DB_PATH"))),
  Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  Layer.provide(NodeHttpServer.layer(() => NodeHttp.createServer(), { port })),
  Layer.provide(Logger.layer([Logger.consoleJson])),
  Layer.launch,
  NodeRuntime.runMain,
);
