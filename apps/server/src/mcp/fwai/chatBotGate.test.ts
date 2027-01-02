import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as LinkService from "../../link/LinkService.ts";
import { JobService } from "../../personalAgent/jobs/JobService.ts";
import * as PersonalAgentService from "../../personalAgent/PersonalAgentService.ts";
import * as ChatBotService from "../../chatBot/ChatBotService.ts"; // fwai:
import * as FwaiConfirmCards from "../../fwai/confirmCards/FwaiConfirmCards.ts";
import * as ChatBotGrantsTestkit from "../../chatBot/ChatBotGrants.testkit.ts";
import * as ChatBotStore from "../../chatBot/ChatBotStore.ts";
import { heldDelivery } from "../../chatBot/ChatBotStore.testkit.ts";
import { ChatBotToolkit } from "../toolkits/chatBot/tools.ts"; // fwai:
import * as FwaiClientActions from "../../fwai/clientActions/FwaiClientActions.ts";
import * as FwaiDesktopCalls from "../../fwai/desktop/FwaiDesktopCalls.ts";
import * as FwaiClientPreferences from "../../fwai/clientPreferences/FwaiClientPreferences.ts";
import * as LocalExecService from "../../fwai/localExec/LocalExecService.ts";
import * as LocalExecHub from "../../fwai/localExec/LocalExecHub.ts";
import * as FwaiLocalDevice from "../../fwai/localDevice/FwaiLocalDevice.ts";
import * as Keybindings from "../../keybindings.ts";
import * as ThreadShareService from "../../threadShare/ThreadShareService.ts";
import * as VaultService from "../../vault/VaultService.ts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as McpProviderSessionsLive from "@t3tools/provider-core/server/McpProviderSessions";
import {
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  type RuntimeMode,
  ThreadId,
} from "@t3tools/contracts";
import * as ThreadViewers from "../../orchestration-v2/ThreadViewers.ts";
import { agentMcpToolName, FWAI_RUN_ON_LOCAL_TOOL } from "@t3tools/shared/fwaiMcpNames";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as HandoffTestkit from "../../../testkit/fwai/FwaiMcpToolkitSupport.ts";
import { COLLABORATOR_TOOL_REFUSAL } from "./collaboratorGate.ts";
import { McpSchema, McpServer } from "effect/ai";
import * as FwaiToolRegistration from "./toolRegistration.ts";
import * as GroupChatListing from "./groupChatListing.ts";
import * as GroupChatGate from "./groupChatGate.ts";
import { BOT_HIDDEN_TOOLS } from "./permissions/botNever.ts";
import { NEVER_FOR_BOTS } from "../../../testkit/fwai/FwaiBotNever.ts";
import { rememberDeliveryTab } from "../../chatBot/chatBotDeliveryTabs.ts";
import { FWAI_SYNC_WORKSPACE_ROOT_ENV } from "../../fwai/sync/FwaiSyncSnapshots.ts";
import type { FwaiCallerRun } from "./chatBotCaller.ts";

import { AssetSigner } from "../../assets/AssetSigner.ts";
import { ServerSecretStore } from "../../auth/ServerSecretStore.ts";
import { ServerConfig } from "../../config.ts";
import { DeviceService } from "../../device/DeviceService.ts";
import { ServerEnvironment } from "../../environment/ServerEnvironment.ts";
import { GitManager } from "../../git/GitManager.ts";
import { GitWorkflowService } from "../../git/GitWorkflowService.ts";
import { HostResources } from "../../resourceTelemetry/HostResources.ts";
import { TaskFolders } from "../../workspace/TaskFolders.ts";
import { WorkspaceFolders } from "../../workspace/WorkspaceFolders.ts";
import { McpSignIn } from "../../mcpApps/McpSignIn.ts";
import * as McpHttpServer from "../../mcp/McpHttpServer.ts";
import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import { PreviewAutomationBroker } from "../../mcp/PreviewAutomationBroker.ts";
import { OrchestratorV2 } from "../../orchestration-v2/Orchestrator.ts";
import { ProviderAdapterRegistryV2 } from "../../orchestration-v2/ProviderAdapterRegistry.ts";
import { ThreadIssueService } from "../../orchestration-v2/ThreadIssueService.ts";
import { ThreadLaunchService } from "../../orchestration-v2/ThreadLaunchService.ts";
import { ThreadImportService } from "../../orchestration-v2/ThreadImportService.ts";
import { ThreadManagementService } from "../../orchestration-v2/ThreadManagementService.ts";
import { ThreadSearch } from "../../orchestration-v2/ThreadSearch.ts";
import { PeerForwarding } from "../../peer/PeerForwarding.ts";
import { PeerLinkRequests } from "../../peer/PeerLinkRequests.ts";
import { PeerLinks } from "../../peer/PeerLinks.ts";
import { RemoteDelegation } from "../../peer/RemoteDelegation.ts";
import { PreviewManager } from "../../preview/Manager.ts";
import { Workflows } from "../../workflows/Workflows.ts";
import { PreviewBrowser } from "../../preview/PreviewBrowser.ts";
import { ManagedProjectFolders } from "../../project/ManagedProjectFolders.ts";
import { ProjectCloneTracker } from "../../project/ProjectCloneTracker.ts";
import { ProjectService } from "../../project/ProjectService.ts";
import { ProjectSetupScriptRunner } from "../../project/ProjectSetupScriptRunner.ts";
import { IssueService } from "../../issue/IssueService.ts";
import { PullRequestReviewGuideService } from "../../pullRequest/PullRequestReviewGuideService.ts";
import { PullRequestService } from "../../pullRequest/PullRequestService.ts";
import { ScheduledTaskService } from "../../scheduledTasks/ScheduledTaskService.ts";
import { SecretRequests } from "../../secrets/SecretRequests.ts";
import { FeedbackStore } from "../../feedback/FeedbackStore.ts";
import { ServerSettingsService } from "../../serverSettings.ts";
import { SourceControlRepositoryService } from "../../sourceControl/SourceControlRepositoryService.ts";
import { GitVcsDriver } from "../../vcs/GitVcsDriver.ts";
import { VcsStatusBroadcaster } from "../../vcs/VcsStatusBroadcaster.ts";
import { DocumentText } from "../../provider/DocumentText.ts";
import { EnvironmentThemeService } from "../../environmentTheme.ts";
import { ProviderRegistry } from "../../provider/ProviderRegistry.ts";

