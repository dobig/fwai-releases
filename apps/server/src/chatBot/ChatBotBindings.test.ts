import { assert, describe, it } from "@effect/vitest";
import {
  type ChatBot,
  chatBotPresetGrant,
  DEFAULT_CHAT_BOT_MACHINE_CEILING,
  DEFAULT_SERVER_SETTINGS,
  MessageId,
  type ModelSelection,
  type OrchestrationV2ServerCommand,
  ProjectId,
  type RelayChatBotAddRequest,
  type RelayChatBotRegisterRequest,
  type RuntimeMode,
  type ServerProvider,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SecureRandom from "effect/crypto/SecureRandom";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as CloudManagedEndpointRuntime from "../cloud/ManagedEndpointRuntime.ts";
import { RELAY_ENVIRONMENT_CREDENTIAL_SECRET, RELAY_URL_SECRET } from "../cloud/config.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as LinkStore from "../link/LinkStore.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ChatBotBindings from "./ChatBotBindings.ts";
import * as ChatBotRelay from "./ChatBotRelay.ts";
import * as ChatBotService from "./ChatBotService.ts";
import * as ChatBotGrants from "./ChatBotGrants.ts";
import * as ChatBotStore from "./ChatBotStore.ts";
import * as ChatBotTopicStore from "./ChatBotTopicStore.ts";

// Binding a thread here to a group: what the environment asks the relay, the thread it makes, and
// how the relay's refusals reach the client.

const projectId = ProjectId.make("project-1");
const existing = ThreadId.make("thread-existing");
const model = { instanceId: "codex", model: "gpt-5" } as never;

const botFor = (request: RelayChatBotRegisterRequest): ChatBot => ({
  id: "bot-1",
  conversationId: request.conversationId,
  name: request.name,
  ownerUserId: "owner",
  ownerUsername: "owner",
  environmentId: "environment-1" as ChatBot["environmentId"],
  threadId: request.threadId,
  status: "active",
  pausedReason: null,
  policy: {
    mentionPolicy: "all_members",
    selectedUserIds: [],
    runtimeModeCeiling: null,
    allowSchedules: true,
  },
  createdSeq: 3,
  lastReplySeq: null,
  createdAt: "2026-12-05T10:00:00.000Z",
});

const makeLayer = (input: {
  readonly linked?: boolean;
  readonly tunnel?: boolean;
  readonly refuse?: string;
  readonly log: Array<string>;
  readonly commands: Array<OrchestrationV2ServerCommand>;
  /** Threads that exist here, by id, with what differs from a plain one. */
  readonly threads?: Record<string, object>;
  /** Wires linked threads: `linked-here` in a group here, `linked-there` in another's. */
  readonly links?: boolean;
  /** What a sync does besides logging, such as marking a removed bot. */
  readonly onSync?: Effect.Effect<void, never, ChatBotStore.ChatBotStore>;
  /** What `addByBot` asked the relay for. */
  readonly added?: Array<RelayChatBotAddRequest>;
  /** Deliveries held here whose runs no longer go on. */
  readonly inactive?: ReadonlyArray<string>;
  /** The organization's most permissive mode here. */
  readonly managedMax?: RuntimeMode;
  readonly providers?: ReadonlyArray<ServerProvider>;
}) => {
  const secrets = new Map<string, Uint8Array>(
    input.linked === false
      ? []
      : [
          [RELAY_URL_SECRET, new TextEncoder().encode("https://relay.example")],
          [RELAY_ENVIRONMENT_CREDENTIAL_SECRET, new TextEncoder().encode("credential")],
        ],
  );
  return ChatBotBindings.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(ChatBotRelay.ChatBotRelay)({
          register: (request) =>
            Effect.sync(() => {
              input.log.push(`register:${request.name}:${request.threadId}`);
              return input.refuse === undefined
                ? { type: "ok" as const, bot: botFor(request) }
                : { type: "refused" as const, code: input.refuse };
            }),
          addByBot: (deliveryId, request) =>
            Effect.sync(() => {
              input.log.push(`add:${deliveryId}:${request.name}:${request.threadId}`);
              input.added?.push(request);
              return input.refuse === undefined
                ? {
                    type: "ok" as const,
                    bot: {
                      ...botFor({ ...request, conversationId: "group-1" } as never),
                      id: "bot-added",
                    },
                  }
                : { type: "refused" as const, code: input.refuse };
            }),
          reportBotStatus: (botId, status) =>
            Effect.sync(() => {
              input.log.push(`status:${botId}:${status}`);
              return "ok" as const;
            }),
        }),
        Layer.effect(
          ChatBotService.ChatBotService,
          Effect.gen(function* () {
            const store = yield* ChatBotStore.ChatBotStore;
            return ChatBotService.ChatBotService.of({
              sync: Effect.sync(() => void input.log.push("sync")).pipe(
                Effect.andThen(input.onSync ?? Effect.void),
                Effect.provideService(ChatBotStore.ChatBotStore, store),
              ),
              sessionPermissions: () => Effect.undefined,
              isDeliveryActive: (deliveryId: string) =>
                Effect.succeed(!(input.inactive ?? []).includes(deliveryId)),
              permissionsChanged: (botId: string) =>
                Effect.sync(() => void input.log.push(`permissions:${botId}`)),
            } as never);
          }),
        ),
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadShell: (threadId) => {
            const thread = (input.threads ?? { [existing]: {} })[threadId];
            return Effect.succeed(
              thread === undefined ? null : ({ id: threadId, deletedAt: null, ...thread } as never),
            );
          },
          getThreadRecords: (threadId) => {
            const thread = (input.threads ?? { [existing]: {} })[threadId];
            return thread === undefined
              ? Effect.fail(new Error("no such thread") as never)
              : Effect.succeed({
                  thread: {
                    id: threadId,
                    deletedAt: null,
                    archivedAt: null,
                    lineage: { relationshipToParent: null },
                    shares: [],
                    ...thread,
                  },
                  runs: [],
                  messages: [],
                  turnItems: [],
                  ...(thread as { readonly records?: object }).records,
                } as never);
          },
          dispatch: (command) =>
            Effect.sync(() => {
              input.commands.push(command as OrchestrationV2ServerCommand);
              return {} as never;
            }),
        }),
        Layer.mock(ProjectService.ProjectService)({
          getById: (id) =>
            Effect.succeed(
              id === projectId
                ? Option.some({ id: projectId, defaultModelSelection: model } as never)
                : Option.none(),
            ),
        }),
        Layer.mock(ServerSettings.ServerSettingsService)({
          ...(input.managedMax === undefined
            ? {}
            : { managedPolicy: { limits: { maxRuntimeMode: input.managedMax } } as never }),
          getSettings: Effect.succeed({
            ...DEFAULT_SERVER_SETTINGS,
            defaultModelSelection: model,
            defaultRuntimeMode: "auto-accept-edits",
          }),
        }),
        input.links === true
          ? Layer.mock(LinkStore.LinkStore)({
              listGroups: Effect.succeed([{ members: [{ threadId: "linked-here" }] }] as never),
              listRemoteMemberships: Effect.succeed([{ threadId: "linked-there" }] as never),
            })
          : Layer.empty,
        Layer.mock(ProviderRegistry.ProviderRegistry)({
          getProviders: Effect.succeed(input.providers ?? []),
        }),
        Layer.mock(CloudManagedEndpointRuntime.CloudManagedEndpointRuntime)({
          inspectConnector: Effect.succeed(input.tunnel === false ? null : ({} as never)),
        }),
        Layer.mock(ServerSecretStore.ServerSecretStore)({
          get: (name) => Effect.succeed(Option.fromNullishOr(secrets.get(name))),
        }),
        Layer.succeed(SecureRandom.SecureRandom, {
          uuidV4: () => Effect.succeed("uuid-1"),
        } as never),
      ),
    ),
    Layer.provideMerge(ChatBotGrants.layerMemory),
    Layer.provideMerge(Layer.merge(ChatBotStore.layerMemory, ChatBotTopicStore.layerMemory)),
  );
};

