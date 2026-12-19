import {
  type ChatBot,
  fwaiChatBotThreadBlocker,
  isProviderAvailable,
  type ModelSelection,
  type ProjectId,
  resolveProjectProviderInstanceEnabled,
  type ServerProvider,
  type ServerSettings as ServerSettingsValue,
  CommandId,
  type FwaiChatBotBindErrorReason,
  FwaiChatBotBindError,
  type FwaiChatBotBindInput,
  type FwaiChatBotDeliveryThread,
  type FwaiChatBotDeliveryThreadInput,
  type FwaiChatBotsState,
  type FwaiChatBotUnbindInput,
  ThreadId,
} from "@t3tools/contracts";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SecureRandom from "effect/crypto/SecureRandom";
import type * as Stream from "effect/Stream";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import { readRelayConnection } from "../cloud/config.ts";
import * as CloudManagedEndpointRuntime from "../cloud/ManagedEndpointRuntime.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as LinkStore from "../link/LinkStore.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ChatBotRelay from "./ChatBotRelay.ts";
import * as ChatBotService from "./ChatBotService.ts";
import * as ChatBotStore from "./ChatBotStore.ts";
import * as ChatBotTopicStore from "./ChatBotTopicStore.ts";
import { deliveryThreadIdFor } from "./chatBotLanes.ts";

// fwai: what the owner's clients ask of this environment about group AIs. Adding one
// registers it with the relay under this environment's credential, so only whoever can operate
// this environment puts its threads in a group; members change bots through the relay itself.

export class ChatBotBindings extends Context.Service<
  ChatBotBindings,
  {
    readonly state: Effect.Effect<FwaiChatBotsState>;
    /** Moves whenever `state`'s bots or retired threads change; clients read `state` again. */
    readonly changes: Stream.Stream<number>;
    /** Binds a new or existing thread here to a group; the bot comes back active. */
    readonly bind: (input: FwaiChatBotBindInput) => Effect.Effect<ChatBot, FwaiChatBotBindError>;
    /** Removes the bot from its group; its thread stays, no longer taking group messages. */
    readonly unbind: (
      input: FwaiChatBotUnbindInput,
    ) => Effect.Effect<FwaiChatBotsState, FwaiChatBotBindError>;
    /** Where a request held here ran: its topic's side chat, its own older one, or the AI's thread. */
    readonly deliveryThread: (
      input: FwaiChatBotDeliveryThreadInput,
    ) => Effect.Effect<FwaiChatBotDeliveryThread>;
  }
>()("t3/chatBot/ChatBotBindings") {}

const RELAY_REFUSALS: ReadonlyArray<FwaiChatBotBindErrorReason> = [
  "no_tunnel",
  "name_taken",
  "thread_bound",
  "bot_limit",
  "not_member",
  "not_allowed",
  "external_not_allowed",
  "dissolved",
];

const fail = (reason: FwaiChatBotBindErrorReason) => new FwaiChatBotBindError({ reason });

/**
 * The model a new bot thread starts on: the project's default, else the environment's default
 * when the project allows its provider, else a ready provider's default (or first visible)
 * model. A project override of null hides the environment's default from the first step, so the
 * second looks at it again.
 */
export function chatBotModelSelection(
  settings: ServerSettingsValue,
  project: Parameters<typeof resolveProjectSettings>[2] & { readonly id: ProjectId },
  providers: ReadonlyArray<ServerProvider>,
): ModelSelection | null {
  const projectDefault = resolveProjectSettings(settings, project.id, project).settings
    .defaultModelSelection;
  if (projectDefault !== null) return projectDefault;
  const enabled = (instanceId: ModelSelection["instanceId"]) =>
    resolveProjectProviderInstanceEnabled(settings, project.id, instanceId);
  const global = settings.defaultModelSelection;
  if (global !== null && enabled(global.instanceId)) return global;
  for (const provider of providers) {
    if (!provider.enabled || provider.status !== "ready" || !isProviderAvailable(provider)) {
      continue;
    }
    if (!enabled(provider.instanceId)) continue;
    const hidden = settings.providerModelPreferences?.[provider.instanceId]?.hiddenModels ?? [];
    const visible = provider.models.filter((model) => !hidden.includes(model.slug));
    const model = visible.find((candidate) => candidate.isDefault === true) ?? visible[0];
    if (model !== undefined) return { instanceId: provider.instanceId, model: model.slug };
  }
  return null;
}

