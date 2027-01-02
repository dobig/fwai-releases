import * as Layer from "effect/Layer";

import * as ChatBotAttachmentFiles from "../../chatBot/ChatBotAttachmentFiles.ts";
import * as ChatBotRelay from "../../chatBot/ChatBotRelay.ts";
import * as ChatBotBindings from "../../chatBot/ChatBotBindings.ts";
import * as ChatBotContent from "../../chatBot/ChatBotContent.ts";
import * as ChatBotScheduleHook from "../../chatBot/ChatBotScheduleHook.ts";
import * as ChatBotSchedules from "../../chatBot/ChatBotSchedules.ts";
import * as ChatBotService from "../../chatBot/ChatBotService.ts";
import * as ChatBotGrants from "../../chatBot/ChatBotGrants.ts";
import * as ChatBotStore from "../../chatBot/ChatBotStore.ts";
import * as ChatBotTopicStore from "../../chatBot/ChatBotTopicStore.ts";
import * as ChatBotTopicTriage from "../../chatBot/ChatBotTopicTriage.ts";
import * as FwaiGroupBotShells from "../../chatBot/fwaiGroupBotShells.ts";
import * as LinkRelay from "../../link/LinkRelay.ts";
import * as LinkService from "../../link/LinkService.ts";
import * as LinkStore from "../../link/LinkStore.ts";
import * as LinkTurnContext from "../../link/LinkTurnContext.ts";
import * as AgentTaskApprovals from "../../personalAgent/agentTaskApprovals.ts";
import * as AgentWindowReminder from "../../personalAgent/agentWindowReminder.ts";
import * as PersonalAgentRelay from "../../personalAgent/PersonalAgentRelay.ts";
import * as PersonalAgentRuntimePolicy from "../../personalAgent/PersonalAgentRuntimePolicy.ts";
import * as PersonalAgentScope from "../../personalAgent/PersonalAgentScope.ts";
import * as PersonalAgentService from "../../personalAgent/PersonalAgentService.ts";
import * as PersonalAgentStore from "../../personalAgent/PersonalAgentStore.ts";
import * as PersonalAgentWorkspace from "../../personalAgent/PersonalAgentWorkspace.ts";
import * as DelegatedWorktreeReclaim from "../../fwai/delegatedWorktreeReclaim.ts";
import * as LinkChannelPort from "../../fwai/relayMessages/link/LinkChannelPort.ts";
import * as FwaiClientActions from "../../fwai/clientActions/FwaiClientActions.ts";
import * as WebhookEmptyRunRetry from "../../fwai/webhookEmptyRunRetry.ts";
import * as FwaiConfirmCards from "../../fwai/confirmCards/FwaiConfirmCards.ts";
import * as FwaiDesktopCalls from "../../fwai/desktop/FwaiDesktopCalls.ts";
import * as LocalExecHub from "../../fwai/localExec/LocalExecHub.ts";
import * as FwaiNotificationCenter from "../../fwai/notifications/FwaiNotificationCenter.ts";
import * as FwaiPluginBridgeService from "../../fwai/plugins/FwaiPluginBridgeService.ts";
import * as FwaiPluginService from "../../fwai/plugins/FwaiPluginService.ts";
import * as FwaiPluginThreads from "../../fwai/plugins/FwaiPluginThreads.ts";
import * as PluginToolRunner from "../../fwai/plugins/tools/PluginToolRunner.ts";
import * as FwaiClientPreferences from "../../fwai/clientPreferences/FwaiClientPreferences.ts";
import * as LocalExecService from "../../fwai/localExec/LocalExecService.ts";
import * as FwaiSyncBarrier from "../../fwai/sync/FwaiSyncBarrier.ts";
import * as FwaiSyncManageHub from "../../fwai/sync/FwaiSyncManageHub.ts";
import * as FwaiSyncTurnContext from "../../fwai/sync/FwaiSyncTurnContext.ts";
import * as FwaiSyncSnapshots from "../../fwai/sync/FwaiSyncSnapshots.ts";
import * as FwaiSyncSettle from "../../fwai/sync/FwaiSyncSettle.ts";
import * as ThreadCopy from "../../fwai/threadCopy/ThreadCopy.ts";
import * as LayoutCommandApprovals from "../../mcp/fwai/threadProjectTools/layoutCommandApprovals.ts";
import * as ThreadAccessPolicy from "../../threadShare/ThreadAccessPolicy.ts";
import * as ThreadShareService from "../../threadShare/ThreadShareService.ts";
import * as ProjectionStore from "../ProjectionStore.ts";
import * as ProjectStore from "../ProjectStore.ts";
import type * as RuntimePolicy from "../RuntimePolicy.ts";

