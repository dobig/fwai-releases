// fwai: the owner's message from their own client that joins a running turn lends that turn its
// client, so a chat send later in the turn reaches it; nobody else's steer, and no colleague's,
// group chat's or unattended turn, changes the client a turn uses.
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, describe, it } from "@effect/vitest";
import {
  AuthSessionId,
  EnvironmentId,
  type OrchestrationV2Command,
  type OrchestrationV2Run,
  type OrchestrationV2ThreadProjection,
  ProviderInstanceId,
  RuntimeRequestId,
  type ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import * as FwaiClientActions from "../../fwai/clientActions/FwaiClientActions.ts";
import { callerRunFields } from "../../mcp/fwai/callerRun.ts";
import { requestOriginClient } from "../../mcp/fwai/currentClient/originClient.ts";
import { borrowsClient } from "../../mcp/fwai/modeGate.ts";
import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import { Provider, Story, Thread } from "../../../testkit/story/Story.ts";
import type { CommandBuilder } from "../../../testkit/story/ThreadCommands.ts";
import type * as ProjectionStore from "../ProjectionStore.ts";
import { wakeOriginClientFields } from "./fwaiFields.ts";
import { steeredClientFields } from "./steerOriginClient.ts";

type Fields = Partial<Extract<OrchestrationV2Command, { readonly type: "message.dispatch" }>>;

const phone = "session-phone";
const laptop = "session-laptop";

/** A message command with fields only the server sets (the session it came from, its account). */
const asServer = (base: CommandBuilder, fields: Fields): CommandBuilder => ({
  _tag: "CommandBuilder",
  label: `${base.label} as the server`,
  threadId: base.threadId,
  build: (ctx, tid) =>
    (base.peerId === undefined ? base.build(ctx, tid) : Effect.die("unexpected peer")).pipe(
      Effect.map((command) => ({ ...command, ...fields }) as OrchestrationV2Command),
    ),
});

/** The owner's message from the phone, as `withMessageAuthor` stamps it. */
const fromPhone = (base: CommandBuilder) => asServer(base, { originClientSessionId: phone });

const firstRun = (check: (run: OrchestrationV2Run) => void) => (thread: ThreadId) =>
  Story.projection(thread, ({ runs }) => {
    const run = runs.toSorted((left, right) => left.ordinal - right.ordinal)[0];
    assert.isDefined(run);
    check(run!);
  });

/** A turn running from a first message with these fields. */
const runningFrom = (thread: ThreadId, fields: Fields) => [
  Story.when(Thread.create(thread)),
  Story.when(asServer(Thread.send(thread, "first"), fields)),
  ...Story.turnStarts(thread, "first"),
];

/**
 * `fwai_chat_send` from the steered turn, as `/mcp` auth reads its run: it reaches the phone, and
 * the borrowed client still asks the owner first.
 */
const chatSendFrom = Effect.fn("chatSendFrom")(
  function* (projection: OrchestrationV2ThreadProjection) {
    const thread = {
      threadId: projection.thread.id,
      providerSessionId: "steer-client",
      providerInstanceId: ProviderInstanceId.make("codex"),
    };
    const { fwaiRun } = yield* callerRunFields(
      {
        projections: Option.some({
          getThreadRecords: () => Effect.succeed({ ...projection, turnItems: [] }),
        } as unknown as ProjectionStore.ProjectionStoreV2["Service"]),
        sql: Option.none(),
      },
      { thread, issuedAt: 0 },
    );
    const scope: McpInvocationContext.McpInvocationScope = {
      environmentId: EnvironmentId.make("environment-steer-client"),
      requestNamespace: "steer-client",
      thread,
      client: undefined,
      capabilities: new Set(["orchestration"]),
      issuedAt: 0,
      fwaiRun,
    };
    const sent: Array<string> = [];
    const actions = yield* FwaiClientActions.FwaiClientActions;
    const session = { sessionId: AuthSessionId.make(phone) };
    const requests = yield* actions.connect(session, { surface: "mobile" });
    yield* Stream.runForEach(requests, (request) => {
      if (request.request.action === "chat") sent.push(request.request.chat.tool);
      return actions.respond(session, {
        requestId: request.requestId,
        outcome: { type: "ok", result: { action: "chat", result: {} } },
      });
    }).pipe(Effect.forkScoped);
    yield* requestOriginClient({
      action: "chat",
      chat: { tool: "send", input: { action: "send", conversationId: "c-1", body: "Sent." } },
    }).pipe(Effect.provideService(McpInvocationContext.McpInvocationContext, scope));
    assert.deepStrictEqual(sent, ["send"]);
    assert.isTrue(borrowsClient(scope));
  },
  Effect.scoped,
  Effect.provide(FwaiClientActions.layer.pipe(Layer.provide(NodeCrypto.layer))),
);

describe("fwai: a steer's client", () => {
  const story = Story.make({ name: "fwai-steer-client" });

  it.effect("the owner's steer lends a turn that had no client its client, still borrowed", () => {
    const thread = Thread.ref("steer-no-client");
    let steered: OrchestrationV2ThreadProjection | undefined;
    return story(
      Story.runningTurn(thread, "first"),
      Story.when(fromPhone(Thread.steer(thread, "send it to the group"))),
      Story.call(Provider.steerTurn, { threadId: thread, text: "send it to the group" }),
      Story.succeed(Provider.steerTurn),
      firstRun((run) => {
        assert.strictEqual(run.originClientSessionId, phone);
        assert.isTrue(run.inheritedOriginClient);
      })(thread),
      Story.projection(thread, (projection) => {
        steered = projection;
      }),
      // The turn's end keeps it, so the provider's next wake-up borrows it too.
      Story.emit(Provider.turnCompleted(thread)),
      Story.projection(thread, ({ runs }) => {
        const [run] = runs;
        assert.strictEqual(run?.originClientSessionId, phone);
        assert.deepStrictEqual(wakeOriginClientFields(runs, run!.providerThreadId), {
          originClientSessionId: phone,
          inheritedOriginClient: true,
        });
      }),
    ).pipe(Effect.andThen(Effect.suspend(() => chatSendFrom(steered!))));
  });

  it("a write from the run's older snapshot keeps the client a steer gave it", () => {
    const steered = {
      originClientSessionId: phone,
      inheritedOriginClient: true,
      originClientSteerCount: 2,
    } as const;
    assert.deepStrictEqual(
      steeredClientFields(steered, { originClientSessionId: laptop }),
      steered,
    );
    assert.deepStrictEqual(steeredClientFields(steered, { originClientSteerCount: 1 }), steered);
    // A write that saw that steer, or a later one, is the newer one.
    assert.deepStrictEqual(steeredClientFields(steered, steered), {});
    assert.deepStrictEqual(steeredClientFields(undefined, steered), {});
    assert.deepStrictEqual(steeredClientFields({ originClientSessionId: laptop }, {}), {});
  });

  it.effect("a turn the owner's message started takes the steer's client as its own", () => {
    const thread = Thread.ref("steer-own-client");
    return story(
      runningFrom(thread, { originClientSessionId: laptop }),
      Story.when(fromPhone(Thread.steer(thread, "and from here"))),
      Story.call(Provider.steerTurn, { threadId: thread }),
      Story.succeed(Provider.steerTurn),
      firstRun((run) => {
        assert.strictEqual(run.originClientSessionId, phone);
        assert.notProperty(run, "inheritedOriginClient");
      })(thread),
    );
  });

  it.effect("a borrowed client stays borrowed when the owner steers from it", () => {
    const thread = Thread.ref("steer-same-borrowed");
    return story(
      runningFrom(thread, { originClientSessionId: phone, inheritedOriginClient: true }),
      Story.when(fromPhone(Thread.steer(thread, "go on"))),
      Story.call(Provider.steerTurn, { threadId: thread }),
      Story.succeed(Provider.steerTurn),
      firstRun((run) => {
        assert.strictEqual(run.originClientSessionId, phone);
        assert.isTrue(run.inheritedOriginClient);
      })(thread),
    );
  });

  it.effect.each([
    ["an agent", { createdBy: "agent", creationSource: "mcp" }],
    [
      "a server wake",
      { createdBy: "agent", creationSource: "server", inheritedOriginClient: true },
    ],
  ] as const)("%s's steer does not change the turn's client", ([, fields]) => {
    const thread = Thread.ref("steer-not-owner");
    return story(
      runningFrom(thread, { originClientSessionId: laptop }),
      Story.when(
        asServer(Thread.steer(thread, "note"), { originClientSessionId: phone, ...fields }),
      ),
      Story.call(Provider.steerTurn, { threadId: thread }),
      Story.succeed(Provider.steerTurn),
      firstRun((run) => assert.strictEqual(run.originClientSessionId, laptop))(thread),
    );
  });

  it.effect.each([
    ["a colleague", { actingAccountId: "colleague" }],
    ["a scheduled task", { unattended: true }],
  ] as const)("%s's message never lends the turn a client", ([, fields]) => {
    const thread = Thread.ref("steer-other-sender");
    return story(
      runningFrom(thread, { originClientSessionId: laptop }),
      Story.when(
        asServer(Thread.steer(thread, "note"), { originClientSessionId: phone, ...fields }),
      ),
      // It waits for a turn of its own instead of joining the owner's.
      Story.runs(thread, ["running", "queued"]),
      firstRun((run) => assert.strictEqual(run.originClientSessionId, laptop))(thread),
    );
  });

  it.effect.each([
    ["a colleague's", { actingAccountId: "colleague" }],
    ["a group chat request's", { originBotDeliveryId: "delivery-1" }],
    ["an unattended", { unattended: true }],
  ] as const)("the owner's steer into %s turn lends it no client", ([, fields]) => {
    const thread = Thread.ref("steer-other-turn");
    return story(
      runningFrom(thread, fields),
      Story.when(fromPhone(Thread.steer(thread, "stop there"))),
      Story.call(Provider.steerTurn, { threadId: thread }),
      Story.succeed(Provider.steerTurn),
      firstRun((run) => {
        assert.notProperty(run, "originClientSessionId");
        assert.notProperty(run, "inheritedOriginClient");
      })(thread),
    );
  });

  it.effect("the owner's async answer that joins the running turn lends it the client", () => {
    const thread = Thread.ref("steer-answer");
    return story(
      Story.runningTurn(thread, "first"),
      Story.emit(Provider.userInputRequest(thread, { id: "async-q", responseMode: "message" })),
      Story.emit(
        Provider.turnItem(thread, {
          id: "item:async-q",
          type: "user_input_request",
          status: "waiting",
          requestId: RuntimeRequestId.make("async-q"),
          questions: [{ id: "scope", header: "Scope", question: "Which scope?", options: [] }],
          responseMode: "message",
        }),
      ),
      Story.when(
        asServer(Thread.respond(thread, "async-q", { answers: { scope: "Only the API." } }), {
          originClientSessionId: phone,
        }),
      ),
      Story.call(Provider.steerTurn, { threadId: thread }),
      Story.succeed(Provider.steerTurn),
      firstRun((run) => {
        assert.strictEqual(run.originClientSessionId, phone);
        assert.isTrue(run.inheritedOriginClient);
      })(thread),
    );
  });

  it.effect("a queued message of the owner's, promoted into the turn, lends its client", () => {
    const thread = Thread.ref("steer-promoted");
    return story(
      Story.runningTurn(thread, "first"),
      Story.when(fromPhone(Thread.queue(thread, "after that"))),
      Story.runs(thread, ["running", "queued"]),
      Story.when(Thread.promoteQueued(thread)),
      Story.call(Provider.steerTurn, { threadId: thread, text: "after that" }),
      Story.succeed(Provider.steerTurn),
      firstRun((run) => {
        assert.strictEqual(run.originClientSessionId, phone);
        assert.isTrue(run.inheritedOriginClient);
      })(thread),
    );
  });

  it.effect(
    "a provider that restarts the turn for a steer lends the restarted turn the client",
    () =>
      Story.make({
        name: "fwai-steer-client-restart",
        providers: {
          codex: {
            driver: "codex",
            capabilities: {
              turns: { supportsActiveSteering: false, supportsSteeringByInterruptRestart: true },
            },
          },
        },
      })(
        Story.runningTurn(Thread.ref("steer-restart"), "first"),
        Story.when(fromPhone(Thread.steer(Thread.ref("steer-restart"), "redo it"))),
        Story.turnInterrupts(Thread.ref("steer-restart")),
        Story.turnStarts(Thread.ref("steer-restart"), "redo it"),
        firstRun((run) => {
          assert.strictEqual(run.originClientSessionId, phone);
          assert.isTrue(run.inheritedOriginClient);
        })(Thread.ref("steer-restart")),
      ),
  );

  it.effect(
    "a provider that cannot steer queues the owner's message as a turn from its client",
    () =>
      Story.make({
        name: "fwai-steer-client-queued",
        providers: {
          codex: {
            driver: "codex",
            capabilities: {
              turns: { supportsActiveSteering: false, supportsSteeringByInterruptRestart: false },
            },
          },
        },
      })(
        Story.runningTurn(Thread.ref("steer-queued"), "first"),
        Story.when(fromPhone(Thread.steer(Thread.ref("steer-queued"), "next"))),
        Story.runs(Thread.ref("steer-queued"), ["running", "queued"]),
        Story.projection(Thread.ref("steer-queued"), ({ runs }) => {
          const [first, queued] = runs.toSorted((left, right) => left.ordinal - right.ordinal);
          assert.notProperty(first, "originClientSessionId");
          assert.strictEqual(queued?.originClientSessionId, phone);
          assert.notProperty(queued, "inheritedOriginClient");
        }),
      ),
  );
});