// What a run a group chat started may see and call, measured on every real tool.
// Registration only stores tool definitions, so the handlers' services are never called.
/** What `fwai_chat_resolve` handed the chat bot service, in order. */
const resolveCalls: Array<ChatBotService.ResolveInput> = [];

const toolHandlerServices = Layer.mergeAll(
  Layer.mock(AssetSigner)({}),
  Layer.mock(DeviceService)({}),
  Layer.mock(DocumentText)({}),
  Layer.mock(EnvironmentThemeService)({}),
  Layer.mock(GitVcsDriver)({}),
  Layer.mock(GitWorkflowService)({}),
  Layer.mock(HostResources)({}),
  Layer.mock(TaskFolders)({}),
  Layer.mock(WorkspaceFolders)({}),
  Layer.mock(McpSignIn)({}),
  Layer.mock(IssueService)({}),
  Layer.mock(ManagedProjectFolders)({ namedProjectsRoot: "" }),
  // Real: the gate reads the owner's answers where the provider adapters leave them.
  McpProviderSessionsLive.layer,
  ThreadViewers.layer,
  Layer.mock(OrchestratorV2)({}),
  Layer.mock(PeerForwarding)({}),
  Layer.mock(PeerLinkRequests)({}),
  Layer.mock(PeerLinks)({}),
  Layer.mock(PreviewAutomationBroker)({}),
  Layer.mock(PreviewBrowser)({}),
  Layer.mock(PreviewManager)({}),
  Layer.mock(Workflows)({}),
  Layer.mock(ProjectCloneTracker)({}),
  Layer.mock(ProjectService)({}),
  Layer.mock(ProjectSetupScriptRunner)({}),
  Layer.mock(ProviderAdapterRegistryV2)({}),
  Layer.mock(ProviderRegistry)({}),
  Layer.mock(PullRequestReviewGuideService)({}),
  Layer.mock(PullRequestService)({}),
  Layer.mock(GitManager)({}),
  Layer.mock(RemoteDelegation)({}),
  Layer.mock(ScheduledTaskService)({}),
  Layer.mock(SecretRequests)({}),
  // fwai: services the fwai tools declare.
  Layer.mock(VaultService.VaultService)({}),
  Layer.mock(ThreadShareService.ThreadShareService)({}),
  Layer.mock(LinkService.LinkService)({}),
  Layer.mock(PersonalAgentService.PersonalAgentService)({ isRequestThread: () => false }),
  Layer.mock(JobService)({ isJobThread: () => false, isOwner: () => false }),
  Layer.mock(ChatBotService.ChatBotService)({
    resolve: (input) =>
      Effect.sync(() => {
        resolveCalls.push(input);
        return { resolved: [...input.seqs].toSorted((a, b) => a - b) };
      }),
  }), // fwai:
  // A 开发 bot: what it does not hold waits for its owner, as calls off the group list did.
  ChatBotGrantsTestkit.grantsLayer("developer"),
  Layer.mock(ChatBotStore.ChatBotStore)({
    get: (deliveryId) => Effect.succeed(heldDelivery(deliveryId, "thread-bot", false)),
    bots: Effect.succeed([]),
  }),
  Layer.mock(LocalExecService.LocalExecService)({}),
  Layer.mock(LocalExecHub.LocalExecHub)({}),
  Layer.mock(FwaiLocalDevice.FwaiLocalDevice)({ deviceId: null }),
  Layer.mock(FwaiDesktopCalls.FwaiDesktopCalls)({}),
  Layer.mock(FwaiClientActions.FwaiClientActions)({}),
  HandoffTestkit.layerConnectUnused,
  Layer.mock(Keybindings.Keybindings)({}),
  Layer.mock(FwaiClientPreferences.FwaiClientPreferences)({}),
  Layer.mock(FeedbackStore)({}),
  NodeSqliteClient.layer({ filename: ":memory:" }),
  ServerConfig.layerTest(process.cwd(), { prefix: "t3-agent-context-budget-" }),
  Layer.mock(ServerEnvironment)({}),
  Layer.mock(ServerSecretStore)({}),
  Layer.mock(ServerSettingsService)({}),
  Layer.mock(SourceControlRepositoryService)({}),
  Layer.mock(ThreadIssueService)({}),
  Layer.mock(ThreadLaunchService)({}),
  Layer.mock(ThreadImportService)({}),
  HandoffTestkit.layerUnused,
  HandoffTestkit.layerSync,
  HandoffTestkit.layerThreadProjectToolsUnused,
  HandoffTestkit.layerPrivacyConsentUnused,
  HandoffTestkit.layerVaultAndCredentialsUnused,
  Layer.mock(ThreadManagementService)({}),
  Layer.mock(ThreadSearch)({}),
  Layer.mock(VcsStatusBroadcaster)({}),
  HandoffTestkit.layerProviderToolServicesWithInstances,
).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

