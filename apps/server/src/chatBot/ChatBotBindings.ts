import {
  type ChatBot,
  chatBotGrantClampedTo,
  chatBotPresetGrant,
  chatBotTopicRuntimeMode,
  FWAI_PERMISSION_IDS,
  type FwaiPermissionId,
  isRuntimeModeAbove,
  type RuntimeMode,
  fwaiChatBotThreadBlocker,
  normalizeChatBotMachineCeiling,
  CommandId,
  type FwaiChatBotBindErrorReason,
  FwaiChatBotBindError,
  type FwaiChatBotBindInput,
  type FwaiChatBotDeliveryThread,
  type FwaiChatBotDeliveryThreadInput,
  type FwaiChatBotMachineCeilingState,
  type FwaiChatBotSetMachineCeilingInput,
  type FwaiChatBotsState,
  type FwaiChatBotUnbindInput,
  ThreadId,
} from "@t3tools/contracts";
import { chatBotModelRefusal, chatBotModelSelection } from "@t3tools/shared/fwaiChatBotModel";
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
import * as ChatBotGrants from "./ChatBotGrants.ts";
import * as ChatBotRelay from "./ChatBotRelay.ts";
import * as ChatBotService from "./ChatBotService.ts";
import * as ChatBotStore from "./ChatBotStore.ts";
import * as ChatBotTopicStore from "./ChatBotTopicStore.ts";
import type { SessionPermissions } from "./chatBotRunPolicy.ts";
import { deliveryThreadIdFor } from "./chatBotLanes.ts";
import {
  deliveryAnswerRuns,
  deliveryReplyMessageId,
  deliveryRequestMessageId,
} from "./chatBotReplyTarget.ts";

export { chatBotModelSelection };

// fwai: what the owner's clients ask of this environment about group AIs. Adding one
// registers it with the relay under this environment's credential, so only whoever can operate
// this environment puts its threads in a group; members change bots through the relay itself.

export class ChatBotBindings extends Context.Service<
  ChatBotBindings,
  {
    readonly state: Effect.Effect<FwaiChatBotsState>;
    /** Moves whenever `state`'s bots or retired threads change; clients read `state` again. */
    readonly changes: Stream.Stream<number>;
    /**
     * Binds a new or existing thread here to a group; the bot comes back active. A thread already
     * an AI in other groups joins this one too, with its own grant there. The machine ceiling grows
     * by what the owner confirmed adding to it (`machineCeilingAdd`).
     */
    readonly bind: (input: FwaiChatBotBindInput) => Effect.Effect<ChatBot, FwaiChatBotBindError>;
    /** Removes the bot from its group; its thread stays, no longer taking group messages. */
    readonly unbind: (
      input: FwaiChatBotUnbindInput,
    ) => Effect.Effect<FwaiChatBotsState, FwaiChatBotBindError>;
    /**
     * The owner sets the most of this environment any group AI here may hold; narrowing what a
     * bot's sessions start with stops its running requests (the permissions design §5).
     */
    readonly setMachineCeiling: (
      input: FwaiChatBotSetMachineCeilingInput,
    ) => Effect.Effect<FwaiChatBotMachineCeilingState, FwaiChatBotBindError>;
    /**
     * `fwai_chat_add_bot`: the group AI of an open request, holding `chat.bots.add`, adds another
     * thread here to its group. The bot it adds is granted what was asked within what the adder
     * holds now, group side and machine side, in 普通, in no mode above the adder's, the calling
     * run's or the thread's own; the relay checks it again and tells the group which AI added it.
     */
    readonly addByBot: (
      input: AddByBotInput,
    ) => Effect.Effect<AddByBotResult, ChatBotService.ChatBotToolError>;
    /**
     * Where a request held here ran: its topic's side chat, its own older one, or the AI's thread;
     * and which of its messages there the group message is.
     */
    readonly deliveryThread: (
      input: FwaiChatBotDeliveryThreadInput,
    ) => Effect.Effect<FwaiChatBotDeliveryThread>;
  }
>()("t3/chatBot/ChatBotBindings") {}

export interface AddByBotInput {
  /** The request whose own run calls; a delegated task's has none. */
  readonly botDeliveryId: string | undefined;
  readonly subagent: boolean;
  readonly threadId: ThreadId;
  readonly name: string;
  /** The mode the calling run works in now (`fwaiRun.groupChat.runtimeMode`). */
  readonly callerRuntimeMode: RuntimeMode | undefined;
  /** What to grant it, by permission id; the default (普通) preset's when absent. */
  readonly permissions?: ReadonlyArray<string> | undefined;
}

export interface AddByBotResult {
  readonly bot: { readonly id: string; readonly name: string };
  readonly permissions: ReadonlyArray<FwaiPermissionId>;
  /** Asked for but not granted: the adder does not hold them, or no such permission exists. */
  readonly notGranted: ReadonlyArray<string>;
  readonly runtimeMode: RuntimeMode;
}

