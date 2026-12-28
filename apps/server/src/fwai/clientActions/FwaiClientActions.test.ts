// fwai: a client action reaches only the session whose message started the run; with that session
// not serving it fails at once, and no other client is asked.
import { assert, describe, it } from "@effect/vitest";
import {
  AuthSessionId,
  type AuthAccountPrincipal,
  type FwaiClientActionRequest,
  type FwaiClientActionServeInput,
} from "@t3tools/contracts";
import { ThreadShareId, WS_METHODS } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../../orchestration-v2/ProjectStore.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as ThreadAccessPolicy from "../../threadShare/ThreadAccessPolicy.ts";
import * as FwaiClientActions from "./FwaiClientActions.ts";

const phone = { sessionId: AuthSessionId.make("session-phone") };
const laptop = { sessionId: AuthSessionId.make("session-laptop") };
const collaborator = {
  sessionId: AuthSessionId.make("session-colleague"),
  // A collaborator's session carries the shares it was let in by.
  principal: { accountId: "colleague", shareIds: ["share-1"] } as unknown as AuthAccountPrincipal,
};

/** Serves `caller`'s stream in the scope, answering each request as `surface` would. */
const serveAs = (
  actions: FwaiClientActions.FwaiClientActions["Service"],
  caller: FwaiClientActions.FwaiClientActionCaller,
  input: FwaiClientActionServeInput,
  seen: Array<FwaiClientActionRequest> = [],
  answer?: (request: FwaiClientActionRequest) => Effect.Effect<void>,
) =>
  Effect.gen(function* () {
    const requests = yield* actions.connect(caller, input);
    return yield* Stream.runForEach(requests, (request) =>
      Effect.sync(() => seen.push(request)).pipe(
        Effect.andThen(
          answer?.(request) ??
            actions.respond(caller, {
              requestId: request.requestId,
              outcome: { type: "ok", result: { action: "info", client: input } },
            }),
        ),
      ),
    ).pipe(Effect.forkScoped);
  });