const layerTools = McpHttpServer.layerTools.pipe(
  Layer.merge(McpHttpServer.layerToolSearch),
  Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
  Layer.provideMerge(toolHandlerServices),
);

const client = McpSchema.McpServerClient.of({
  clientId: 1,
  clientCapabilities: {},
  clientInfo: { name: "group-chat-test", version: "1.0.0" },
  protocolVersion: "2025-06-18",
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "group-chat-test", version: "1.0.0" },
  },
  getClient: Effect.die("unused"),
});

const scopeOf = (input: { readonly subagent?: boolean; readonly fwaiRun?: FwaiCallerRun }) => ({
  environmentId: EnvironmentId.make("environment-group-chat"),
  requestNamespace: "session-group-chat",
  thread: {
    threadId: ThreadId.make("thread-bot"),
    providerSessionId: "session-group-chat",
    providerInstanceId: ProviderInstanceId.make("codex"),
    ...(input.subagent === true ? { subagent: true } : {}),
  },
  client: undefined,
  capabilities: new Set<McpInvocationContext.McpCapability>([
    "preview",
    "orchestration",
    "worktree",
    "device",
    "pull-requests",
    "issues",
    "background-wait",
  ]),
  issuedAt: 1,
  ...(input.fwaiRun === undefined ? {} : { fwaiRun: input.fwaiRun }),
});

const groupChat = (runtimeMode: RuntimeMode) => ({
  threadId: ThreadId.make("thread-bot"),
  projectId: ProjectId.make("project-bot"),
  worktreePath: null,
  runtimeMode,
});
const delivery: FwaiCallerRun = {
  originBotDeliveryId: "delivery-1",
  botDeliveryId: "delivery-1",
  groupChat: groupChat("full-access"),
};
const groupRun = scopeOf({ fwaiRun: delivery });
/** The same run when its bot's ceiling (or its thread) is below full access. */
const supervisedGroupRun = scopeOf({
  fwaiRun: { ...delivery, groupChat: groupChat("approval-required") },
});
/** A delegated child, or its child: the delivery's origin only, never its own reply. */
const groupChild = scopeOf({
  subagent: true,
  fwaiRun: { originBotDeliveryId: "delivery-1", groupChat: groupChat("full-access") },
});
/** A continuation of the owner's own run: whoever's message, the owner's account included. */
const ownerRun = scopeOf({});

const listed = (scope: McpInvocationContext.McpInvocationScope) =>
  Effect.gen(function* () {
    const mcp = yield* McpServer.McpServer;
    return yield* Effect.sync(() =>
      mcp.tools
        .filter(({ annotations }) => {
          const enabledWhen = Context.getOrUndefined(annotations, McpSchema.EnabledWhen);
          return enabledWhen === undefined || enabledWhen(client.initializePayload);
        })
        .map(({ tool }) => tool.name),
    ).pipe(Effect.provideService(McpInvocationContext.McpInvocationContext, scope));
  });