it.effect("binds a new thread on the project's default model, then syncs before answering", () => {
  const log: Array<string> = [];
  const commands: Array<OrchestrationV2ServerCommand> = [];
  return Effect.gen(function* () {
    const bindings = yield* ChatBotBindings.ChatBotBindings;
    const bot = yield* bindings.bind({
      conversationId: "group-1",
      name: "Planner",
      thread: { kind: "new", projectId },
    });
    assert.strictEqual(bot.threadId, "chat-bot-uuid-1");
    assert.deepStrictEqual(log, ["register:Planner:chat-bot-uuid-1", "sync"]);
    const created = commands[0] as Extract<OrchestrationV2ServerCommand, { type: "thread.create" }>;
    assert.strictEqual(created.type, "thread.create");
    assert.strictEqual(created.projectId, projectId);
    // The owner's own default: "same as the owner" until a ceiling narrows it.
    assert.strictEqual(created.runtimeMode, "auto-accept-edits");
  }).pipe(Effect.provide(makeLayer({ log, commands })));
});

describe("the owner's model for a new thread", () => {
  const claude = { instanceId: "claudeAgent", model: "claude-opus-5-5" } as never as ModelSelection;
  const provider = (instanceId: string, change: object = {}) =>
    ({
      instanceId,
      enabled: true,
      status: "ready",
      availability: "available",
      models: [],
      ...change,
    }) as never as ServerProvider;
  const bindOn = (modelSelection: ModelSelection) =>
    Effect.gen(function* () {
      const bindings = yield* ChatBotBindings.ChatBotBindings;
      return yield* bindings.bind({
        conversationId: "group-1",
        name: "Planner",
        thread: { kind: "new", projectId, modelSelection },
      });
    });

  it.effect("starts the thread on the chosen model instead of the default", () => {
    const log: Array<string> = [];
    const commands: Array<OrchestrationV2ServerCommand> = [];
    return Effect.gen(function* () {
      yield* bindOn(claude);
      const created = commands[0] as Extract<
        OrchestrationV2ServerCommand,
        { type: "thread.create" }
      >;
      assert.deepStrictEqual(created.modelSelection, claude);
    }).pipe(Effect.provide(makeLayer({ log, commands, providers: [provider("claudeAgent")] })));
  });

  it.effect("refuses a provider not enabled here or in the project, or not ready", () => {
    const log: Array<string> = [];
    const commands: Array<OrchestrationV2ServerCommand> = [];
    const reasonFor = (providers: ReadonlyArray<ServerProvider>) =>
      bindOn(claude).pipe(
        Effect.flip,
        Effect.map((error) => error.reason),
        Effect.provide(makeLayer({ log, commands, providers })),
      );
    return Effect.gen(function* () {
      assert.strictEqual(yield* reasonFor([]), "model_provider_disabled");
      assert.strictEqual(
        yield* reasonFor([provider("claudeAgent", { enabled: false })]),
        "model_provider_disabled",
      );
      assert.strictEqual(
        yield* reasonFor([provider("claudeAgent", { status: "error" })]),
        "model_provider_not_ready",
      );
      assert.strictEqual(
        yield* reasonFor([provider("claudeAgent", { availability: "unavailable" })]),
        "model_provider_not_ready",
      );
      // Refused before any thread is made or the relay hears of the bot.
      assert.deepStrictEqual(commands, []);
      assert.deepStrictEqual(log, []);
    });
  });
});

