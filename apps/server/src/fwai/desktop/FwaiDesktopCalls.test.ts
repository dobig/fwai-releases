// fwai: desktop calls reach only a desktop app on this server's computer; with none serving a
// call fails at once, and a desktop that goes away stops serving.
import { assert, describe, it } from "@effect/vitest";
import {
  AuthSessionId,
  type AuthAccountPrincipal,
  type FwaiDesktopInfo,
  type FwaiDesktopRequest,
  type FwaiDesktopRpcError,
  ThreadShareId,
  WS_METHODS,
} from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../../orchestration-v2/ProjectStore.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as ThreadAccessPolicy from "../../threadShare/ThreadAccessPolicy.ts";
import * as FwaiDesktopCalls from "./FwaiDesktopCalls.ts";

/** The desktop's info, as the tool reads it. */
const readOf = (calls: FwaiDesktopCalls.FwaiDesktopCalls["Service"]) =>
  calls
    .call({ action: "read" })
    .pipe(Effect.map((result) => (result.action === "read" ? result.desktop : undefined)));

const desktop = {
  sessionId: AuthSessionId.make("session-desktop"),
  subject: FwaiDesktopCalls.DESKTOP_BOOTSTRAP_SUBJECT,
};
const info: FwaiDesktopInfo = { appVersion: "1.0.21", platform: "darwin", arch: "arm64" };

/** Serves `caller`'s stream in the scope, answering each request with `answer`. */
const serveWith = (
  calls: FwaiDesktopCalls.FwaiDesktopCalls["Service"],
  caller: FwaiDesktopCalls.FwaiDesktopCaller,
  answer: (request: FwaiDesktopRequest) => Effect.Effect<void, FwaiDesktopRpcError>,
) =>
  Effect.gen(function* () {
    const requests = yield* calls.connect(caller);
    return yield* Stream.runForEach(requests, answer).pipe(Effect.forkScoped);
  });

const readAnswer =
  (calls: FwaiDesktopCalls.FwaiDesktopCalls["Service"]) => (request: FwaiDesktopRequest) =>
    calls.respond(desktop, {
      requestId: request.requestId,
      outcome: { type: "ok", result: { action: "read", desktop: info } },
    });