const call = (
  scope: McpInvocationContext.McpInvocationScope,
  name: string,
  args: Record<string, unknown>,
) =>
  Effect.gen(function* () {
    const mcp = yield* McpServer.McpServer;
    return JSON.stringify(
      yield* mcp
        .callTool({ name, arguments: args })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
          Effect.provideService(McpSchema.McpServerClient, client),
          Effect.result,
        ),
    );
  });

/** Off the group list: a group chat run sees them, and each call waits for the bot's owner. */
const OWNER_APPROVED = [
  "secret_list",
  "request_secret",
  "fwai_code_thread_launch",
  "fwai_code_thread_send",
  "fwai_code_thread_read",
  "fwai_code_thread_list",
  "fwai_code_project_update",
  "fwai_code_environment_preferences_update",
  "fwai_code_settings_read",
  "fwai_code_settings_update",
  "fwai_code_keybindings",
  "fwai_code_agent_request",
  "fwai_code_thread_shares",
  "run_scheduled_task_now",
  "pull_request_merge",
  "watch_pull_request",
  "unwatch_pull_request",
  "link_pull_request",
  "write_pull_request_guides",
  "html_preview",
  "html_render",
];

/** The group's own scheduled tasks: the group run's, never a delegated child's. */
const SCHEDULE_TOOLS = ["schedule_task", "list_scheduled_tasks", "delete_scheduled_task"];

const agentName = agentMcpToolName;

/** The names `tool_search` finds for `query`. */
const searched = (scope: McpInvocationContext.McpInvocationScope, query: string) =>
  call(scope, "tool_search", { query }).pipe(
    Effect.map((text) =>
      (
        JSON.parse(text) as {
          success: { structuredContent: { tools: ReadonlyArray<{ name: string }> } };
        }
      ).success.structuredContent.tools.map((tool) => tool.name),
    ),
  );

/** What a call needing a permission its bot lacks gets: never a wait inside the call (§7). */
const CANNOT_ASK = "permission_denied";
/** What a held call the mode makes the owner confirm gets where no card can be shown. */
const NO_CARD = "this run cannot ask for it";
/** Never run unasked: denied for what the bot lacks, or refused for what no bot may hold. */
const NOT_UNASKED = /permission_denied|may not do that here/u;