it.effect("tells clients it takes a model for a new thread", () => {
  const log: Array<string> = [];
  return Effect.gen(function* () {
    const bindings = yield* ChatBotBindings.ChatBotBindings;
    assert.strictEqual((yield* bindings.state).modelPick, true);
  }).pipe(Effect.provide(makeLayer({ log, commands: [] })));
});

it.effect("binds an existing thread without making one", () => {
  const log: Array<string> = [];
  const commands: Array<OrchestrationV2ServerCommand> = [];
  return Effect.gen(function* () {
    const bindings = yield* ChatBotBindings.ChatBotBindings;
    yield* bindings.bind({
      conversationId: "group-1",
      name: "Reviewer",
      thread: { kind: "existing", threadId: existing },
    });
    assert.deepStrictEqual(commands, []);
    assert.deepStrictEqual(log, ["register:Reviewer:thread-existing", "sync"]);
  }).pipe(Effect.provide(makeLayer({ log, commands })));
});

it.effect("passes the relay's refusal on, and a gone thread never reaches the relay", () => {
  const log: Array<string> = [];
  const commands: Array<OrchestrationV2ServerCommand> = [];
  return Effect.gen(function* () {
    const bindings = yield* ChatBotBindings.ChatBotBindings;
    const taken = yield* bindings
      .bind({
        conversationId: "group-1",
        name: "Reviewer",
        thread: { kind: "existing", threadId: existing },
      })
      .pipe(Effect.flip);
    assert.strictEqual(taken.reason, "name_taken");
    const gone = yield* bindings
      .bind({
        conversationId: "group-1",
        name: "Reviewer",
        thread: { kind: "existing", threadId: ThreadId.make("thread-gone") },
      })
      .pipe(Effect.flip);
    assert.strictEqual(gone.reason, "thread_not_found");
    assert.deepStrictEqual(log, ["register:Reviewer:thread-existing"]);
  }).pipe(Effect.provide(makeLayer({ log, commands, refuse: "name_taken" })));
});

it.effect("reports fwai Connect and its tunnel, and unbinds through the relay", () => {
  const log: Array<string> = [];
  const commands: Array<OrchestrationV2ServerCommand> = [];
  return Effect.gen(function* () {
    const bindings = yield* ChatBotBindings.ChatBotBindings;
    const state = yield* bindings.state;
    assert.deepStrictEqual(
      { relayLinked: state.relayLinked, tunnel: state.tunnel },
      { relayLinked: true, tunnel: false },
    );
    yield* bindings.unbind({ botId: "bot-1" });
    assert.deepStrictEqual(log, ["status:bot-1:removed", "sync"]);
  }).pipe(Effect.provide(makeLayer({ log, commands, tunnel: false })));
});

it("maps relay codes for the client", () => {
  assert.strictEqual(ChatBotBindings.bindRefusal("no_tunnel"), "no_tunnel");
  assert.strictEqual(ChatBotBindings.bindRefusal("not_authorized"), "relay_unavailable");
  assert.strictEqual(ChatBotBindings.bindRefusal("chat_bot_not_found"), "bot_not_found");
  assert.strictEqual(ChatBotBindings.bindRefusal("history_limit"), "failed");
});