describe("FwaiClientActions", () => {
  it.effect("asks only the session that started the run and returns its answer", () =>
    Effect.gen(function* () {
      const actions = FwaiClientActions.makeWith();
      const phoneSeen: Array<FwaiClientActionRequest> = [];
      const laptopSeen: Array<FwaiClientActionRequest> = [];
      yield* serveAs(actions, phone, { surface: "mobile", appVersion: "1.0.28" }, phoneSeen);
      yield* serveAs(actions, laptop, { surface: "desktop" }, laptopSeen);
      const result = yield* actions.request(
        { sessionId: phone.sessionId, threadId: "thread-1" },
        { action: "info" },
      );
      assert.deepStrictEqual(result, {
        action: "info",
        client: { surface: "mobile", appVersion: "1.0.28" },
      });
      assert.deepStrictEqual(
        phoneSeen.map((request) => [request.request, request.threadId]),
        [[{ action: "info" }, "thread-1"]],
      );
      assert.deepStrictEqual(laptopSeen, []);
    }).pipe(Effect.scoped),
  );

  it.effect("fails at once when that session is not serving, never asking another", () =>
    Effect.gen(function* () {
      const actions = FwaiClientActions.makeWith();
      const laptopSeen: Array<FwaiClientActionRequest> = [];
      yield* serveAs(actions, laptop, { surface: "desktop" }, laptopSeen);
      const missing = yield* Effect.flip(
        actions.request({ sessionId: phone.sessionId }, { action: "info" }),
      );
      assert.strictEqual(missing.code, "client_not_connected");
      assert.deepStrictEqual(laptopSeen, []);

      const scope = yield* Scope.make();
      yield* serveAs(actions, phone, { surface: "mobile" }).pipe(Scope.provide(scope));
      yield* actions.request({ sessionId: phone.sessionId }, { action: "info" });
      yield* Scope.close(scope, Exit.void);
      const gone = yield* Effect.flip(
        actions.request({ sessionId: phone.sessionId }, { action: "info" }),
      );
      assert.strictEqual(gone.code, "client_not_connected");
    }).pipe(Effect.scoped),
  );

  it.effect("refuses an action the client's kind cannot do", () =>
    Effect.gen(function* () {
      const actions = FwaiClientActions.makeWith();
      const seen: Array<FwaiClientActionRequest> = [];
      yield* serveAs(actions, phone, { surface: "mobile" }, seen);
      const wrong = yield* Effect.flip(
        actions.request({ sessionId: phone.sessionId, surfaces: ["desktop"] }, { action: "info" }),
      );
      assert.strictEqual(wrong.code, "wrong_client");
      assert.include(wrong.message, "the desktop app");
      assert.deepStrictEqual(seen, []);
    }).pipe(Effect.scoped),
  );

  it.effect("fails a request whose client disconnects before answering", () =>
    Effect.gen(function* () {
      const actions = FwaiClientActions.makeWith();
      const scope = yield* Scope.make();
      yield* serveAs(actions, phone, { surface: "mobile" }, [], () =>
        Scope.close(scope, Exit.void),
      ).pipe(Scope.provide(scope));
      const failed = yield* Effect.flip(
        actions.request({ sessionId: phone.sessionId }, { action: "info" }),
      );
      assert.strictEqual(failed.code, "no_answer");
    }).pipe(Effect.scoped),
  );

  it.effect("passes on the client's own failure, and refuses another session's answer", () =>
    Effect.gen(function* () {
      const actions = FwaiClientActions.makeWith();
      yield* serveAs(actions, phone, { surface: "mobile" }, [], (request) =>
        actions
          .respond(laptop, {
            requestId: request.requestId,
            outcome: { type: "error", message: "x" },
          })
          .pipe(
            Effect.flip,
            Effect.flatMap((refused) =>
              Effect.sync(() => assert.strictEqual(refused.code, "not_serving")),
            ),
            Effect.andThen(
              actions.respond(phone, {
                requestId: request.requestId,
                outcome: { type: "error", message: "Signed out." },
              }),
            ),
            Effect.orDie,
          ),
      );
      const failed = yield* Effect.flip(
        actions.request({ sessionId: phone.sessionId }, { action: "info" }),
      );
      assert.strictEqual(failed.code, "client_failed");
      assert.strictEqual(failed.message, "Signed out.");
    }).pipe(Effect.scoped),
  );

  it.effect("asks the newest connection of a session, and keeps serving when one closes", () =>
    Effect.gen(function* () {
      const actions = FwaiClientActions.makeWith();
      const firstTab: Array<FwaiClientActionRequest> = [];
      const secondTab: Array<FwaiClientActionRequest> = [];
      yield* serveAs(actions, laptop, { surface: "web" }, firstTab);
      const second = yield* Scope.make();
      yield* serveAs(actions, laptop, { surface: "web" }, secondTab).pipe(Scope.provide(second));
      yield* actions.request({ sessionId: laptop.sessionId }, { action: "info" });
      assert.strictEqual(secondTab.length, 1);
      assert.strictEqual(firstTab.length, 0);
      // Closing the second tab leaves the first one serving.
      yield* Scope.close(second, Exit.void);
      yield* actions.request({ sessionId: laptop.sessionId }, { action: "info" });
      assert.strictEqual(firstTab.length, 1);
    }).pipe(Effect.scoped),
  );

  it.effect("keeps collaborators from serving", () =>
    Effect.gen(function* () {
      const actions = FwaiClientActions.makeWith();
      const refused = yield* Effect.flip(actions.connect(collaborator, { surface: "web" }));
      assert.strictEqual(refused.code, "not_owner");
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

it.layer(layerPolicy)("ThreadAccessPolicy and client actions", (it) => {
  it.effect("refuses collaborators both methods, and lets the owner through", () =>
    Effect.gen(function* () {
      const policy = yield* ThreadAccessPolicy.ThreadAccessPolicy;
      const bob: AuthAccountPrincipal = {
        accountId: "user-bob",
        organization: null,
        shareIds: [ThreadShareId.make("share:account:user-bob")],
      };
      for (const method of [WS_METHODS.clientActionsServe, WS_METHODS.clientActionsRespond]) {
        assert.isTrue(Exit.isFailure(yield* Effect.exit(policy.authorizeCall(bob, method, {}))));
        assert.isTrue(
          Exit.isSuccess(yield* Effect.exit(policy.authorizeCall(undefined, method, {}))),
        );
      }
    }),
  );
});

describe("FwaiClientActions same-account stand-in", () => {
  const tablet = { sessionId: AuthSessionId.make("session-tablet") };
  const desktop = { sessionId: AuthSessionId.make("session-desktop") };
  const standIn = { sessionId: phone.sessionId, sameAccountStandIn: true };

  /** The phone served as `usr_me` once and is gone now. */
  const phoneWentAway = (
    actions: FwaiClientActions.FwaiClientActions["Service"],
    account?: string,
  ) =>
    Effect.gen(function* () {
      const scope = yield* Scope.make();
      yield* serveAs(actions, phone, {
        surface: "mobile",
        ...(account === undefined ? {} : { accountId: account }),
      }).pipe(Scope.provide(scope));
      yield* Scope.close(scope, Exit.void);
    });

  it.effect("asks the newest client signed in to the same account, and no other", () =>
    Effect.gen(function* () {
      const actions = FwaiClientActions.makeWith();
      const laptopSeen: Array<FwaiClientActionRequest> = [];
      const tabletSeen: Array<FwaiClientActionRequest> = [];
      const desktopSeen: Array<FwaiClientActionRequest> = [];
      yield* phoneWentAway(actions, "usr_me");
      yield* serveAs(actions, laptop, { surface: "web", accountId: "usr_me" }, laptopSeen);
      yield* serveAs(actions, tablet, { surface: "mobile", accountId: "usr_other" }, tabletSeen);
      yield* serveAs(actions, desktop, { surface: "desktop" }, desktopSeen);
      // Without the stand-in a request still fails at once.
      const refused = yield* Effect.flip(
        actions.request({ sessionId: phone.sessionId }, { action: "info" }),
      );
      assert.strictEqual(refused.code, "client_not_connected");
      yield* actions.request(standIn, { action: "info" });
      assert.strictEqual(laptopSeen.length, 1);
      // A newer client of the same account is preferred.
      const newerSeen: Array<FwaiClientActionRequest> = [];
      yield* serveAs(
        actions,
        { sessionId: AuthSessionId.make("session-laptop-2") },
        { surface: "desktop", accountId: "usr_me" },
        newerSeen,
      );
      yield* actions.request(standIn, { action: "info" });
      assert.strictEqual(newerSeen.length, 1);
      assert.strictEqual(laptopSeen.length, 1);
      assert.deepStrictEqual(tabletSeen, []);
      assert.deepStrictEqual(desktopSeen, []);
    }).pipe(Effect.scoped),
  );

  it.effect(
    "finds none when only other or unknown accounts serve, or the gone client's is unknown",
    () =>
      Effect.gen(function* () {
        const actions = FwaiClientActions.makeWith();
        const seen: Array<FwaiClientActionRequest> = [];
        yield* phoneWentAway(actions, "usr_me");
        yield* serveAs(actions, tablet, { surface: "mobile", accountId: "usr_other" }, seen);
        yield* serveAs(actions, desktop, { surface: "desktop" }, seen);
        const none = yield* Effect.flip(actions.request(standIn, { action: "info" }));
        assert.strictEqual(none.code, "client_not_connected");

        const unknown = FwaiClientActions.makeWith();
        yield* phoneWentAway(unknown);
        yield* serveAs(unknown, laptop, { surface: "web", accountId: "usr_me" }, seen);
        const unconfirmed = yield* Effect.flip(unknown.request(standIn, { action: "info" }));
        assert.strictEqual(unconfirmed.code, "client_not_connected");
        assert.deepStrictEqual(seen, []);
      }).pipe(Effect.scoped),
  );

  it.effect("never sends again elsewhere what a client was handed and lost", () =>
    Effect.gen(function* () {
      const actions = FwaiClientActions.makeWith({ timeoutMs: 50 });
      const laptopSeen: Array<FwaiClientActionRequest> = [];
      yield* serveAs(actions, laptop, { surface: "web", accountId: "usr_me" }, laptopSeen);
      // The phone takes the request and disconnects before it answers.
      const scope = yield* Scope.make();
      yield* serveAs(actions, phone, { surface: "mobile", accountId: "usr_me" }, [], () =>
        Scope.close(scope, Exit.void),
      ).pipe(Scope.provide(scope));
      const lost = yield* Effect.flip(actions.request(standIn, { action: "info" }));
      assert.strictEqual(lost.code, "no_answer");
      // A phone that never answers times out, and nobody else is asked either.
      yield* serveAs(
        actions,
        phone,
        { surface: "mobile", accountId: "usr_me" },
        [],
        () => Effect.void,
      );
      const waiting = yield* Effect.forkScoped(
        Effect.flip(actions.request(standIn, { action: "info" })),
      );
      yield* TestClock.adjust("1 second");
      assert.strictEqual((yield* Fiber.join(waiting)).code, "no_answer");
      assert.deepStrictEqual(laptopSeen, []);
    }).pipe(Effect.scoped),
  );
});
