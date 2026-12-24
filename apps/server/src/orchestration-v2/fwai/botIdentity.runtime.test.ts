import { assert, it } from "@effect/vitest";
import { CommandId, MessageId, ProjectId, ThreadId } from "@t3tools/contracts";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as Orchestrator from "../Orchestrator.ts";
import { environmentId, layerEnvironment, seedThread } from "./fwaiRuntime.testkit.ts";

// Through the real orchestrator, what a group chat request's work creates says so: the
// thread's first run and the thread itself, and a fork it makes; a fork of it by anyone else does
// not inherit it.

const createAs = (key: string, originBotDeliveryId?: string) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const seeded = yield* seedThread(key, key);
    const { thread } = yield* orchestrator.getThreadProjection(seeded);
    const threadId = ThreadId.make(`thread:${key}-created`);
    yield* orchestrator.dispatch({
      type: "thread.create",
      createdBy: "agent",
      creationSource: "mcp",
      commandId: CommandId.make(`command:create:${key}`),
      threadId,
      projectId: ProjectId.make(`project:${key}`),
      title: "Created",
      modelSelection: thread.modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      initialMessage: {
        messageId: MessageId.make(`message:${key}-first`),
        text: "Go.",
        attachments: [],
        actingAccountId: "account:alice",
        ...(originBotDeliveryId === undefined ? {} : { originBotDeliveryId }),
      },
    });
    return threadId;
  });

const forkAs = (sourceThreadId: ThreadId, key: string, originBotDeliveryId?: string) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const targetThreadId = ThreadId.make(`thread:${key}-fork`);
    yield* orchestrator.dispatch({
      type: "thread.fork",
      createdBy: "agent",
      creationSource: "mcp",
      commandId: CommandId.make(`command:fork:${key}`),
      sourceThreadId,
      targetThreadId,
      sourcePoint: { type: "latest_stable" },
      sideChat: true,
      ...(originBotDeliveryId === undefined ? {} : { originBotDeliveryId }),
    });
    return (yield* orchestrator.getThreadProjection(targetThreadId)).thread;
  });

it.layer(Layer.merge(layerEnvironment(environmentId), ProviderContinuationRequests.layer))(
  "what a group chat request creates",
  (it) => {
    it.effect("a thread its work creates, and its first run, carry the request", () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const created = yield* createAs("group", "delivery-d1");
        const projection = yield* orchestrator.getThreadProjection(created);
        assert.strictEqual(projection.runs[0]?.originBotDeliveryId, "delivery-d1");
        assert.strictEqual(projection.runs[0]?.actingAccountId, "account:alice");
        assert.isUndefined(projection.runs[0]?.botDeliveryId);
        assert.strictEqual(projection.thread.originBotDeliveryId, "delivery-d1");
      }),
    );

    it.effect("one another account's run creates carries no request", () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const created = yield* createAs("collaborator");
        const projection = yield* orchestrator.getThreadProjection(created);
        assert.isUndefined(projection.runs[0]?.originBotDeliveryId);
        assert.isUndefined(projection.thread.originBotDeliveryId);
      }),
    );

    it.effect("a fork is the request's that forked it, never its source's", () =>
      Effect.gen(function* () {
        const created = yield* createAs("forked", "delivery-d1");
        const ours = yield* forkAs(created, "ours", "delivery-d2");
        assert.strictEqual(ours.originBotDeliveryId, "delivery-d2");
        // The owner forks the request's thread: the fork is the owner's.
        const owners = yield* forkAs(created, "owners");
        assert.isUndefined(owners.originBotDeliveryId);
      }),
    );
  },
);