it.effect("never binds a thread others could read the group through, or another agent's", () => {
  const log: Array<string> = [];
  const commands: Array<OrchestrationV2ServerCommand> = [];
  const share = { id: "share:1", status: "active" };
  return Effect.gen(function* () {
    const bindings = yield* ChatBotBindings.ChatBotBindings;
    const reasonFor = (threadId: string) =>
      bindings
        .bind({
          conversationId: "group-1",
          name: "Reviewer",
          thread: { kind: "existing", threadId: ThreadId.make(threadId) },
        })
        .pipe(
          Effect.flip,
          Effect.map((error) => error.reason),
        );
    assert.strictEqual(yield* reasonFor("shared"), "thread_shared");
    assert.strictEqual(yield* reasonFor("subagent"), "subagent_thread");
    assert.strictEqual(yield* reasonFor("delegated"), "subagent_thread");
    assert.strictEqual(yield* reasonFor("personal-agent-window"), "personal_agent_thread");
    // A work thread a colleague's request started reports back to that colleague.
    assert.strictEqual(yield* reasonFor("personal-agent-work-1"), "personal_agent_thread");
    assert.strictEqual(yield* reasonFor("guest-linked"), "thread_shared");
    assert.strictEqual(yield* reasonFor("linked-here"), "thread_linked");
    assert.strictEqual(yield* reasonFor("linked-there"), "thread_linked");
    assert.strictEqual(yield* reasonFor("archived"), "thread_archived");
    assert.strictEqual(yield* reasonFor("missing"), "thread_not_found");
    // A rejected share gives nobody access.
    yield* bindings.bind({
      conversationId: "group-1",
      name: "Reviewer",
      thread: { kind: "existing", threadId: ThreadId.make("rejected") },
    });
    assert.deepStrictEqual(log, ["register:Reviewer:rejected", "sync"]);
  }).pipe(
    Effect.provide(
      makeLayer({
        log,
        commands,
        threads: {
          shared: { shares: [share] },
          rejected: { shares: [{ ...share, status: "rejected" }] },
          subagent: { lineage: { relationshipToParent: "subagent" } },
          delegated: { delegatedFrom: { environmentId: "env-2" } },
          "personal-agent-window": {},
          "personal-agent-work-1": {},
          "guest-linked": { guestShare: { id: "guest-1" } },
          "linked-here": {},
          "linked-there": {},
          archived: { archivedAt: "2026-12-05T10:00:00.000Z" },
        },
        links: true,
      }),
    ),
  );
});

it.effect("archives the thread it made when the relay refuses the bot", () => {
  const log: Array<string> = [];
  const commands: Array<OrchestrationV2ServerCommand> = [];
  return Effect.gen(function* () {
    const bindings = yield* ChatBotBindings.ChatBotBindings;
    yield* bindings
      .bind({ conversationId: "group-1", name: "Planner", thread: { kind: "new", projectId } })
      .pipe(Effect.flip);
    assert.deepStrictEqual(
      commands.map((command) => command.type),
      ["thread.create", "thread.archive"],
    );
  }).pipe(Effect.provide(makeLayer({ log, commands, refuse: "name_taken" })));
});

describe("chatBotModelSelection", () => {
  const codex = { instanceId: "codex", model: "gpt-5" } as never as ModelSelection;
  const claude = { instanceId: "claudeAgent", model: "claude-opus-5-5" } as never as ModelSelection;
  const project = { id: projectId } as never;
  const ready = (instanceId: string, models: Array<{ slug: string; isDefault?: boolean }>) =>
    ({
      instanceId,
      enabled: true,
      status: "ready",
      models: models.map((m) => ({ ...m, name: m.slug, isCustom: false, capabilities: null })),
    }) as never as ServerProvider;

  it("takes the project's default first", () => {
    const settings = {
      ...DEFAULT_SERVER_SETTINGS,
      defaultModelSelection: claude,
      projectSettingsOverrides: { [projectId]: { defaultModelSelection: codex } },
    } as never;
    assert.deepStrictEqual(ChatBotBindings.chatBotModelSelection(settings, project, []), codex);
  });

  it("falls back to the environment's default when the project clears its own", () => {
    // A project override of null hides the environment's default from the project settings.
    const settings = {
      ...DEFAULT_SERVER_SETTINGS,
      defaultModelSelection: claude,
      projectSettingsOverrides: { [projectId]: { defaultModelSelection: null } },
    } as never;
    assert.deepStrictEqual(ChatBotBindings.chatBotModelSelection(settings, project, []), claude);
  });

  it("falls back to a ready provider's default, then its first visible model", () => {
    const settings = { ...DEFAULT_SERVER_SETTINGS, defaultModelSelection: null } as never;
    assert.deepStrictEqual(
      ChatBotBindings.chatBotModelSelection(settings, project, [
        ready("codex", [{ slug: "gpt-5-mini" }, { slug: "gpt-5", isDefault: true }]),
      ]),
      { instanceId: "codex", model: "gpt-5" } as never,
    );
    const hiding = {
      ...DEFAULT_SERVER_SETTINGS,
      defaultModelSelection: null,
      providerModelPreferences: { codex: { hiddenModels: ["gpt-5"] } },
    } as never;
    assert.deepStrictEqual(
      ChatBotBindings.chatBotModelSelection(hiding, project, [
        ready("codex", [{ slug: "gpt-5", isDefault: true }, { slug: "gpt-5-mini" }]),
      ]),
      { instanceId: "codex", model: "gpt-5-mini" } as never,
    );
    assert.strictEqual(ChatBotBindings.chatBotModelSelection(settings, project, []), null);
  });
});