/** Threads a group AI was bound to that no live (not removed, not invalid) bot holds now. */
export function retiredChatBotThreadIds(
  bots: ReadonlyArray<Pick<ChatBot, "threadId" | "status">>,
  recorded: ReadonlyArray<string>,
): ReadonlyArray<ThreadId> {
  const live = new Set(
    bots.flatMap((bot) =>
      bot.status === "removed" || bot.status === "invalid" ? [] : [bot.threadId as string],
    ),
  );
  return recorded.filter((threadId) => !live.has(threadId)).map((id) => ThreadId.make(id));
}

/** The relay's refusal code as the client reads it; `not_authorized` means no live link here. */
export const bindRefusal = (code: string): FwaiChatBotBindErrorReason =>
  (RELAY_REFUSALS as ReadonlyArray<string>).includes(code)
    ? (code as FwaiChatBotBindErrorReason)
    : code === "not_authorized"
      ? "relay_unavailable"
      : code === "chat_bot_not_found"
        ? "bot_not_found"
        : "failed";

const make = Effect.gen(function* () {
  const relay = yield* ChatBotRelay.ChatBotRelay;
  const store = yield* ChatBotStore.ChatBotStore;
  const topics = yield* ChatBotTopicStore.ChatBotTopicStore;
  const service = yield* ChatBotService.ChatBotService;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const projects = yield* ProjectService.ProjectService;
  const settings = yield* ServerSettings.ServerSettingsService;
  const providers = yield* ProviderRegistry.ProviderRegistry;
  const endpoints = yield* CloudManagedEndpointRuntime.CloudManagedEndpointRuntime;
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const crypto = yield* SecureRandom.SecureRandom;
  // Absent where linked threads are not wired (unit tests); then no thread is linked.
  const links = yield* Effect.serviceOption(LinkStore.LinkStore);

  const state: Effect.Effect<FwaiChatBotsState> = Effect.gen(function* () {
    const connection = yield* readRelayConnection.pipe(
      Effect.provideService(ServerSecretStore.ServerSecretStore, secrets),
      Effect.orElseSucceed(() => null),
    );
    const connector = yield* endpoints.inspectConnector.pipe(Effect.orElseSucceed(() => null));
    const bots = yield* store.bots;
    return {
      relayLinked: connection !== null,
      tunnel: connection !== null && connector !== null,
      bots: bots.filter((bot) => bot.status !== "removed"),
      retiredThreadIds: retiredChatBotThreadIds(bots, yield* store.botThreadIds),
    };
  }).pipe(Effect.withSpan("ChatBotBindings.state"));

  /** In a link group here, or a member of another environment's: its peers read its replies. */
  const inLinkGroup = Effect.fn("ChatBotBindings.inLinkGroup")(function* (threadId: ThreadId) {
    if (Option.isNone(links)) return false;
    const groups = yield* links.value.listGroups.pipe(Effect.orElseSucceed(() => []));
    if (groups.some((group) => group.members.some((member) => member.threadId === threadId))) {
      return true;
    }
    const remote = yield* links.value.listRemoteMemberships.pipe(Effect.orElseSucceed(() => []));
    return remote.some((membership) => membership.threadId === threadId);
  });

  /**
   * Refuses a thread that cannot serve a group: gone, archived, shared with other accounts (they
   * would read the group through it), a subagent's or delegated task's, or the personal agent's.
   */
  const checkThread = Effect.fn("ChatBotBindings.checkThread")(function* (threadId: ThreadId) {
    const records = yield* threads
      .getThreadRecords(threadId, [])
      .pipe(Effect.orElseSucceed(() => null));
    const thread = records?.thread;
    if (thread === undefined || thread.deletedAt !== null) {
      return yield* fail("thread_not_found");
    }
    const blocker = fwaiChatBotThreadBlocker({
      id: thread.id,
      archived: thread.archivedAt !== null,
      lineage: thread.lineage,
      delegatedFrom: thread.delegatedFrom,
      liveShareCount:
        (thread.shares ?? []).filter((share) => share.status !== "rejected").length +
        (thread.guestShare != null ? 1 : 0),
    });
    if (blocker !== null) return yield* fail(blocker);
    if (yield* inLinkGroup(threadId)) return yield* fail("thread_linked");
  });

  /** A new thread in the project, named after the bot, on the first model that can run there. */
  const createThread = Effect.fn("ChatBotBindings.createThread")(function* (
    input: FwaiChatBotBindInput,
    projectId: Extract<FwaiChatBotBindInput["thread"], { kind: "new" }>["projectId"],
  ) {
    const project = yield* projects.getById(projectId).pipe(
      Effect.mapError(() => fail("failed")),
      Effect.flatMap(
        Option.match({
          onNone: () => Effect.fail(fail("project_not_found")),
          onSome: Effect.succeed,
        }),
      ),
    );
    const serverSettings = yield* settings.getSettings.pipe(Effect.mapError(() => fail("failed")));
    const modelSelection = chatBotModelSelection(
      serverSettings,
      project,
      yield* providers.getProviders,
    );
    if (modelSelection === null) return yield* fail("no_default_model");
    const threadId = ThreadId.make(`chat-bot-${yield* crypto.uuidV4().pipe(Effect.orDie)}`);
    yield* threads
      .dispatch({
        type: "thread.create",
        commandId: CommandId.make(`chat-bot:create:${threadId}`),
        threadId,
        projectId: project.id,
        title: `Group AI · ${input.name}`,
        modelSelection,
        // The owner's own default: "same as the owner" until the bot's ceiling narrows it.
        runtimeMode: serverSettings.defaultRuntimeMode,
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "server",
      })
      .pipe(Effect.mapError(() => fail("failed")));
    return threadId;
  });

  const bind: ChatBotBindings["Service"]["bind"] = Effect.fn("ChatBotBindings.bind")(
    function* (input) {
      let threadId: ThreadId;
      if (input.thread.kind === "existing") {
        yield* checkThread(input.thread.threadId);
        threadId = input.thread.threadId;
      } else {
        threadId = yield* createThread(input, input.thread.projectId);
      }
      // A thread made only for this bot does not outlive a refusal.
      const discardCreated =
        input.thread.kind === "new"
          ? threads
              .dispatch({
                type: "thread.archive",
                commandId: CommandId.make(`chat-bot:discard:${threadId}`),
                threadId,
              })
              .pipe(Effect.ignore)
          : Effect.void;
      const registered = yield* relay.register({
        conversationId: input.conversationId,
        name: input.name,
        threadId,
        ...(input.policy === undefined ? {} : { policy: input.policy }),
        ...(input.instructions === undefined ? {} : { instructions: input.instructions }),
        ...(input.instructionsPublic === undefined
          ? {}
          : { instructionsPublic: input.instructionsPublic }),
      });
      if (registered.type === "unreachable") {
        yield* discardCreated;
        return yield* fail("relay_unavailable");
      }
      if (registered.type === "refused") {
        yield* discardCreated;
        return yield* fail(bindRefusal(registered.code));
      }
      // Picks up the bot (and turns auto-settle off on its thread) before answering.
      yield* service.sync;
      return registered.bot;
    },
  );

  const unbind: ChatBotBindings["Service"]["unbind"] = Effect.fn("ChatBotBindings.unbind")(
    function* (input) {
      const outcome = yield* relay.reportBotStatus(input.botId, "removed");
      if (outcome === "unreachable") return yield* fail("relay_unavailable");
      if (outcome === "closed") return yield* fail("bot_not_found");
      yield* service.sync;
      return yield* state;
    },
  );

  const deliveryThread: ChatBotBindings["Service"]["deliveryThread"] = Effect.fn(
    "ChatBotBindings.deliveryThread",
  )(function* (input) {
    const row = yield* store.get(input.deliveryId);
    if (row === undefined) return { threadId: null };
    const exists = (threadId: ThreadId) =>
      threads.getThreadShell(threadId).pipe(
        Effect.map((shell) => shell !== null && shell.deletedAt === null),
        Effect.orElseSucceed(() => false),
      );
    const topic = yield* topics.ofDelivery(input.deliveryId);
    const candidates = [
      ...(topic === undefined ? [] : [topic.threadId]),
      deliveryThreadIdFor(input.deliveryId),
      ThreadId.make(row.threadId),
    ];
    for (const threadId of candidates) if (yield* exists(threadId)) return { threadId };
    return { threadId: null };
  });

  return ChatBotBindings.of({ state, changes: store.changes, bind, unbind, deliveryThread });
});

export const layer = Layer.effect(ChatBotBindings, make);
