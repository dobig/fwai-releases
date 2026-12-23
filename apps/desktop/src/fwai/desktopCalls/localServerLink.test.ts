import { assert, describe, it } from "@effect/vitest";
import {
  type FwaiDesktopRequest,
  FwaiDesktopRequestId,
  type FwaiDesktopResponse,
} from "@t3tools/contracts";
import type * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";

import {
  type LinkEndpoint,
  type LocalServer,
  serveLocalServer,
  waitUntilReady,
} from "./localServerLink.ts";
import type { DesktopCallOutcome } from "./serveDesktopCalls.ts";

class Unauthorized extends Schema.TaggedError<Unauthorized>()("Unauthorized", {}) {}
class NotLocal extends Schema.TaggedError<NotLocal>()("NotLocal", {}) {}

const isNotLocal = Schema.is(NotLocal);

const endpoint = (accessToken: string): LinkEndpoint => ({
  httpBaseUrl: "http://127.0.0.1:3773/",
  accessToken,
});

const request = (id: string): FwaiDesktopRequest => ({
  requestId: FwaiDesktopRequestId.make(id),
  call: { action: "read" },
});

const read: DesktopCallOutcome = {
  result: {
    action: "read",
    desktop: { appVersion: "1.0.21", platform: "darwin", arch: "arm64" },
  },
};

/** A server end that the test drives: one socket per `connect`, closed by `drop`. */
const makeServerEnd = Effect.gen(function* () {
  const requests = yield* Queue.unbounded<FwaiDesktopRequest, Cause.Done>();
  const answered = yield* Queue.unbounded<FwaiDesktopResponse>();
  const closed = yield* Deferred.make<void>();
  return {
    requests,
    answered,
    drop: Queue.end(requests).pipe(Effect.andThen(Deferred.succeed(closed, undefined))),
    link: {
      calls: {
        serve: Stream.fromQueue(requests),
        respond: (response: FwaiDesktopResponse) =>
          Queue.offer(answered, response).pipe(Effect.asVoid),
      },
      closed: Deferred.await(closed),
    },
  };
});

const server = (options: {
  readonly authorize: Effect.Effect<LinkEndpoint, Unauthorized>;
  readonly available?: Effect.Effect<void>;
}): LocalServer<Unauthorized, never> => ({
  key: "backend:primary",
  available: options.available ?? Effect.void,
  authorize: options.authorize,
  refused: (cause) =>
    cause.reasons.some((reason) => reason._tag === "Fail" && isNotLocal(reason.error)),
});

describe("serveLocalServer", () => {
  it.effect("a call's follow-up outlives the link it drops, as restarting the server does", () =>
    Effect.gen(function* () {
      const end = yield* makeServerEnd;
      const linkScopeClosed = yield* Deferred.make<void>();
      const restarted = yield* Deferred.make<void>();
      let linked = 0;
      yield* serveLocalServer({
        server: server({
          authorize: Effect.succeed(endpoint("token-1")),
          // One link only: the next would wait for the restarted server.
          available: Effect.suspend(() => (linked === 0 ? Effect.void : Effect.never)),
        }),
        connect: () =>
          Effect.gen(function* () {
            linked += 1;
            yield* Effect.addFinalizer(() => Deferred.succeed(linkScopeClosed, undefined));
            return end.link;
          }),
        handle: () =>
          Effect.succeed({
            ...read,
            // Stopping the server closes the socket, which ends the link and closes its scope;
            // the restart still has to finish after that.
            afterResponding: end.drop.pipe(
              Effect.andThen(Deferred.await(linkScopeClosed)),
              Effect.andThen(Deferred.succeed(restarted, undefined)),
              Effect.asVoid,
            ),
          }),
        followUps: yield* Effect.scope,
      }).pipe(Effect.forkScoped);

      yield* Queue.offer(end.requests, request("request-1"));
      assert.strictEqual((yield* Queue.take(end.answered)).outcome.type, "ok");
      yield* Deferred.await(restarted);
      assert.strictEqual(linked, 1);
    }).pipe(Effect.scoped),
  );

  it.effect("a link whose session the server rejected signs in afresh on the next one", () =>
    Effect.gen(function* () {
      const end = yield* makeServerEnd;
      const minted: Array<string> = [];
      const connected: Array<string> = [];
      yield* serveLocalServer({
        server: server({
          authorize: Effect.sync(() => {
            minted.push(`token-${minted.length + 1}`);
            return endpoint(minted.at(-1)!);
          }),
        }),
        connect: (link) =>
          Effect.suspend(() => {
            connected.push(link.accessToken);
            // The first session was revoked while the app ran: the ticket request answers 401.
            return link.accessToken === "token-1"
              ? Effect.fail(new Unauthorized())
              : Effect.succeed(end.link);
          }),
        handle: () => Effect.succeed(read),
        followUps: yield* Effect.scope,
      }).pipe(Effect.forkScoped);

      yield* Effect.yieldNow;
      assert.deepStrictEqual(connected, ["token-1"]);
      yield* TestClock.adjust(Duration.seconds(1));
      yield* Queue.offer(end.requests, request("request-1"));
      assert.strictEqual((yield* Queue.take(end.answered)).outcome.type, "ok");
      assert.deepStrictEqual(connected, ["token-1", "token-2"]);
    }).pipe(Effect.scoped),
  );

  it.effect("stops when the server refuses this desktop, instead of asking again", () =>
    Effect.gen(function* () {
      let authorized = 0;
      const serving = yield* serveLocalServer({
        server: server({
          authorize: Effect.sync(() => {
            authorized += 1;
            return endpoint("token-1");
          }),
        }),
        connect: () => Effect.fail(new NotLocal()),
        handle: () => Effect.succeed(read),
        followUps: yield* Effect.scope,
      }).pipe(Effect.forkScoped);

      yield* Fiber.join(serving);
      assert.strictEqual(authorized, 1);
    }).pipe(Effect.scoped),
  );
});

describe("waitUntilReady", () => {
  it.effect("waits while the backend is stopped and returns once it is ready", () =>
    Effect.gen(function* () {
      const ready = yield* SubscriptionRef.make(false);
      const instance = {
        waitForReady: () => Effect.succeed(false),
        fwaiReadyChanges: SubscriptionRef.changes(ready),
      };

      const waiting = yield* waitUntilReady(instance).pipe(Effect.forkScoped);
      yield* Effect.yieldNow;
      assert.isTrue(Option.isNone(Option.fromNullishOr(waiting.pollUnsafe())));

      yield* SubscriptionRef.set(ready, true);
      yield* Fiber.join(waiting);
    }).pipe(Effect.scoped),
  );
});