it.effect(
  "opens a group request where it ran: its topic's side chat, its own, or the AI's thread",
  () => {
    const sideChat = ThreadId.make("chat-bot-delivery-d-old");
    const topicChat = ThreadId.make("chat-bot-topic-d-first");
    return Effect.gen(function* () {
      const bindings = yield* ChatBotBindings.ChatBotBindings;
      const store = yield* ChatBotStore.ChatBotStore;
      const topics = yield* ChatBotTopicStore.ChatBotTopicStore;
      const request = (deliveryId: string) =>
        ({
          deliveryId,
          bot: { id: "bot-1", threadId: existing },
        }) as never;
      for (const id of ["d-first", "d-later", "d-old", "d-in-place", "d-gone"]) {
        yield* store.hold(request(id));
      }
      const topic = {
        topicId: "d-first",
        botId: "bot-1",
        conversationId: "group-1",
        boundThreadId: existing,
        title: "alice: review",
        scheduleId: null,
      };
      yield* topics.assign({
        deliveryId: "d-first",
        topic,
        seqs: [10],
        line: { who: "a", text: "" },
      });
      yield* topics.assign({
        deliveryId: "d-later",
        topic: { topicId: "d-first" },
        seqs: [12],
        line: { who: "b", text: "" },
      });
      // A topic whose side chat was never opened: its request ran in the AI's thread.
      yield* topics.assign({
        deliveryId: "d-in-place",
        topic: { ...topic, topicId: "d-in-place" },
        seqs: [],
        line: { who: "c", text: "" },
      });
      const opened = (deliveryId: string) =>
        bindings.deliveryThread({ deliveryId }).pipe(Effect.map((result) => result.threadId));
      assert.strictEqual(yield* opened("d-first"), topicChat);
      assert.strictEqual(yield* opened("d-later"), topicChat);
      assert.strictEqual(yield* opened("d-old"), sideChat);
      assert.strictEqual(yield* opened("d-in-place"), existing);
      assert.isNull(yield* opened("d-unknown"));
    }).pipe(
      Effect.provide(
        makeLayer({
          log: [],
          commands: [],
          threads: { [existing]: {}, [sideChat]: {}, [topicChat]: {} },
        }),
      ),
    );
  },
);

it.effect("opens a request's side chat at its answer, or at the request when it has none", () => {
  const topicChat = ThreadId.make("chat-bot-topic-d-answered");
  const time = (iso: string) => DateTime.makeUnsafe(iso);
  const run = (id: string, deliveryId: string, status: string) =>
    ({ id, ordinal: 1, status, botDeliveryId: deliveryId, activeAttemptId: null }) as never;
  const answer = (runId: string, updatedAt: string) =>
    ({
      id: `answer-${runId}`,
      runId,
      role: "assistant",
      text: `answer of ${runId}`,
      createdAt: time(updatedAt),
      updatedAt: time(updatedAt),
    }) as never;
  return Effect.gen(function* () {
    const bindings = yield* ChatBotBindings.ChatBotBindings;
    const store = yield* ChatBotStore.ChatBotStore;
    const topics = yield* ChatBotTopicStore.ChatBotTopicStore;
    for (const id of ["d-answered", "d-failed"]) {
      yield* store.hold({ deliveryId: id, bot: { id: "bot-1", threadId: existing } } as never);
    }
    const topic = {
      topicId: "d-answered",
      botId: "bot-1",
      conversationId: "group-1",
      boundThreadId: existing,
      title: "webhook",
      scheduleId: "schedule-1",
    };
    yield* topics.assign({
      deliveryId: "d-answered",
      topic,
      seqs: [1],
      line: { who: "a", text: "" },
    });
    yield* topics.assign({
      deliveryId: "d-failed",
      topic: { topicId: "d-answered" },
      seqs: [2],
      line: { who: "a", text: "" },
    });
    assert.deepStrictEqual(
      yield* bindings.deliveryThread({
        deliveryId: "d-answered",
        sentAt: "2026-12-25T08:00:03.000Z",
      }),
      { threadId: topicChat, replyMessageId: MessageId.make("answer-r-answered") },
    );
    // An older client sends no time: the request's latest answer.
    assert.deepStrictEqual(yield* bindings.deliveryThread({ deliveryId: "d-answered" }), {
      threadId: topicChat,
      replyMessageId: MessageId.make("answer-r-answered"),
    });
    assert.deepStrictEqual(yield* bindings.deliveryThread({ deliveryId: "d-failed" }), {
      threadId: topicChat,
      requestMessageId: MessageId.make("chat-bot:d-failed"),
    });
  }).pipe(
    Effect.provide(
      makeLayer({
        log: [],
        commands: [],
        threads: {
          [existing]: {},
          [topicChat]: {
            records: {
              runs: [
                run("r-answered", "d-answered", "completed"),
                run("r-failed", "d-failed", "failed"),
              ],
              messages: [
                answer("r-answered", "2026-12-25T08:00:01.000Z"),
                { id: "chat-bot:d-answered", role: "user", runId: "r-answered" },
                { id: "chat-bot:d-failed", role: "user", runId: "r-failed" },
              ],
            },
          },
        },
      }),
    ),
  );
});

