import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import {
  type ChatBot,
  CommandId,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { CodexProviderCapabilitiesV2 } from "../orchestration-v2/Adapters/CodexAdapterV2.ts";
import * as EffectOutbox from "../orchestration-v2/EffectOutbox.ts";
import { withMessageAuthor } from "../orchestration-v2/fwai/MessageAuthor.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "../orchestration-v2/testkit/ProviderReplayHarness.ts";
import * as ChatBotStore from "./ChatBotStore.ts";
import { groupBotBindings, make } from "./fwaiGroupBotShells.ts";

// fwai: a group AI's thread carries its binding on every shell read, and a binding that
// changes is written as a thread event, which the shell stream pushes to every client.

const instanceId = ProviderInstanceId.make("codex");
const modelSelection = { instanceId, model: "gpt-5.1-codex" };
const adapter = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("No provider process needed for list placement"),
} as ProviderAdapter.ProviderAdapterV2["Service"];
const layerDatabase = SqlitePersistence.layerMemory;
const layerTest = Layer.mergeAll(
  layerDatabase,
  ChatBotStore.layerMemory,
  ProjectionStore.layer.pipe(Layer.provide(layerDatabase)),
  EffectOutbox.layer.pipe(Layer.provide(layerDatabase)),
  ProviderReplayHarness.layerWithRegistry(
    { name: "group-bot-shells" },
    ProviderAdapterRegistry.layerFromAdapters([adapter]),
    { databaseLayer: layerDatabase, runEffectWorker: false },
  ),
).pipe(Layer.provideMerge(NodeCrypto.layer));

let commandCount = 0;
const nextId = (prefix: string) => `${prefix}-${(commandCount += 1)}`;

const bot = (threadId: ThreadId, status: ChatBot["status"] = "active"): ChatBot => ({
  id: `bot-${threadId}`,
  conversationId: "group-1",
  name: "Helper",
  ownerUserId: "owner",
  ownerUsername: "owner",
  environmentId: "environment-1" as ChatBot["environmentId"],
  threadId,
  status,
  pausedReason: null,
  policy: {
    mentionPolicy: "all_members",
    selectedUserIds: [],
    runtimeModeCeiling: null,
    allowSchedules: true,
  },
  createdSeq: 1,
  lastReplySeq: null,
  createdAt: "2026-12-01T00:00:00.000Z",
});

const createThread = (threadId: ThreadId) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make(nextId("create")),
      threadId,
      projectId: ProjectId.make("project:group-bots"),
      title: "Helper",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
      initialMessage: {
        messageId: MessageId.make(nextId("message")),
        text: "hello",
        attachments: [],
      },
    });
  });

/** The binding as each way of reading shells sees it: one shell, the snapshot, a page by id. */
const shellBindings = (threadId: ThreadId) =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const shell = yield* projections.getThreadShell(threadId);
    const listed = (yield* projections.getShellSnapshot()).threads.find(
      (thread) => thread.id === threadId,
    );
    const paged = (yield* yield* projections.readShellSnapshot({
      location: "active",
      threadIds: [threadId],
    })).threads[0];
    const fromProjection = ProjectionStore.threadShellFromProjection(
      yield* projections.getThreadProjection(threadId),
    );
    return [
      shell?.fwaiGroupBot,
      listed?.fwaiGroupBot,
      paged?.fwaiGroupBot,
      fromProjection.fwaiGroupBot,
    ];
  });

it("a thread is live while any bot on it is, retired once none is", () => {
  const a = ThreadId.make("a");
  const b = ThreadId.make("b");
  const c = ThreadId.make("c");
  assert.deepEqual(
    [...groupBotBindings([bot(a), bot(b, "removed"), bot(c, "invalid")], [a, b]).entries()],
    [
      ["a", "live"],
      ["b", "retired"],
      ["c", "retired"],
    ],
  );
  assert.strictEqual(groupBotBindings([bot(a, "paused")], [a]).get(a), "live");
});

it.effect("files the binding on every shell read and writes each change as a thread event", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const store = yield* ChatBotStore.ChatBotStore;
    const bound = ThreadId.make("thread:group-bot");
    const plain = ThreadId.make("thread:plain");
    yield* createThread(bound);
    yield* createThread(plain);
    // Bound before the server wrote bindings: the first pass at start fills it in.
    yield* store.replaceBots([bot(bound)]);
    const reconcile = yield* make;
    yield* reconcile();
    assert.deepEqual(yield* shellBindings(bound), ["live", "live", "live", "live"]);
    assert.deepEqual(yield* shellBindings(plain), [undefined, undefined, undefined, undefined]);

    // Nothing moved: no event, so no shell is pushed again.
    const settledSequence = yield* orchestrator.getThreadEventSequence(bound);
    yield* reconcile();
    assert.strictEqual(yield* orchestrator.getThreadEventSequence(bound), settledSequence);

    // The bot is removed: the thread retires through a new event the shell stream carries.
    yield* store.replaceBots([bot(bound, "removed")]);
    yield* reconcile();
    assert.isAbove(yield* orchestrator.getThreadEventSequence(bound), settledSequence);
    assert.deepEqual(yield* shellBindings(bound), ["retired", "retired", "retired", "retired"]);

    // A new bot on an existing thread moves it into the folder.
    yield* store.replaceBots([bot(bound, "removed"), { ...bot(plain), id: "bot-2" }]);
    yield* reconcile();
    assert.deepEqual(yield* shellBindings(plain), ["live", "live", "live", "live"]);
    assert.deepEqual(yield* shellBindings(bound), ["retired", "retired", "retired", "retired"]);
  }).pipe(Effect.provide(layerTest)),
);

it("a client cannot set a thread's binding", () => {
  const command = {
    type: "thread.metadata.update" as const,
    commandId: CommandId.make("claimed"),
    threadId: ThreadId.make("thread:claimed"),
    title: "Renamed",
    fwaiGroupBot: "live" as const,
  };
  const sent = withMessageAuthor(command, undefined);
  assert.notProperty(sent, "fwaiGroupBot");
  assert.propertyVal(sent, "title", "Renamed");
});