describe("FwaiDesktopCalls", () => {
  it.effect("runs a call in the desktop serving this server and returns its answer", () =>
    Effect.gen(function* () {
      const calls = FwaiDesktopCalls.makeWith();
      const seen: Array<FwaiDesktopRequest> = [];
      yield* serveWith(calls, desktop, (request) =>
        Effect.sync(() => seen.push(request)).pipe(Effect.andThen(readAnswer(calls)(request))),
      );
      assert.deepStrictEqual(yield* readOf(calls), info);
      assert.deepStrictEqual(
        seen.map((request) => request.call),
        [{ action: "read" }],
      );
    }).pipe(Effect.scoped),
  );

  it.effect("fails at once with no desktop serving, and again once it went away", () =>
    Effect.gen(function* () {
      const calls = FwaiDesktopCalls.makeWith();
      const before = yield* Effect.flip(readOf(calls));
      assert.strictEqual(before.code, "desktop_not_connected");

      const scope = yield* Scope.make();
      yield* serveWith(calls, desktop, readAnswer(calls)).pipe(Scope.provide(scope));
      assert.deepStrictEqual(yield* readOf(calls), info);
      yield* Scope.close(scope, Exit.void);

      const after = yield* Effect.flip(readOf(calls));
      assert.strictEqual(after.code, "desktop_not_connected");
    }),
  );

  it.effect(
    "fails a waiting call when its desktop goes away, without waiting for the timeout",
    () =>
      Effect.gen(function* () {
        const calls = FwaiDesktopCalls.makeWith({ timeoutMs: 600_000 });
        const scope = yield* Scope.make();
        const asked = yield* Deferred.make<void>();
        yield* serveWith(calls, desktop, () => Deferred.succeed(asked, undefined)).pipe(
          Scope.provide(scope),
        );
        const waiting = yield* Effect.forkChild(Effect.flip(readOf(calls)));
        yield* Deferred.await(asked);
        yield* Scope.close(scope, Exit.void);
        assert.strictEqual((yield* Fiber.join(waiting)).code, "no_answer");
      }),
  );

  it.effect("passes the desktop's failure back to the caller", () =>
    Effect.gen(function* () {
      const calls = FwaiDesktopCalls.makeWith();
      yield* serveWith(calls, desktop, (request) =>
        calls.respond(desktop, {
          requestId: request.requestId,
          outcome: { type: "error", message: "Updates are disabled by policy." },
        }),
      );
      const error = yield* Effect.flip(readOf(calls));
      assert.strictEqual(error.code, "desktop_failed");
      assert.strictEqual(error.message, "Updates are disabled by policy.");
    }).pipe(Effect.scoped),
  );

  it.effect("a desktop signed in with a local grant serves a server it did not launch", () =>
    Effect.gen(function* () {
      const calls = FwaiDesktopCalls.makeWith();
      const local = {
        sessionId: AuthSessionId.make("session-local-grant"),
        subject: FwaiDesktopCalls.DESKTOP_LOCAL_GRANT_SUBJECT,
      };
      yield* serveWith(calls, local, (request) =>
        calls.respond(local, {
          requestId: request.requestId,
          outcome: { type: "ok", result: { action: "read", desktop: info } },
        }),
      );
      assert.deepStrictEqual(yield* readOf(calls), info);
    }).pipe(Effect.scoped),
  );

  it.effect("a call may wait longer than the default for its answer", () =>
    Effect.gen(function* () {
      const calls = FwaiDesktopCalls.makeWith({ timeoutMs: 1_000 });
      yield* serveWith(calls, desktop, () => Effect.void);
      const long = yield* Effect.forkChild(
        Effect.flip(calls.call({ action: "read" }, { timeout: Duration.minutes(5) })),
      );
      yield* TestClock.adjust(Duration.seconds(1));
      assert.isUndefined(long.pollUnsafe());
      yield* TestClock.adjust(Duration.minutes(5));
      assert.strictEqual((yield* Fiber.join(long)).code, "no_answer");
    }).pipe(Effect.scoped),
  );

  it.effect("only a desktop's local sessions may serve, not remote clients", () =>
    Effect.gen(function* () {
      const calls = FwaiDesktopCalls.makeWith();
      const collaborator: AuthAccountPrincipal = {
        accountId: "user-bob",
        organization: null,
        shareIds: [ThreadShareId.make("share:account:user-bob")],
      };
      for (const caller of [
        // A phone or browser paired with a one-time link, a relay session, an MCP client.
        { sessionId: AuthSessionId.make("session-phone"), subject: "pairing:phone" },
        { sessionId: AuthSessionId.make("session-relay") },
        {
          sessionId: AuthSessionId.make("session-bob"),
          subject: FwaiDesktopCalls.DESKTOP_BOOTSTRAP_SUBJECT,
          principal: collaborator,
        },
        {
          sessionId: AuthSessionId.make("session-bob-grant"),
          subject: FwaiDesktopCalls.DESKTOP_LOCAL_GRANT_SUBJECT,
          principal: collaborator,
        },
      ]) {
        const exit = yield* Effect.exit(Stream.runDrain(calls.serve(caller)));
        assert.isTrue(Exit.isFailure(exit));
        const error = Exit.findErrorOption(exit);
        assert.strictEqual(Option.getOrUndefined(error)?.code, "not_local");
      }
      // None of them became the desktop.
      assert.strictEqual((yield* Effect.flip(readOf(calls))).code, "desktop_not_connected");
    }),
  );

  it.effect("takes answers only from the session that was asked", () =>
    Effect.gen(function* () {
      const calls = FwaiDesktopCalls.makeWith();
      const other = { sessionId: AuthSessionId.make("session-other"), subject: "pairing:web" };
      const refused: Array<string> = [];
      yield* serveWith(calls, desktop, (request) =>
        calls
          .respond(other, {
            requestId: request.requestId,
            outcome: { type: "error", message: "spoofed" },
          })
          .pipe(
            Effect.catch((error) => Effect.sync(() => refused.push(error.code))),
            Effect.andThen(readAnswer(calls)(request)),
          ),
      );
      assert.deepStrictEqual(yield* readOf(calls), info);
      assert.deepStrictEqual(refused, ["not_serving"]);
    }).pipe(Effect.scoped),
  );

  it.effect("a desktop connecting again replaces its earlier stream", () =>
    Effect.gen(function* () {
      const calls = FwaiDesktopCalls.makeWith();
      const first = yield* serveWith(calls, desktop, () => Effect.die("old stream asked"));
      yield* serveWith(calls, desktop, readAnswer(calls));
      yield* Fiber.join(first);
      assert.deepStrictEqual(yield* readOf(calls), info);
    }).pipe(Effect.scoped),
  );
});

// Collaborators never reach the channel, whatever thread they name.
const projections = {
  getThreadRecords: (threadId: string) =>
    Effect.succeed({
      thread: { id: threadId, deletedAt: null, shares: [] },
      runs: [],
      messages: [],
    }),
} as unknown as ProjectionStore.ProjectionStoreV2["Service"];
const layerPolicy = ThreadAccessPolicy.layer.pipe(
  Layer.provideMerge(SqlitePersistence.layerMemory),
  Layer.provide(
    Layer.succeed(ProjectStore.ProjectStoreV2, {} as ProjectStore.ProjectStoreV2["Service"]),
  ),
  Layer.provide(Layer.succeed(ProjectionStore.ProjectionStoreV2, projections)),
);

it.layer(layerPolicy)("ThreadAccessPolicy and desktop calls", (it) => {
  it.effect("refuses collaborators both methods, and lets the owner through", () =>
    Effect.gen(function* () {
      const policy = yield* ThreadAccessPolicy.ThreadAccessPolicy;
      const bob: AuthAccountPrincipal = {
        accountId: "user-bob",
        organization: null,
        shareIds: [ThreadShareId.make("share:account:user-bob")],
      };
      for (const method of [WS_METHODS.desktopServe, WS_METHODS.desktopRespond]) {
        assert.isTrue(Exit.isFailure(yield* Effect.exit(policy.authorizeCall(bob, method, {}))));
        assert.isTrue(
          Exit.isSuccess(yield* Effect.exit(policy.authorizeCall(undefined, method, {}))),
        );
      }
    }),
  );
});