describe("the machine ceiling of every group AI here", () => {
  const bound = (
    id: string,
    conversationId: string,
    overrides: Partial<ChatBot> = {},
  ): ChatBot => ({
    ...botFor({ conversationId, name: id, threadId: existing } as never),
    id,
    ...overrides,
  });

  it.effect("binding grows the ceiling by what the owner confirmed, never narrowing it", () => {
    const log: Array<string> = [];
    return Effect.gen(function* () {
      const bindings = yield* ChatBotBindings.ChatBotBindings;
      const grants = yield* ChatBotGrants.ChatBotGrants;
      yield* grants.setCeiling({ ceiling: { fwai: ["fwai.issues.read"], mcpServers: [] } });
      // A ★ the bind adds needs confirming, before the relay hears of it.
      const refused = yield* bindings
        .bind({
          conversationId: "group-2",
          name: "Second",
          thread: { kind: "existing", threadId: existing },
          machineCeilingAdd: { fwai: ["fwai.pulls.merge"], mcpServers: [] },
        })
        .pipe(Effect.flip);
      assert.strictEqual(refused.reason, "unconfirmed_high_risk");
      assert.isFalse(log.some((entry) => entry.startsWith("register:")));
      yield* bindings.bind({
        conversationId: "group-2",
        name: "Second",
        thread: { kind: "existing", threadId: existing },
        machineCeilingAdd: { fwai: ["fwai.pulls.merge"], mcpServers: [] },
        confirmHighRisk: ["fwai.pulls.merge"],
      });
      assert.deepStrictEqual((yield* grants.ceiling).ceiling, {
        fwai: ["fwai.issues.read", "fwai.pulls.merge"],
        mcpServers: [],
      });
      // A bind that adds nothing leaves it as it is.
      yield* bindings.bind({
        conversationId: "group-3",
        name: "Third",
        thread: { kind: "existing", threadId: existing },
      });
      assert.deepStrictEqual((yield* grants.ceiling).ceiling.fwai, [
        "fwai.issues.read",
        "fwai.pulls.merge",
      ]);
    }).pipe(Effect.provide(makeLayer({ log, commands: [] })));
  });

  it.effect("setting the ceiling tells every live bot here, never a removed one", () => {
    const log: Array<string> = [];
    return Effect.gen(function* () {
      const bindings = yield* ChatBotBindings.ChatBotBindings;
      const store = yield* ChatBotStore.ChatBotStore;
      yield* store.replaceBots([
        bound("bot-a", "group-1"),
        bound("bot-b", "group-2", { threadId: ThreadId.make("thread-other") }),
        bound("bot-gone", "group-3", { status: "removed" }),
      ]);
      const set = yield* bindings.setMachineCeiling({ ceiling: { fwai: [], mcpServers: [] } });
      assert.isFalse(set.isDefault);
      assert.deepStrictEqual(
        log.filter((entry) => entry.startsWith("permissions:")),
        ["permissions:bot-a", "permissions:bot-b"],
      );
    }).pipe(Effect.provide(makeLayer({ log, commands: [] })));
  });
});