/** The personal agent thread's turns are held read-only on top of the project policy (#22). */
export const personalAgentPolicy = <E, R>(
  projectPolicy: Layer.Layer<RuntimePolicy.RuntimePolicyV2, E, R>,
) =>
  PersonalAgentRuntimePolicy.layer.pipe(
    Layer.provide(projectPolicy),
    Layer.provide(PersonalAgentStore.layer),
    Layer.provide(
      PersonalAgentScope.layer.pipe(
        Layer.provide(Layer.merge(ProjectStore.layer, ChatBotContent.layer)),
      ),
    ),
  );

/**
 * Linked threads, thread shares, the personal agent and group chat bots, built over the
 * orchestration layers runtimeLayer.ts already has.
 */
export const make = <
  OA,
  OE,
  OR,
  EA,
  EE,
  ER,
  SA,
  SE,
  SR,
  MA,
  ME,
  MR,
  TA,
  TE,
  TR,
  QA,
  QE,
  QR,
  IA,
  IE,
  IR,
  LA,
  LE,
  LR,
>(layers: {
  readonly orchestrator: Layer.Layer<OA, OE, OR>;
  readonly eventSink: Layer.Layer<EA, EE, ER>;
  readonly stores: Layer.Layer<SA, SE, SR>;
  readonly managedProjectFolders: Layer.Layer<MA, ME, MR>;
  readonly threadManagement: Layer.Layer<TA, TE, TR>;
  readonly scheduledTasks: Layer.Layer<QA, QE, QR>;
  readonly threadImport: Layer.Layer<IA, IE, IR>;
  readonly threadLaunch: Layer.Layer<LA, LE, LR>;
}) => {
  const linkService = LinkService.layer.pipe(
    // The same layer reference as RunExecutionService's, so both share one binding.
    Layer.provideMerge(LinkTurnContext.layer),
    // The same reference as the message channel's, so it delivers to what LinkService binds.
    Layer.provideMerge(LinkChannelPort.layerInbound),
    Layer.provide(
      Layer.mergeAll(
        layers.orchestrator,
        layers.eventSink,
        layers.stores,
        LinkStore.layer,
        ChatBotStore.layer,
      ),
    ),
  );

  // The bound group AIs, so a thread a group chat runs in is never shared.
  const threadShare = ThreadShareService.layer.pipe(
    Layer.provide(Layer.merge(layers.orchestrator, ChatBotStore.layer)),
  );

  const personalAgent = Layer.provideMerge(
    PersonalAgentService.layerWatchers,
    PersonalAgentService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          layers.orchestrator,
          threadShare,
          PersonalAgentStore.layer,
          PersonalAgentRelay.layer,
          PersonalAgentScope.layer.pipe(
            Layer.provide(Layer.merge(ProjectStore.layer, ChatBotContent.layer)),
          ),
          PersonalAgentWorkspace.layer.pipe(
            Layer.provide(Layer.merge(layers.managedProjectFolders, ProjectStore.layer)),
          ),
        ),
      ),
    ),
    // The same cards the clients follow: a colleague's work asks its owner through one.
  ).pipe(Layer.provide(Layer.merge(layers.eventSink, FwaiConfirmCards.layer)));

  // What each group AI may do here: its synced grant within this environment's cap.
  const chatBotGrants = ChatBotGrants.layer.pipe(Layer.provide(ChatBotStore.layer));

  // Group chat bots: the service, its watchers and the store, over thread management. The
  // schedule hook is the same layer ScheduledTaskService gets in runtimeLayer.ts, so one instance.
  // Bindings answer the owner's clients from the same store and relay client as the service.
  const chatBotDeps = Layer.mergeAll(
    layers.threadManagement,
    ChatBotStore.layer,
    ChatBotTopicStore.layer,
    ChatBotRelay.layer,
    ChatBotScheduleHook.layer,
    ChatBotAttachmentFiles.layer,
    chatBotGrants,
  );
  // The schedules register with the hook before the watchers' first sync, which they follow.
  const chatBotCore = Layer.provideMerge(
    ChatBotSchedules.layer.pipe(Layer.provide(Layer.merge(chatBotDeps, layers.scheduledTasks))),
    // Topic triage runs on the text generation model the server already has.
    ChatBotService.layer.pipe(Layer.provide(Layer.merge(chatBotDeps, ChatBotTopicTriage.layer))),
  );
  const chatBots = Layer.provideMerge(
    Layer.mergeAll(
      ChatBotService.layerWatchers,
      ChatBotBindings.layer.pipe(Layer.provide(Layer.merge(chatBotDeps, LinkStore.layer))),
      // Each bound thread's shell says it is a group AI's, so lists file it from the shell.
      FwaiGroupBotShells.layer.pipe(Layer.provide(Layer.merge(layers.orchestrator, chatBotDeps))),
    ),
    chatBotCore,
  ).pipe(Layer.provide(Layer.merge(layers.eventSink, FwaiConfirmCards.layer)));

  // Cloud sync's turn barrier: one barrier for the WS handlers and the turn context.
  // Cloud history snapshots before the turn, through the turn context's hook.
  const cloudSync = Layer.provideMerge(
    FwaiSyncTurnContext.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          layers.orchestrator,
          LinkTurnContext.layer,
          FwaiSyncSnapshots.layerTurnHooks,
        ),
      ),
    ),
    Layer.provideMerge(
      Layer.merge(FwaiSyncSnapshots.layer, FwaiSyncSettle.layer),
      FwaiSyncBarrier.layer,
    ),
  );

  // `run_on_local`, its cards and approvals, and its note in each turn. The hub holds the local
  // servers' channels: the WS handlers serve it, and the service sends commands through it.
  const localExec = LocalExecService.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        layers.orchestrator,
        LinkTurnContext.layer,
        ProjectStore.layer,
        // The same barrier as cloud sync's turns: layers are shared by reference.
        FwaiSyncBarrier.layer,
      ),
    ),
    Layer.provideMerge(LocalExecHub.layer),
  );

  return {
    linkService,
    production: Layer.mergeAll(
      linkService.pipe(Layer.provide(LinkRelay.layer)),
      threadShare,
      personalAgent,
      chatBots,
      cloudSync,
      localExec,
      // The notification center every computer reports to, in a cloud environment.
      FwaiNotificationCenter.layer,
      // Installed plugins, the bridge their frames call and the runner of their tools; one plugin
      // service for all three.
      Layer.provideMerge(
        Layer.merge(
          FwaiPluginBridgeService.layer.pipe(
            Layer.provide(
              FwaiPluginThreads.layer.pipe(
                Layer.provide(Layer.merge(layers.threadManagement, layers.threadLaunch)),
              ),
            ),
          ),
          PluginToolRunner.layer,
        ),
        FwaiPluginService.layer,
      ),
      // Calls into the desktop app on this computer, for its MCP tools.
      FwaiDesktopCalls.layer,
      // The client whose message started a run, doing what only a client can for its tools.
      FwaiClientActions.layer,
      // Tool calls held for the owner's approval; the same instance the chat bots follow.
      FwaiConfirmCards.layer,
      // The computers' channels an agent here drives their sync through.
      FwaiSyncManageHub.layer,
      // Preferences pushed to clients and what they report back.
      FwaiClientPreferences.layer,
      // The bound group AIs, for the per-call guest link check in FwaiCallAuthorization, and the
      // threads holding group chat content, for the MCP gate on collaborators' runs.
      ChatBotStore.layer,
      ChatBotContent.layer,
      // The group gate reads each call's permissions from it.
      chatBotGrants,
      ThreadAccessPolicy.layer.pipe(
        Layer.provide(Layer.merge(ProjectionStore.layer, ProjectStore.layer)),
      ),
      // Copying a thread to another environment of the same account.
      ThreadCopy.layer.pipe(
        Layer.provide(Layer.merge(layers.threadManagement, layers.threadImport)),
      ),
      // The owner's full-access agents approve layout commands (server.ts gives the client RPC
      // the same layer).
      LayoutCommandApprovals.layerStore,
      // A long reply in the personal agent's window is reminded to hand its work to a task.
      AgentWindowReminder.layerWatcher.pipe(Layer.provide(layers.orchestrator)),
      // A permission request of that window's tasks wakes it to decide.
      AgentTaskApprovals.layerWatcher.pipe(
        Layer.provide(
          Layer.mergeAll(
            layers.orchestrator,
            ProjectionStore.layer,
            PersonalAgentStore.layer,
            personalAgent,
          ),
        ),
      ),
      // A delegated task's own worktree goes once its result reached the parent.
      Layer.provideMerge(
        DelegatedWorktreeReclaim.layerWatcher,
        DelegatedWorktreeReclaim.layer,
      ).pipe(Layer.provide(Layer.merge(layers.orchestrator, ProjectStore.layer))),
      // A webhook run that ends without doing anything is sent again once, then failed.
      WebhookEmptyRunRetry.layerWatcher.pipe(
        Layer.provide(
          Layer.mergeAll(
            layers.orchestrator,
            layers.threadManagement,
            ProjectionStore.layer,
            ChatBotScheduleHook.layer,
          ),
        ),
      ),
    ),
  };
};
