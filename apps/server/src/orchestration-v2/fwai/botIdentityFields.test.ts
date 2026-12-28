import { assert, it } from "@effect/vitest";
import {
  CommandId,
  MessageId,
  NodeId,
  type OrchestrationV2Command,
  type OrchestrationV2Run,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import type * as ProjectionStore from "../ProjectionStore.ts";
import { parentRunIdentity } from "./delegatedWakeIdentity.ts";
import { threadMarker } from "../../personalAgent/agentWorkMarker.ts";
import {
  collaboratorDispatchMode,
  createdThreadFields,
  delegatedThreadFields,
  forkedThread,
  narrowedIdentity,
  steerFollowUpRunFields,
  steerRefusal,
  watchOf,
} from "./fwaiFields.ts";
import { withMessageAuthor } from "./MessageAuthor.ts";
import { makeActingAccounts } from "./OrchestratorFwai.ts";

// Every way a run starts later on a caller's behalf keeps who the caller was, and a group
// chat request's work never joins, steers into or is continued as another's.

const threadId = ThreadId.make("thread:bot-identity");
const run = (id: string, fields: Partial<OrchestrationV2Run> = {}) =>
  ({ id: RunId.make(id), threadId, status: "running", ...fields }) as OrchestrationV2Run;

const groupRun = run("run-group", {
  actingAccountId: "alice",
  runtimeModeCeiling: "auto",
  originBotDeliveryId: "d1",
  botDeliveryId: "d1",
});

const store = (runs: ReadonlyArray<OrchestrationV2Run>) =>
  ({
    getRun: (_threadId: ThreadId, runId: RunId) =>
      Effect.succeed(runs.find((candidate) => candidate.id === runId)),
    getThreadRecords: () => Effect.die("unused"),
  }) as unknown as ProjectionStore.ProjectionStoreV2["Service"];

it("a group chat request's message never steers into or restarts another's run (3.2)", () => {
  const steer = { type: "steer_active" as const, targetRunId: RunId.make("owner") };
  const restart = { type: "restart_active" as const, targetRunId: RunId.make("owner") };
  const queue = { type: "queue_after_active" };
  const owners = [run("owner")];
  // With the account of the person who asked, or with no account at all.
  for (const caller of [
    { originBotDeliveryId: "d1" },
    { originBotDeliveryId: "d1", actingAccountId: "alice" },
  ]) {
    assert.deepEqual(collaboratorDispatchMode(steer, owners, caller), queue);
    assert.deepEqual(collaboratorDispatchMode(restart, owners, caller), queue);
    assert.deepEqual(
      collaboratorDispatchMode(
        steer,
        [run("owner", { originBotDeliveryId: "d2", actingAccountId: "alice" })],
        caller,
      ),
      queue,
    );
  }
  // Its own run it may steer.
  assert.deepEqual(
    collaboratorDispatchMode(steer, [run("owner", { originBotDeliveryId: "d1" })], {
      originBotDeliveryId: "d1",
    }),
    steer,
  );
});

it("a queued message steers only a run of the same request (3.1)", () => {
  const target = RunId.make("target");
  assert.isString(
    steerRefusal(run("queued", { originBotDeliveryId: "d1" }), target, [run("target")]),
  );
  assert.isString(
    steerRefusal(run("queued"), target, [run("target", { originBotDeliveryId: "d1" })]),
  );
  assert.isString(
    steerRefusal(run("queued", { originBotDeliveryId: "d1" }), target, [
      run("target", { originBotDeliveryId: "d2" }),
    ]),
  );
  assert.isUndefined(
    steerRefusal(run("queued", { originBotDeliveryId: "d1" }), target, [
      run("target", { originBotDeliveryId: "d1" }),
    ]),
  );
});

it.effect("an async answer's run acts as the caller, held to the run that asked (3.3)", () =>
  Effect.gen(function* () {
    const { answerIdentity } = makeActingAccounts(store([groupRun]));
    const respond = (fields: object) =>
      ({
        type: "runtime-request.respond",
        commandId: CommandId.make("respond"),
        threadId,
        requestId: "request-1",
        ...fields,
      }) as unknown as Extract<OrchestrationV2Command, { type: "runtime-request.respond" }>;
    // The owner's agent answers the request's question: the answer still runs as the request.
    assert.deepStrictEqual(yield* answerIdentity(respond({}), groupRun.id), {
      actingAccountId: "alice",
      runtimeModeCeiling: "auto",
      originBotDeliveryId: "d1",
    });
    // A group run answers an owner run's question: the answer runs as the group run, narrowest.
    const { answerIdentity: ownerAsks } = makeActingAccounts(
      store([run("owner", { runtimeModeCeiling: "approval-required" })]),
    );
    assert.deepStrictEqual(
      yield* ownerAsks(
        respond({
          originBotDeliveryId: "d1",
          actingAccountId: "alice",
          runtimeModeCeiling: "auto",
        }),
        RunId.make("owner"),
      ),
      {
        actingAccountId: "alice",
        runtimeModeCeiling: "approval-required",
        originBotDeliveryId: "d1",
      },
    );
    assert.deepStrictEqual(yield* ownerAsks(respond({}), undefined), {});
  }),
);

it.effect("a steer's follow-up continues the steered run as it was (3.4)", () =>
  Effect.gen(function* () {
    assert.deepStrictEqual(steerFollowUpRunFields(groupRun), {
      actingAccountId: "alice",
      runtimeModeCeiling: "auto",
      originBotDeliveryId: "d1",
      botDeliveryId: "d1",
    });
    // Without the fields on it, the orchestrator still finds the run it continues.
    const { resolveActingAccountId } = makeActingAccounts(store([]));
    const resolved = yield* resolveActingAccountId(
      {
        type: "message.dispatch",
        commandId: CommandId.make("follow-up"),
        messageId: MessageId.make("follow-up"),
        threadId,
        text: "and also",
        attachments: [],
        createdBy: "user",
        creationSource: "server",
        dispatchMode: { type: "queue_after_active" },
        steerFollowUpOfRunId: groupRun.id,
      } as Extract<OrchestrationV2Command, { type: "message.dispatch" }>,
      [groupRun],
    );
    assert.strictEqual(resolved.originBotDeliveryId, "d1");
    assert.strictEqual(resolved.actingAccountId, "alice");
    assert.strictEqual(resolved.sameThreadBotDeliveryId, "d1");
  }),
);

it.effect("a delegated task's question wakes its parent as the run that delegated it (3.6)", () =>
  Effect.gen(function* () {
    const projections = store([groupRun]);
    const task = { id: NodeId.make("task-1"), threadId, childThreadId: null };
    assert.deepStrictEqual(
      yield* parentRunIdentity(projections, { ...task, runId: groupRun.id }),
      Option.some({
        actingAccountId: "alice",
        runtimeModeCeiling: "auto",
        originBotDeliveryId: "d1",
      }),
    );
    // With no delegating run to act as, the wake is not sent rather than sent as the owner.
    assert.isTrue(Option.isNone(yield* parentRunIdentity(projections, { ...task, runId: null })));
    assert.isTrue(
      Option.isNone(
        yield* parentRunIdentity(projections, { ...task, runId: RunId.make("run-gone") }),
      ),
    );
  }),
);

it("a pull request watch keeps who started it; a sync replaces only what it read (3.7)", () => {
  type Watch = { readonly startedAt: string; readonly wakes: number } & Pick<
    OrchestrationV2Run,
    "actingAccountId" | "runtimeModeCeiling" | "originBotDeliveryId"
  >;
  const read: Watch = { startedAt: "2026-12-23T00:00:00.000Z", wakes: 0 };
  const identity = {
    actingAccountId: "alice",
    runtimeModeCeiling: "auto" as const,
    originBotDeliveryId: "d1",
  };
  const watch = { type: "thread.pull-request.watch" };
  const sync = { type: "thread.pull-request-watch.sync" };
  assert.deepStrictEqual(watchOf(read, { ...watch, ...identity }, undefined), {
    ...read,
    ...identity,
  });
  const started = { ...read, ...identity };
  // A sync's fresh read, without them, keeps them.
  assert.deepStrictEqual(watchOf({ ...read, wakes: 1 }, sync, started), {
    ...read,
    wakes: 1,
    ...identity,
  });
  assert.strictEqual(watchOf(started, sync, started), started);
  // The owner's client watching again keeps the request's; a request watching the owner's narrows it.
  assert.deepStrictEqual(watchOf(started, watch, started), started);
  assert.deepStrictEqual(watchOf(read, { ...watch, ...identity }, read), started);
  // The wake of several watches runs as narrow as any.
  assert.deepStrictEqual(
    narrowedIdentity([read, { runtimeModeCeiling: "approval-required" }, identity]),
    {
      actingAccountId: "alice",
      runtimeModeCeiling: "approval-required",
      originBotDeliveryId: "d1",
    },
  );
});

it("a fork or a delegated thread is the request's that made it, never its source's (4)", () => {
  const source = { id: threadId, originBotDeliveryId: "d1" } as never;
  const fork = { sourceThreadId: threadId };
  assert.isUndefined(forkedThread(source, fork).originBotDeliveryId);
  assert.strictEqual(
    forkedThread(source, { ...fork, originBotDeliveryId: "d2" }).originBotDeliveryId,
    "d2",
  );
  assert.deepStrictEqual(delegatedThreadFields({}, { id: threadId }), {
    originBotDeliveryId: undefined,
  });
  assert.deepStrictEqual(delegatedThreadFields({ originBotDeliveryId: "d1" }, { id: threadId }), {
    originBotDeliveryId: "d1",
  });
});

it("what a colleague's work thread starts or is forked into stays that request's", () => {
  const work = ThreadId.make("personal-agent-work-areq_1~2");
  // A work thread from before the stored marker is known by its id.
  assert.strictEqual(threadMarker({ id: work }), "areq_1~2");
  assert.isUndefined(threadMarker({ id: threadId }));
  assert.strictEqual(delegatedThreadFields({}, { id: work }).originAgentRequestId, "areq_1~2");
  assert.strictEqual(
    delegatedThreadFields({}, { id: threadId, originAgentRequestId: "areq_1" })
      .originAgentRequestId,
    "areq_1",
  );
  const copied = { id: threadId } as never;
  assert.strictEqual(
    forkedThread(copied, { sourceThreadId: work }).originAgentRequestId,
    "areq_1~2",
  );
  assert.isUndefined(forkedThread(copied, { sourceThreadId: threadId }).originAgentRequestId);
  assert.strictEqual(
    createdThreadFields({ originAgentRequestId: "areq_1" }).originAgentRequestId,
    "areq_1",
  );
  // A client never names one, with or without a first message.
  const created = withMessageAuthor(
    { type: "thread.create", originAgentRequestId: "areq_1" } as never,
    undefined,
  );
  assert.notProperty(created, "originAgentRequestId");
});

it("a client cannot claim who a run acts as, nor that it continues one (3.3, 3.7, 4, 8)", () => {
  const claimed = {
    actingAccountId: "alice",
    runtimeModeCeiling: "auto",
    originBotDeliveryId: "d1",
  };
  const common = { commandId: CommandId.make("client"), threadId };
  const respond = withMessageAuthor(
    { ...common, type: "runtime-request.respond", requestId: "r", ...claimed } as never,
    undefined,
  );
  const watch = withMessageAuthor(
    { ...common, type: "thread.pull-request.watch", watching: true, ...claimed } as never,
    undefined,
  );
  const fork = withMessageAuthor(
    { ...common, type: "thread.fork", originBotDeliveryId: "d1" } as never,
    undefined,
  );
  for (const command of [respond, watch, fork]) {
    for (const key of Object.keys(claimed)) assert.notProperty(command, key);
  }
  const message = withMessageAuthor(
    {
      ...common,
      type: "message.dispatch",
      senderThreadId: ThreadId.make("thread:other"),
      restartContinuationOfRunId: groupRun.id,
      usageLimitContinuationOfRunId: groupRun.id,
      steerFollowUpOfRunId: groupRun.id,
      delegatedCompletion: { parentRunId: groupRun.id },
      manualContinuationOfRunId: groupRun.id,
    } as never,
    undefined,
  );
  for (const key of [
    "senderThreadId",
    "restartContinuationOfRunId",
    "usageLimitContinuationOfRunId",
    "steerFollowUpOfRunId",
    "delegatedCompletion",
  ]) {
    assert.notProperty(message, key);
  }
  // The composer's resume names the run it continues.
  assert.property(message, "manualContinuationOfRunId");
});

it("a collaborator's answer to the owner's run's question starts its run as the collaborator", () => {
  const command = {
    commandId: CommandId.make("client"),
    threadId,
    type: "runtime-request.respond",
    requestId: "r",
    actingAccountId: "mallory",
    originBotDeliveryId: "d1",
  } as never;
  const collaborator = { accountId: "bob", shareIds: ["share-1"] } as never;
  assert.deepInclude(withMessageAuthor(command, collaborator, "approval-required"), {
    actingAccountId: "bob",
    runtimeModeCeiling: "approval-required",
  });
  assert.notProperty(
    withMessageAuthor(command, collaborator, "approval-required"),
    "originBotDeliveryId",
  );
  // The owner's own answer acts for the owner, as the run that asked did.
  const owner = withMessageAuthor(command, { accountId: "owner" } as never, "approval-required");
  for (const key of ["actingAccountId", "runtimeModeCeiling", "originBotDeliveryId"]) {
    assert.notProperty(owner, key);
  }
});