const RELAY_REFUSALS: ReadonlyArray<FwaiChatBotBindErrorReason> = [
  "no_tunnel",
  "name_taken",
  "thread_bound",
  "bot_limit",
  "not_member",
  "not_allowed",
  "external_not_allowed",
  "dissolved",
  "not_grantable",
  "unconfirmed_high_risk",
];

const fail = (reason: FwaiChatBotBindErrorReason) => new FwaiChatBotBindError({ reason });

/** The lowest of `mode` and the limits that are set. */
const narrowestMode = (
  mode: RuntimeMode,
  limits: ReadonlyArray<RuntimeMode | undefined>,
): RuntimeMode =>
  limits.reduce<RuntimeMode>(
    (lowest, limit) => (limit !== undefined && isRuntimeModeAbove(lowest, limit) ? limit : lowest),
    mode,
  );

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
  const grants = yield* ChatBotGrants.ChatBotGrants;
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
      modelPick: true,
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
    return { runtimeMode: thread.runtimeMode };
  });

  /**
   * A new thread in the project, named after the bot, on the owner's model when it can run there
   * (else refused), or on the first model that can.
   */
  const createThread = Effect.fn("ChatBotBindings.createThread")(function* (
    input: FwaiChatBotBindInput,
    thread: Extract<FwaiChatBotBindInput["thread"], { kind: "new" }>,
  ) {
    const projectId = thread.projectId;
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
    const available = yield* providers.getProviders;
    const chosen = thread.modelSelection;
    if (chosen !== undefined) {
      const refused = chatBotModelRefusal(serverSettings, project.id, available, chosen.instanceId);
      if (refused !== null) return yield* fail(refused);
    }
    const modelSelection = chosen ?? chatBotModelSelection(serverSettings, project, available);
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

  /**
   * Writes the machine ceiling, which every group AI here shares: requests of the bots whose
   * sessions it narrows stop.
   */
  const changeCeiling = Effect.fn("ChatBotBindings.changeCeiling")(function* <A, E>(
    write: Effect.Effect<A, E>,
  ) {
    const live = (yield* store.bots).filter(
      (bot) => bot.status !== "removed" && bot.status !== "invalid",
    );
    const before: Array<readonly [string, SessionPermissions | undefined]> = [];
    for (const bot of live) before.push([bot.id, yield* service.sessionPermissions(bot.id)]);
    const written = yield* write;
    for (const [botId, session] of before) yield* service.permissionsChanged(botId, session);
    return written;
  });

  const bind: ChatBotBindings["Service"]["bind"] = Effect.fn("ChatBotBindings.bind")(
    function* (input) {
      // Checked before registering; added before the first sync reads the bot, so its first
      // request already runs within it.
      const add =
        input.machineCeilingAdd === undefined
          ? undefined
          : normalizeChatBotMachineCeiling(input.machineCeilingAdd);
      if (add !== undefined) {
        const refused = yield* grants.addRefusal(add, input.confirmHighRisk);
        if (refused !== null) return yield* fail(refused);
      }
      let threadId: ThreadId;
      if (input.thread.kind === "existing") {
        yield* checkThread(input.thread.threadId);
        threadId = input.thread.threadId;
      } else {
        threadId = yield* createThread(input, input.thread);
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
        ...(input.grant === undefined ? {} : { grant: input.grant }),
        ...(input.confirmHighRisk === undefined ? {} : { confirmHighRisk: input.confirmHighRisk }),
      });
      if (registered.type === "unreachable") {
        yield* discardCreated;
        return yield* fail("relay_unavailable");
      }
      if (registered.type === "refused") {
        yield* discardCreated;
        return yield* fail(bindRefusal(registered.code));
      }
      if (add !== undefined) {
        yield* (
          grants
            .setCeiling({
              ceiling: add,
              add: true,
              ...(input.confirmHighRisk === undefined
                ? {}
                : { confirmHighRisk: input.confirmHighRisk }),
            })
            // The bot is in the group already: what the ceiling missed stays marked outside it.
            .pipe(Effect.ignore)
        );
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

  const addByBot: ChatBotBindings["Service"]["addByBot"] = Effect.fn("ChatBotBindings.addByBot")(
    function* (input) {
      const refuse = (code: ChatBotService.ChatBotToolError["code"], message: string) =>
        new ChatBotService.ChatBotToolError({ code, message });
      const closed = () => refuse("delivery_closed", "This group chat request is no longer open.");
      if (input.subagent || input.botDeliveryId === undefined) {
        return yield* refuse(
          "not_group_chat_run",
          "Only the group chat request's own run can add an AI to its group; a delegated task cannot.",
        );
      }
      const deliveryId = input.botDeliveryId;
      // The grants, groups and caps judged below are the relay's latest.
      yield* service.sync;
      const row = yield* store.get(deliveryId);
      if (
        row === undefined ||
        !ChatBotStore.OPEN_STATES.includes(row.state) ||
        !(yield* service.isDeliveryActive(deliveryId))
      ) {
        return yield* closed();
      }
      const held = yield* grants.effective(row.botId);
      // Granted for this request only counts to add; the added AI's grant stays within `held`.
      const addOnce = row.envelope.continuation?.grantedOnce.includes("chat.bots.add") === true;
      if (held === undefined || (!held.chat.has("chat.bots.add") && !addOnce)) {
        return yield* refuse(
          "not_permitted",
          "This AI may not add AIs to its group here (chat.bots.add); its owner can grant it.",
        );
      }
      const bound = yield* threads
        .getThreadRecords(ThreadId.make(held.bot.threadId), [])
        .pipe(Effect.orElseSucceed(() => null));
      if (bound === null || bound.thread.deletedAt !== null || bound.thread.archivedAt !== null) {
        return yield* closed();
      }
      const target = yield* checkThread(input.threadId).pipe(
        Effect.mapError((error) =>
          refuse("add_refused", `That thread cannot be added to the group (${error.reason}).`),
        ),
      );
      // An organization's policy caps every run here.
      const managed = settings.managedPolicy?.limits?.maxRuntimeMode;
      const runtimeMode = narrowestMode(
        chatBotTopicRuntimeMode(held.runtimeMode, bound.thread.runtimeMode),
        [target.runtimeMode, managed, input.callerRuntimeMode],
      );
      const standard = chatBotPresetGrant("standard");
      const asked = input.permissions ?? [...standard.chat, ...standard.fwai];
      const known = asked.filter((id): id is FwaiPermissionId =>
        (FWAI_PERMISSION_IDS as ReadonlyArray<string>).includes(id),
      );
      // What the adder holds is within the ceiling already, which binds the added AI too.
      const grant = chatBotGrantClampedTo(known, { chat: held.chat, fwai: held.fwai, runtimeMode });
      const registered = yield* relay.addByBot(deliveryId, {
        name: input.name,
        threadId: input.threadId,
        grant,
      });
      if (registered.type === "unreachable") {
        return yield* refuse("relay_unavailable", "fwai Connect cannot be reached right now.");
      }
      if (registered.type === "refused") {
        switch (registered.code) {
          case "not_permitted":
            return yield* refuse(
              "not_permitted",
              "This AI may not add that AI, or grant it that, here: it may grant only what it holds itself.",
            );
          case "delivery_closed":
          case "bot_inactive":
            return yield* closed();
          case "add_limit":
            return yield* refuse(
              "add_refused",
              "This request has added as many AIs to the group as one request may.",
            );
          default:
            return yield* refuse(
              "add_refused",
              `The group did not take the AI (${bindRefusal(registered.code)}).`,
            );
        }
      }
      yield* service.sync;
      const permissions: ReadonlyArray<FwaiPermissionId> = [...grant.chat, ...grant.fwai];
      return {
        bot: { id: registered.bot.id, name: registered.bot.name },
        permissions,
        notGranted: asked.filter((id) => !(permissions as ReadonlyArray<string>).includes(id)),
        runtimeMode,
      };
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
    for (const threadId of candidates) {
      if (yield* exists(threadId)) return { threadId, ...(yield* replyTarget(threadId, input)) };
    }
    return { threadId: null };
  });

  /** Where in `threadId` the group message is: its answer, else the request itself. */
  const replyTarget = Effect.fn("ChatBotBindings.replyTarget")(function* (
    threadId: ThreadId,
    input: FwaiChatBotDeliveryThreadInput,
  ) {
    const { runs } = yield* threads
      .getThreadRecords(threadId, ["runs"])
      .pipe(Effect.orElseSucceed(() => ({ runs: [] as const })));
    const runIds = deliveryAnswerRuns(runs, input.deliveryId).map((run) => run.id);
    if (runIds.length > 0) {
      const records = yield* threads
        .getThreadRecords(threadId, ["messages", "turnItems"], {
          messageRoles: ["assistant"],
          messageRunIds: runIds,
          turnItemRunIds: runIds,
          turnItemTypes: ["assistant_message"],
        })
        .pipe(Effect.orElseSucceed(() => undefined));
      const replyMessageId =
        records === undefined
          ? undefined
          : deliveryReplyMessageId({ ...records, runs }, input.deliveryId, input.sentAt);
      if (replyMessageId !== undefined) return { replyMessageId };
    }
    const requestMessageId = deliveryRequestMessageId(input.deliveryId);
    const { messages } = yield* threads
      .getThreadRecords(threadId, ["messages"], { messageIds: [requestMessageId] })
      .pipe(Effect.orElseSucceed(() => ({ messages: [] as const })));
    return messages.some((message) => message.id === requestMessageId) ? { requestMessageId } : {};
  });

  // Adding never narrows anything, so no request needs stopping.
  const setMachineCeiling: ChatBotBindings["Service"]["setMachineCeiling"] = (input) =>
    input.add === true ? grants.setCeiling(input) : changeCeiling(grants.setCeiling(input));

  return ChatBotBindings.of({
    state,
    changes: store.changes,
    bind,
    unbind,
    setMachineCeiling,
    addByBot,
    deliveryThread,
  });
});

export const layer = Layer.effect(ChatBotBindings, make);