describe("a group AI adds another thread here (fwai_chat_add_bot)", () => {
  const adderThread = ThreadId.make("thread-adder");
  const standard = chatBotPresetGrant("standard");
  const adder: ChatBot = {
    ...botFor({ conversationId: "group-1", name: "Adder", threadId: adderThread } as never),
    id: "bot-a",
    grant: {
      ...standard,
      chat: [...standard.chat, "chat.bots.add"],
      fwai: [...standard.fwai, "fwai.pulls.merge"],
    },
    groupPermissions: [...standard.chat, "chat.bots.add"],
  };
  const threads = {
    [existing]: { runtimeMode: "full-access" },
    [adderThread]: { runtimeMode: "auto" },
  };
  const open = (bots: ReadonlyArray<ChatBot>) =>
    Effect.gen(function* () {
      const store = yield* ChatBotStore.ChatBotStore;
      yield* store.replaceBots(bots);
      yield* store.hold({
        deliveryId: "d-1",
        bot: { id: "bot-a", threadId: adderThread },
      } as never);
    });
  const add = (overrides: Partial<ChatBotBindings.AddByBotInput> = {}) =>
    Effect.gen(function* () {
      const bindings = yield* ChatBotBindings.ChatBotBindings;
      return yield* bindings.addByBot({
        botDeliveryId: "d-1",
        subagent: false,
        threadId: existing,
        name: "Helper",
        callerRuntimeMode: "full-access",
        permissions: [
          "chat.messages.send",
          "chat.groups.read",
          "chat.bots.add",
          "fwai.pulls.merge",
          "fwai.shell.exec",
          "fwai.issues.read",
        ],
        ...overrides,
      });
    });
  const code = <A, R>(effect: Effect.Effect<A, ChatBotService.ChatBotToolError, R>) =>
    effect.pipe(
      Effect.flip,
      Effect.map((error) => error.code),
    );

  it.effect("grants only what the adder holds now, never chat.bots.add", () => {
    const log: Array<string> = [];
    const added: Array<RelayChatBotAddRequest> = [];
    return Effect.gen(function* () {
      yield* open([adder]);
      const grants = yield* ChatBotGrants.ChatBotGrants;
      yield* grants.setCeiling({
        ceiling: {
          fwai: DEFAULT_CHAT_BOT_MACHINE_CEILING.fwai.filter((id) => id !== "fwai.pulls.merge"),
          mcpServers: [],
        },
      });
      const result = yield* add();
      // Synced before it judges anything, and again to pick up the new bot.
      assert.deepStrictEqual(log, ["sync", "add:d-1:Helper:thread-existing", "sync"]);
      const grant = added[0]!.grant;
      // 普通, never asking for more, in the mode the adder's side chats run in.
      assert.strictEqual(grant.preset, "standard");
      assert.strictEqual(grant.runtimeMode, "auto");
      assert.deepStrictEqual(grant.mcpServers, []);
      assert.deepStrictEqual(grant.chat, ["chat.messages.read", "chat.messages.send"]);
      // Merging is in the adder's grant but not within the ceiling here, so it does not hold it.
      assert.deepStrictEqual(grant.fwai, ["fwai.issues.read"]);
      assert.deepStrictEqual([...result.notGranted].toSorted(), [
        "chat.bots.add",
        "chat.groups.read",
        "fwai.pulls.merge",
        "fwai.shell.exec",
      ]);
      assert.strictEqual(result.bot.id, "bot-added");
    }).pipe(Effect.provide(makeLayer({ log, commands: [], threads, added })));
  });

  it.effect("adds with chat.bots.add granted for this request only, passing on none of it", () => {
    const added: Array<RelayChatBotAddRequest> = [];
    return Effect.gen(function* () {
      const plain: ChatBot = {
        ...adder,
        grant: { ...adder.grant!, chat: standard.chat },
        groupPermissions: standard.chat,
      };
      const store = yield* ChatBotStore.ChatBotStore;
      yield* store.replaceBots([plain]);
      yield* store.hold({
        deliveryId: "d-1",
        bot: { id: "bot-a", threadId: adderThread },
        continuation: {
          requestId: "card-1",
          ofDeliveryId: "d-0",
          grantedOnce: ["chat.bots.add", "chat.groups.read"],
          grantedAlways: [],
          afterSeq: null,
        },
      } as never);
      yield* add();
      const grant = added[0]!.grant;
      assert.notInclude(grant.chat, "chat.bots.add");
      assert.notInclude(grant.chat, "chat.groups.read");
    }).pipe(Effect.provide(makeLayer({ log: [], commands: [], threads, added })));
  });

  it.effect("refuses to add without chat.bots.add, held or granted for this request", () =>
    Effect.gen(function* () {
      const plain: ChatBot = {
        ...adder,
        grant: { ...adder.grant!, chat: standard.chat },
        groupPermissions: standard.chat,
      };
      yield* open([plain]);
      assert.strictEqual(yield* code(add()), "not_permitted");
    }).pipe(Effect.provide(makeLayer({ log: [], commands: [], threads, added: [] }))),
  );

  it.effect("asks for the default AI's permissions within the adder's when none are named", () => {
    const added: Array<RelayChatBotAddRequest> = [];
    return Effect.gen(function* () {
      yield* open([adder]);
      const result = yield* add({ permissions: undefined });
      const grant = added[0]!.grant;
      assert.deepStrictEqual(grant.chat, standard.chat);
      assert.deepStrictEqual(grant.fwai, standard.fwai);
      assert.deepStrictEqual(result.notGranted, []);
    }).pipe(Effect.provide(makeLayer({ log: [], commands: [], threads, added })));
  });

  it.effect("never passes on the owner's MCP servers, even when the adder holds them", () => {
    const added: Array<RelayChatBotAddRequest> = [];
    return Effect.gen(function* () {
      const external = {
        ...adder,
        grant: {
          ...adder.grant!,
          fwai: [...adder.grant!.fwai, "fwai.mcp.external" as const],
          mcpServers: ["github"],
        },
      };
      yield* open([external]);
      const grants = yield* ChatBotGrants.ChatBotGrants;
      yield* grants.setCeiling({
        ceiling: { fwai: DEFAULT_CHAT_BOT_MACHINE_CEILING.fwai, mcpServers: ["github"] },
        confirmHighRisk: ["fwai.mcp.external"],
      });
      const result = yield* add({ permissions: ["fwai.mcp.external", "fwai.issues.read"] });
      assert.deepStrictEqual(added[0]!.grant.fwai, ["fwai.issues.read"]);
      assert.deepStrictEqual(added[0]!.grant.mcpServers, []);
      assert.deepStrictEqual(result.notGranted, ["fwai.mcp.external"]);
    }).pipe(Effect.provide(makeLayer({ log: [], commands: [], threads, added })));
  });

  it.effect(
    "runs it in no mode above the adder's, the calling run's, the thread's or policy",
    () => {
      const added: Array<RelayChatBotAddRequest> = [];
      const fullAccess = {
        ...adder,
        grant: { ...adder.grant!, runtimeMode: "full-access" as const },
      };
      const modeOf = (overrides: Partial<ChatBotBindings.AddByBotInput>) =>
        add(overrides).pipe(Effect.map(() => added.at(-1)!.grant.runtimeMode));
      return Effect.gen(function* () {
        yield* open([fullAccess]);
        // The grant's full access never lifts the thread it adds above its own mode.
        assert.strictEqual(
          yield* modeOf({ threadId: ThreadId.make("thread-supervised") }),
          "approval-required",
        );
        assert.strictEqual(
          yield* modeOf({
            threadId: ThreadId.make("thread-full"),
            callerRuntimeMode: "auto-accept-edits",
          }),
          "auto-accept-edits",
        );
      }).pipe(
        Effect.provide(
          makeLayer({
            log: [],
            commands: [],
            added,
            threads: {
              ...threads,
              "thread-supervised": { runtimeMode: "approval-required" },
              "thread-full": { runtimeMode: "full-access" },
            },
          }),
        ),
      );
    },
  );

  it.effect("keeps to the organization's most permissive mode", () => {
    const added: Array<RelayChatBotAddRequest> = [];
    const fullAccess = {
      ...adder,
      grant: { ...adder.grant!, runtimeMode: "full-access" as const },
    };
    return Effect.gen(function* () {
      yield* open([fullAccess]);
      const result = yield* add();
      assert.strictEqual(result.runtimeMode, "auto");
      assert.strictEqual(added[0]!.grant.runtimeMode, "auto");
    }).pipe(
      Effect.provide(makeLayer({ log: [], commands: [], threads, added, managedMax: "auto" })),
    );
  });

  it.effect("grants nothing past the machine ceiling", () => {
    const added: Array<RelayChatBotAddRequest> = [];
    return Effect.gen(function* () {
      yield* open([adder]);
      const grants = yield* ChatBotGrants.ChatBotGrants;
      yield* grants.setCeiling({ ceiling: { fwai: [], mcpServers: [] } });
      const result = yield* add();
      assert.deepStrictEqual(added[0]!.grant.fwai, []);
      assert.include(result.notGranted, "fwai.issues.read");
    }).pipe(Effect.provide(makeLayer({ log: [], commands: [], threads, added })));
  });

  it.effect("refuses a thread that cannot serve a group, before the relay hears of it", () => {
    const log: Array<string> = [];
    return Effect.gen(function* () {
      yield* open([adder]);
      for (const threadId of [
        "archived",
        "shared",
        "subagent",
        "side-chat",
        "linked-here",
        "personal-agent-window",
        "missing",
      ]) {
        assert.strictEqual(yield* code(add({ threadId: ThreadId.make(threadId) })), "add_refused");
      }
      assert.isFalse(log.some((entry) => entry.startsWith("add:")));
    }).pipe(
      Effect.provide(
        makeLayer({
          log,
          commands: [],
          links: true,
          threads: {
            ...threads,
            archived: { archivedAt: "2026-12-05T10:00:00.000Z" },
            shared: { shares: [{ id: "share:1", status: "active" }] },
            subagent: { lineage: { relationshipToParent: "subagent" } },
            "side-chat": { lineage: { relationshipToParent: null, sideChat: true } },
            "linked-here": {},
            "personal-agent-window": {},
          },
        }),
      ),
    );
  });

  it.effect(
    "refuses a delegated task, an adder without chat.bots.add, and a request no longer going on",
    () =>
      Effect.gen(function* () {
        yield* open([{ ...adder, groupPermissions: standard.chat }]);
        assert.strictEqual(yield* code(add({ subagent: true })), "not_group_chat_run");
        assert.strictEqual(yield* code(add({ botDeliveryId: undefined })), "not_group_chat_run");
        assert.strictEqual(yield* code(add()), "not_permitted");
        assert.strictEqual(yield* code(add({ botDeliveryId: "d-unknown" })), "delivery_closed");
      }).pipe(Effect.provide(makeLayer({ log: [], commands: [], threads }))),
  );

  it.effect("refuses once the request's runs stopped, or the adder's own thread is archived", () =>
    Effect.gen(function* () {
      yield* open([adder]);
      assert.strictEqual(yield* code(add()), "delivery_closed");
    }).pipe(
      Effect.provide(makeLayer({ log: [], commands: [], threads, inactive: ["d-1"] })),
      Effect.andThen(
        Effect.gen(function* () {
          yield* open([adder]);
          assert.strictEqual(yield* code(add()), "delivery_closed");
        }).pipe(
          Effect.provide(
            makeLayer({
              log: [],
              commands: [],
              threads: {
                ...threads,
                [adderThread]: { runtimeMode: "auto", archivedAt: "2026-12-05T10:00:00.000Z" },
              },
            }),
          ),
        ),
      ),
    ),
  );

  it.effect("tells the bot when the relay finds the grant past the adder", () =>
    Effect.gen(function* () {
      yield* open([adder]);
      const error = yield* add().pipe(Effect.flip);
      assert.strictEqual(error.code, "not_permitted");
      // Adding an AI never changes the ceiling.
      const grants = yield* ChatBotGrants.ChatBotGrants;
      assert.isTrue((yield* grants.ceiling).isDefault);
    }).pipe(Effect.provide(makeLayer({ log: [], commands: [], threads, refuse: "not_permitted" }))),
  );
});