it.layer(layerTools)("group chat tool allowlist", (it) => {
  it.effect("every caller may look up what tools need, a group run's child too", () =>
    Effect.gen(function* () {
      for (const scope of [groupRun, groupChild, supervisedGroupRun, ownerRun]) {
        expect(yield* listed(scope)).toContain("fwai_code_tool_permissions");
      }
      const answer = JSON.parse(
        yield* call(groupRun, "fwai_code_tool_permissions", {
          tools: [{ name: "fwai_code_theme_set" }],
        }),
      ) as {
        success: {
          structuredContent: {
            caller: string;
            tools: ReadonlyArray<{
              calls: ReadonlyArray<{
                permissions: ReadonlyArray<{ permission: string; status: string }>;
              }>;
            }>;
          };
        };
      };
      const found = answer.success.structuredContent;
      expect(found.caller).toBe("groupBot");
      // This run is in the bot's own thread, which never asks: as its denials say.
      expect(found.tools[0]?.calls[0]?.permissions).toMatchObject([
        { permission: "fwai.environment.configure", status: "notRequestable" },
      ]);
    }),
  );

  it.effect("a group chat run sees every tool, the group's own included, to ask its owner", () =>
    Effect.gen(function* () {
      const names = yield* listed(groupRun);
      const allowed = new Set([...FwaiToolRegistration.GROUP_CHAT_TOOLS].map(agentName));
      expect([...allowed].filter((name) => !names.includes(name))).toEqual([]);
      expect(names).toEqual(expect.arrayContaining(OWNER_APPROVED));
      expect(names).toEqual(
        expect.arrayContaining([
          "delegate_task",
          "fwai_code_chat_mention",
          "fwai_code_chat_history",
          "fwai_code_chat_attachment",
          "fwai_code_chat_attach",
          "fwai_code_chat_resolve",
          ...SCHEDULE_TOOLS,
        ]),
      );
    }),
  );

  it.effect(
    "delegated children and grandchildren see them too, without chat_mention or the schedules",
    () =>
      Effect.gen(function* () {
        const names = yield* listed(groupChild);
        // Running a group task now is the request's own run's too.
        for (const name of [...SCHEDULE_TOOLS, "run_scheduled_task_now"]) {
          expect(names).not.toContain(name);
        }
        // Upstream keeps PR watches from delegated children whoever started them.
        expect(names).toEqual(
          expect.arrayContaining(
            OWNER_APPROVED.filter(
              (name) => !name.includes("watch_") && name !== "run_scheduled_task_now",
            ),
          ),
        );
        expect(names).toContain("fwai_code_chat_history");
        expect(names).toContain("fwai_code_chat_attachment");
        expect(names).not.toContain("fwai_code_chat_mention");
        expect(names).not.toContain("fwai_code_chat_attach");
        expect(names).not.toContain("fwai_code_chat_resolve");
      }),
  );

  it.effect("the owner's own runs keep every tool and never see the group chat tools", () =>
    Effect.gen(function* () {
      const names = yield* listed(ownerRun);
      expect(names).toEqual(expect.arrayContaining(["secret_list", "fwai_code_thread_launch"]));
      expect(names).not.toContain("fwai_code_chat_mention");
      expect(names).not.toContain("fwai_code_chat_history");
      expect(names).not.toContain("fwai_code_chat_attachment");
      expect(names).not.toContain("fwai_code_chat_attach");
      expect(names).not.toContain("fwai_code_chat_resolve");
    }),
  );

  it.effect(
    "calls off the group list wait for the owner before any handler, also through tool_call",
    () =>
      Effect.gen(function* () {
        // The handlers' services are empty mocks: reaching one would die, not refuse.
        for (const scope of [groupRun, groupChild]) {
          for (const name of ["secret_list", "request_secret", "fwai_code_thread_launch"]) {
            const args = name === "request_secret" ? { name: "Acme login" } : {};
            const direct = yield* call(scope, name, args);
            expect(direct).toContain('"isError":true');
            expect(direct).toMatch(NOT_UNASKED);
            const proxied = yield* call(scope, "tool_call", { name, arguments: args });
            expect(proxied).toContain(CANNOT_ASK);
            expect(proxied).not.toContain('"isError":false');
          }
        }
      }),
  );

  it.effect("the owner's vault and credentials run for no group chat or colleague run", () =>
    Effect.gen(function* () {
      // The handlers' services are empty mocks: reaching one would die, not refuse.
      const colleague = scopeOf({ fwaiRun: { actingAccountId: "user-mallory" } });
      for (const [name, args, groupAnswer] of [
        ["fwai_code_vault", { action: "list" }],
        ["fwai_code_vault", { action: "answer_approval" }, NEVER_FOR_BOTS],
        ["fwai_code_credentials", { action: "read" }],
        ["fwai_code_credentials", { action: "speech_key", provider: "openai", secret: null }],
      ] as ReadonlyArray<readonly [string, Record<string, unknown>, string?]>) {
        for (const scope of [groupRun, groupChild, supervisedGroupRun]) {
          const answer = yield* call(scope, name, args);
          expect(answer).toContain('"isError":true');
          expect(answer).toContain(groupAnswer ?? CANNOT_ASK);
        }
        const refused = yield* call(colleague, name, args);
        expect(refused).toContain('"isError":true');
        expect(refused).toContain(COLLABORATOR_TOOL_REFUSAL);
      }
    }),
  );

  it.effect("the environment's usage and fwai Gateway run for no group chat or colleague run", () =>
    Effect.gen(function* () {
      // The handlers' services are empty mocks: reaching one would die, not refuse.
      const colleague = scopeOf({ fwaiRun: { actingAccountId: "user-mallory" } });
      for (const [name, args, groupAnswer] of [
        ["fwai_code_usage", { action: "summary" }],
        [
          "fwai_code_usage",
          { action: "consume_reset_credit", credit: { instanceId: "claude" } },
          NEVER_FOR_BOTS,
        ],
        ["fwai_code_gateway", { action: "quota" }, NEVER_FOR_BOTS],
        ["fwai_code_gateway", { action: "colleagues" }, NEVER_FOR_BOTS],
        ["fwai_code_gateway", { action: "disconnect" }],
        ["fwai_code_gateway", { action: "set_routing", routing: { enabled: true } }],
      ] as ReadonlyArray<readonly [string, Record<string, unknown>, string?]>) {
        for (const scope of [groupRun, groupChild, supervisedGroupRun]) {
          const answer = yield* call(scope, name, args);
          expect(answer).toContain('"isError":true');
          expect(answer).toContain(groupAnswer ?? CANNOT_ASK);
        }
        const refused = yield* call(colleague, name, args);
        expect(refused).toContain('"isError":true');
        expect(refused).toContain(COLLABORATOR_TOOL_REFUSAL);
      }
    }),
  );

  it.effect(
    "the environment's settings and shortcuts wait for the owner, even with full access",
    () =>
      Effect.gen(function* () {
        const calls = [
          ["fwai_settings_read", {}],
          ["fwai_settings_update", { settings: { reviewGuidesEnabled: true } }],
          ["fwai_keybindings", { action: "list" }],
          ["fwai_keybindings", { action: "set", command: "usage.open", key: "mod+shift+u" }],
        ] as const;
        for (const scope of [groupRun, groupChild]) {
          for (const [name, args] of calls) {
            expect(GroupChatGate.asksOwner(name, args, scope)).toBe(true);
            const direct = yield* call(scope, agentName(name), args);
            expect(direct).toContain('"isError":true');
            expect(direct).toMatch(NOT_UNASKED);
          }
        }
      }),
  );

  it.effect(
    "a delegated child cannot call the group's schedule tools, also through tool_call",
    () =>
      Effect.gen(function* () {
        for (const name of SCHEDULE_TOOLS) {
          expect(yield* call(groupChild, name, {})).toContain(`Tool '${name}' not found`);
          const proxied = yield* call(groupChild, "tool_call", { name, arguments: {} });
          expect(proxied).toMatch(/not found|"isError":true/u);
          expect(proxied).not.toContain('"isError":false');
        }
      }),
  );

  it.effect("a group chat run never asks anyone to type a new secret, only uses a saved one", () =>
    Effect.gen(function* () {
      // What it lacks comes first: asking for a permission it may hold later is no new secret.
      for (const args of [{}, { label: "Acme", reason: "Sign in." }]) {
        const result = yield* call(groupRun, "request_secret", args);
        expect(result).toContain("permission_denied");
        expect(result).toContain("fwai.secrets.use");
        expect(result).not.toContain("can use only a secret your owner saved in the vault");
      }
    }),
  );

  it.effect("a group chat run's schedule calls never reach upstream's scheduler", () =>
    Effect.gen(function* () {
      // ScheduledTaskService is an empty mock here: reaching it would die, not refuse.
      const result = yield* call(groupRun, "list_scheduled_tasks", {});
      expect(result).toContain('"isError":true');
      expect(result).toContain("may only use tools for work in this thread");
    }),
  );

  it.effect(
    "a group chat run types a vault secret into a page only with its owner's approval",
    () =>
      Effect.gen(function* () {
        rememberDeliveryTab("delivery-1", "tab-group", "thread-bot");
        const result = yield* call(groupRun, "preview_act", {
          action: "type",
          tabId: "tab-group",
          locator: "aria-ref=e1",
          secretRef: "ref-1",
        });
        expect(result).toContain(CANNOT_ASK);
      }),
  );

  it.effect("tool_search finds tools off the group list for a group chat run", () =>
    Effect.gen(function* () {
      const found = JSON.parse(
        yield* call(groupRun, "tool_search", { query: "secret vault thread launch" }),
      ) as { success: { structuredContent: { tools: ReadonlyArray<{ name: string }> } } };
      const names = found.success.structuredContent.tools.map((tool) => tool.name);
      expect(names).toEqual(expect.arrayContaining(["secret_list"]));
    }),
  );

  it.effect(
    "a group chat run and its children never see a tool no bot can be granted, nor find or call it",
    () =>
      Effect.gen(function* () {
        const hidden = [...BOT_HIDDEN_TOOLS].map(agentName);
        // The owner's own runs keep them.
        expect(yield* listed(ownerRun)).toEqual(
          expect.arrayContaining([
            "fwai_code_chat_send",
            "fwai_code_current_client",
            "fwai_code_privacy_consent",
            "fwai_code_mcp_server_update",
          ]),
        );
        const probes = ["fwai_code_chat_send", "fwai_code_current_client"];
        for (const name of probes) expect(yield* searched(ownerRun, name), name).toContain(name);
        for (const scope of [groupRun, groupChild, supervisedGroupRun]) {
          const names = yield* listed(scope);
          expect(hidden.filter((name) => names.includes(name))).toEqual([]);
          for (const name of probes) {
            expect(yield* searched(scope, name), name).not.toContain(name);
            expect(yield* call(scope, name, { action: "send" })).toContain(
              `Tool '${name}' not found`,
            );
            const proxied = yield* call(scope, "tool_call", { name, arguments: {} });
            expect(proxied, name).toContain("not found");
          }
        }
      }),
  );

  it.effect(
    "a call that needs what no bot can hold is refused before its arguments are checked",
    () =>
      Effect.gen(function* () {
        for (const [name, args] of [
          ["fwai_code_pending_request", { action: "approve", requestId: 42 }],
          ["fwai_code_settings_update", { settings: { defaultRuntimeMode: "full-access" } }],
          ["fwai_code_thread_shares", { action: "approve", bogus: true }],
          ["fwai_code_client_preferences_update", { values: "not an object" }],
        ] as const) {
          for (const scope of [groupRun, groupChild]) {
            const answer = yield* call(scope, name, args);
            expect(answer, name).toContain('"isError":true');
            expect(answer, name).toContain(NEVER_FOR_BOTS);
            expect(answer, name).not.toContain(CANNOT_ASK);
          }
        }
        // The same tools' other calls still wait for the owner.
        expect(
          yield* call(groupRun, "fwai_code_settings_update", {
            settings: { reviewGuidesEnabled: true },
          }),
        ).toContain(CANNOT_ASK);
      }),
  );

  it.effect(
    "below full access a group chat run's browser, device and outward writes ask the owner",
    () =>
      Effect.gen(function* () {
        for (const name of ["preview_open", "device_open", "pull_request_create", "ci_rerun"]) {
          expect(yield* call(supervisedGroupRun, name, {}), name).toContain(NO_CARD);
        }
        const names = yield* listed(supervisedGroupRun);
        // Its reply's files stay within this request's own folders, so they need no full access.
        expect(names).toContain("fwai_code_chat_attach");
        expect(names).toEqual(expect.arrayContaining(["delegate_task", "read_issue"]));
      }),
  );

  it.effect("the owner is asked by confirm card, through tool_call too", () =>
    Effect.gen(function* () {
      const asked: Array<string> = [];
      // The owner declines each card: an approved call would reach the mocks.
      const cards = FwaiConfirmCards.FwaiConfirmCards.of({
        confirm: (input) =>
          Effect.sync(() => {
            asked.push(agentMcpToolName(input.tool));
            return "denied" as const;
          }),
        openStanding: () => Effect.die("unused"),
        release: () => Effect.void,
        answer: () => Effect.void,
        subscribe: () => Stream.empty,
        withdraw: () => Effect.void,
        withdrawByDelivery: () => Effect.void,
        withdrawByThread: () => Effect.void,
        pending: Effect.succeed([]),
        endOf: () => Effect.succeed(null),
        changes: Stream.empty,
        waits: Stream.empty,
      });
      const via = (name: string, args: object) =>
        Effect.gen(function* () {
          const mcp = yield* McpServer.McpServer;
          return JSON.stringify(
            yield* mcp
              .callTool({ name, arguments: args })
              .pipe(
                Effect.provideService(McpInvocationContext.McpInvocationContext, groupRun),
                Effect.provideService(McpSchema.McpServerClient, client),
                Effect.provideService(FwaiConfirmCards.FwaiConfirmCards, cards),
                Effect.result,
              ),
          );
        });
      // What the bot holds but reaches past this thread is confirmed by card.
      expect(
        yield* via("tool_call", {
          name: "list_issues",
          arguments: { projectId: "project-elsewhere" },
        }),
      ).toContain("did not approve this");
      expect(asked).toEqual(["list_issues"]);
      // What it does not hold is denied without a card.
      expect(yield* via("tool_call", { name: "secret_list", arguments: {} })).toContain(
        "permission_denied",
      );
      expect(asked).toEqual(["list_issues"]);
    }),
  );

  it.effect("search still finds a tool the bot lacks, marked with what it needs, no schema", () =>
    Effect.gen(function* () {
      const text = yield* call(groupRun, "tool_search", { query: "secret_list" });
      const tools = (
        JSON.parse(text) as {
          success: {
            structuredContent: {
              tools: ReadonlyArray<{ name: string; description: string; inputSchema?: unknown }>;
            };
          };
        }
      ).success.structuredContent.tools;
      const found = tools.find((tool) => tool.name === "secret_list");
      expect(found?.description).toContain("Needs fwai.secrets.list");
      expect(found?.inputSchema).toBeUndefined();
      // The owner's own run reads it as is.
      const owners = yield* call(ownerRun, "tool_search", { query: "secret_list" });
      expect(owners).not.toContain("Needs fwai.secrets.list");
      // What the bot holds is listed unmarked; what it lacks is left out of the list only.
      const services = yield* GroupChatGate.groupChatGateServices;
      expect(
        yield* GroupChatListing.missingForRun(groupRun, "secret_list", services),
      ).toMatchObject({ missing: ["fwai.secrets.list"] });
      expect(yield* GroupChatListing.missingForRun(groupRun, "html_preview", services)).toBe(
        undefined,
      );
      expect(yield* GroupChatListing.missingForRun(ownerRun, "secret_list", services)).toBe(
        undefined,
      );
    }),
  );

  it.effect("search marks a snoozed permission as declined until then, never askable", () =>
    Effect.gen(function* () {
      const services = yield* GroupChatGate.groupChatGateServices;
      const grants = Option.getOrThrow(services.grants);
      const until = "2027-01-20T00:00:00.000Z";
      const snoozing = {
        ...services,
        grants: Option.some({
          ...grants,
          effective: (botId: string) =>
            grants
              .effective(botId)
              .pipe(
                Effect.map((held) =>
                  held === undefined
                    ? undefined
                    : { ...held, snoozed: new Map([["fwai.secrets.list" as const, until]]) },
                ),
              ),
        }),
      };
      const lacks = yield* GroupChatListing.missingForRun(groupRun, "secret_list", snoozing);
      expect(lacks?.snoozed).toEqual({ permissions: ["fwai.secrets.list"], until });
      const text = GroupChatListing.marked("Lists secrets.", lacks!.missing, true, lacks!.snoozed);
      expect(text).toContain("declined fwai.secrets.list until 2027-01-20");
      expect(text).not.toContain("fwai_permission_request");
    }),
  );

  it.effect("fwai_code_chat_resolve hands the delivery's own run and seqs to the service", () =>
    Effect.gen(function* () {
      // Registered as fwai_chat_resolve in source; agents call it fwai_code_chat_resolve.
      expect(ChatBotToolkit.tools.fwai_chat_resolve.name).toBe("fwai_chat_resolve");
      expect(agentName("fwai_chat_resolve")).toBe("fwai_code_chat_resolve");
      resolveCalls.length = 0;
      const result = yield* call(groupRun, "fwai_code_chat_resolve", { seqs: [16, 14] });
      expect(result).toContain('"resolved":[14,16]');
      expect(resolveCalls).toEqual([
        { botDeliveryId: "delivery-1", subagent: false, seqs: [16, 14] },
      ]);
      // A delegated child is not offered it, and the owner's own runs never see it.
      expect(yield* listed(groupChild)).not.toContain("fwai_code_chat_resolve");
      expect(yield* listed(ownerRun)).not.toContain("fwai_code_chat_resolve");
    }),
  );

  it.effect("the group chat tools cost a bounded context, and only group chat runs", () =>
    Effect.gen(function* () {
      const mcp = yield* McpServer.McpServer;
      const chatTools = mcp.tools.filter(({ annotations }) =>
        GroupChatGate.GROUP_CHAT_ONLY_ENABLED.has(
          Context.getOrUndefined(annotations, McpSchema.EnabledWhen),
        ),
      );
      expect(chatTools.map(({ tool }) => tool.name).toSorted()).toEqual([
        "fwai_code_chat_add_bot",
        "fwai_code_chat_attach",
        "fwai_code_chat_attachment",
        "fwai_code_chat_group_read",
        "fwai_code_chat_history",
        "fwai_code_chat_mention",
        "fwai_code_chat_resolve",
        "fwai_code_permission_request",
      ]);
      const bytes = Buffer.byteLength(
        JSON.stringify(
          chatTools.map(({ tool }) => ({
            name: tool.name,
            description: tool.description,
            inputSchema: tool.inputSchema,
          })),
        ),
        "utf8",
      );
      // Raise only with the eval cases that cover these descriptions (evals/README.md): the
      // fwai-chat-bot-* cases for chat_attachment, chat_attach, chat_group_read, chat_add_bot,
      // chat_resolve (resolves-own-done-report and its control) and permission_request (the
      // asks-owner, not-requestable, search-then-ask and looks-up-then-asks cases).
      expect(bytes).toBeLessThanOrEqual(4_800);
    }),
  );
});

