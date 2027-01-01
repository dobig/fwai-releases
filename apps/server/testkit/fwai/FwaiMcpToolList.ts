// fwai: every MCP tool this server registers, as agents are offered them, for tests that read the
// whole list. Registration only stores tool definitions, so the handlers' services are never called.
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { McpProviderSessions } from "@t3tools/provider-core/server/McpProviderSessions";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Layer from "effect/Layer";
import { AssetSigner } from "../../src/assets/AssetSigner.ts";
import * as ServerSecretStore from "../../src/auth/ServerSecretStore.ts";
import * as ServerConfig from "../../src/config.ts";
import { DeviceService } from "../../src/device/DeviceService.ts";
import { ServerEnvironment } from "../../src/environment/ServerEnvironment.ts";
import { EnvironmentThemeService } from "../../src/environmentTheme.ts";
import { FeedbackStore } from "../../src/feedback/FeedbackStore.ts";
import { GitManager } from "../../src/git/GitManager.ts";
import { GitWorkflowService } from "../../src/git/GitWorkflowService.ts";
import { IssueService } from "../../src/issue/IssueService.ts";
import * as LinkService from "../../src/link/LinkService.ts";
import { PreviewAutomationBroker } from "../../src/mcp/PreviewAutomationBroker.ts";
import { OrchestratorV2 } from "../../src/orchestration-v2/Orchestrator.ts";
import { ProviderAdapterRegistryV2 } from "../../src/orchestration-v2/ProviderAdapterRegistry.ts";
import { ThreadImportService } from "../../src/orchestration-v2/ThreadImportService.ts";
import { ThreadIssueService } from "../../src/orchestration-v2/ThreadIssueService.ts";
import { ThreadLaunchService } from "../../src/orchestration-v2/ThreadLaunchService.ts";
import { ThreadManagementService } from "../../src/orchestration-v2/ThreadManagementService.ts";
import { ThreadSearch } from "../../src/orchestration-v2/ThreadSearch.ts";
import * as ThreadViewers from "../../src/orchestration-v2/ThreadViewers.ts";
import * as HandoffTestkit from "./FwaiMcpToolkitSupport.ts";
import { PeerForwarding } from "../../src/peer/PeerForwarding.ts";
import { PeerLinkRequests } from "../../src/peer/PeerLinkRequests.ts";
import { PeerLinks } from "../../src/peer/PeerLinks.ts";
import { RemoteDelegation } from "../../src/peer/RemoteDelegation.ts";
import * as PersonalAgentService from "../../src/personalAgent/PersonalAgentService.ts";
import { JobService } from "../../src/personalAgent/jobs/JobService.ts";
import * as ChatBotService from "../../src/chatBot/ChatBotService.ts";
import * as LocalExecService from "../../src/fwai/localExec/LocalExecService.ts";
import * as LocalExecHub from "../../src/fwai/localExec/LocalExecHub.ts";
import * as FwaiLocalDevice from "../../src/fwai/localDevice/FwaiLocalDevice.ts";
import * as FwaiClientActions from "../../src/fwai/clientActions/FwaiClientActions.ts";
import * as FwaiDesktopCalls from "../../src/fwai/desktop/FwaiDesktopCalls.ts";
import * as Keybindings from "../../src/keybindings.ts";
import * as FwaiClientPreferences from "../../src/fwai/clientPreferences/FwaiClientPreferences.ts";
import { PreviewManager } from "../../src/preview/Manager.ts";
import { PreviewBrowser } from "../../src/preview/PreviewBrowser.ts";
import { ManagedProjectFolders } from "../../src/project/ManagedProjectFolders.ts";
import { ProjectCloneTracker } from "../../src/project/ProjectCloneTracker.ts";
import { ProjectService } from "../../src/project/ProjectService.ts";
import { ProjectSetupScriptRunner } from "../../src/project/ProjectSetupScriptRunner.ts";
import { DocumentText } from "../../src/provider/DocumentText.ts";
import { ProviderRegistry } from "../../src/provider/ProviderRegistry.ts";
import { PullRequestReviewGuideService } from "../../src/pullRequest/PullRequestReviewGuideService.ts";
import { PullRequestService } from "../../src/pullRequest/PullRequestService.ts";
import { HostResources } from "../../src/resourceTelemetry/HostResources.ts";
import { ScheduledTaskService } from "../../src/scheduledTasks/ScheduledTaskService.ts";
import { SecretRequests } from "../../src/secrets/SecretRequests.ts";
import { McpSignIn } from "../../src/mcpApps/McpSignIn.ts";
import { WorkspaceFolders } from "../../src/workspace/WorkspaceFolders.ts";
import * as ServerSettings from "../../src/serverSettings.ts";
import { SourceControlRepositoryService } from "../../src/sourceControl/SourceControlRepositoryService.ts";
import { AnalyticsService } from "../../src/telemetry/AnalyticsService.ts";
import * as ThreadShareService from "../../src/threadShare/ThreadShareService.ts";
import * as VaultService from "../../src/vault/VaultService.ts";
import { GitVcsDriver } from "../../src/vcs/GitVcsDriver.ts";
import { VcsStatusBroadcaster } from "../../src/vcs/VcsStatusBroadcaster.ts";
import { Workflows } from "../../src/workflows/Workflows.ts";
import { TaskFolders } from "../../src/workspace/TaskFolders.ts";
import * as McpHttpServer from "../../src/mcp/McpHttpServer.ts";

const toolHandlerServices = Layer.mergeAll(
  Layer.mock(AnalyticsService)({}),
  Layer.mock(AssetSigner)({}),
  Layer.mock(DeviceService)({}),
  Layer.mock(DocumentText)({}),
  Layer.mock(EnvironmentThemeService)({}),
  Layer.mock(GitVcsDriver)({}),
  Layer.mock(GitWorkflowService)({}),
  Layer.mock(HostResources)({}),
  Layer.mock(TaskFolders)({}),
  Layer.mock(IssueService)({}),
  Layer.mock(ManagedProjectFolders)({ namedProjectsRoot: "" }),
  Layer.mock(McpProviderSessions)({}),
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
  Layer.mock(McpSignIn)({}),
  Layer.mock(WorkspaceFolders)({}),
  Layer.mock(VaultService.VaultService)({}),
  Layer.mock(ThreadShareService.ThreadShareService)({}),
  Layer.mock(LinkService.LinkService)({}),
  Layer.mock(PersonalAgentService.PersonalAgentService)({ isRequestThread: () => false }),
  Layer.mock(JobService)({ isJobThread: () => false, isOwner: () => false }),
  Layer.mock(ChatBotService.ChatBotService)({}),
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
  ServerConfig.layerTest(process.cwd(), { prefix: "fwai-peer-links-tools-" }),
  Layer.mock(ServerEnvironment)({}),
  Layer.mock(ServerSecretStore.ServerSecretStore)({}),
  Layer.mock(ServerSettings.ServerSettingsService)({}),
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

export const layerRegisteredTools = McpHttpServer.layerTools.pipe(
  Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
  Layer.provide(toolHandlerServices),
);