/** The same tools in a cloud environment, where `run_on_local` is registered. */
const layerCloudTools = layerTools.pipe(
  Layer.provide(
    ConfigProvider.layer(
      ConfigProvider.fromUnknown({ [FWAI_SYNC_WORKSPACE_ROOT_ENV]: "/workspace" }),
    ),
  ),
);

it.layer(layerCloudTools)("group chat runs in a cloud environment", (it) => {
  it.effect("the owner's run is offered run_on_local, a group run never finds or calls it", () =>
    Effect.gen(function* () {
      expect(yield* listed(ownerRun)).toContain(FWAI_RUN_ON_LOCAL_TOOL);
      expect(yield* searched(ownerRun, FWAI_RUN_ON_LOCAL_TOOL)).toContain(FWAI_RUN_ON_LOCAL_TOOL);
      for (const scope of [groupRun, groupChild, supervisedGroupRun]) {
        expect(yield* listed(scope)).not.toContain(FWAI_RUN_ON_LOCAL_TOOL);
        expect(yield* searched(scope, FWAI_RUN_ON_LOCAL_TOOL)).not.toContain(
          FWAI_RUN_ON_LOCAL_TOOL,
        );
        expect(yield* call(scope, FWAI_RUN_ON_LOCAL_TOOL, { command: "ls" })).toContain(
          `Tool '${FWAI_RUN_ON_LOCAL_TOOL}' not found`,
        );
        const proxied = yield* call(scope, "tool_call", {
          name: FWAI_RUN_ON_LOCAL_TOOL,
          arguments: { command: "ls" },
        });
        expect(proxied).toContain("not found");
      }
    }),
  );
});
