import { JobService } from "../../src/personalAgent/jobs/JobService.ts";
import * as AcpRegistrySupport from "@t3tools/provider-acp-registry/server/AcpRegistrySupport";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";

import * as ChatBotBindings from "../../src/chatBot/ChatBotBindings.ts";
import * as EnvironmentAuth from "../../src/auth/EnvironmentAuth.ts";
import * as SessionStore from "../../src/auth/SessionStore.ts";
import * as FwaiGatewayAuth from "../../src/fwaiGateway/FwaiGatewayAuth.ts";
import * as ServerSelfUpdate from "../../src/cloud/selfUpdate.ts";
import * as ProcessDiagnostics from "../../src/diagnostics/ProcessDiagnostics.ts";
import * as ProcessResourceMonitor from "../../src/diagnostics/ProcessResourceMonitor.ts";
import * as TraceDiagnostics from "../../src/diagnostics/TraceDiagnostics.ts";
import * as FwaiNotificationCenter from "../../src/fwai/notifications/FwaiNotificationCenter.ts";
import * as FwaiPluginService from "../../src/fwai/plugins/FwaiPluginService.ts";
import * as PluginToolRunner from "../../src/fwai/plugins/tools/PluginToolRunner.ts";
import * as CloudLink from "../../src/cloud/CloudLink.ts";
import * as FwaiClientPreferences from "../../src/fwai/clientPreferences/FwaiClientPreferences.ts";
import * as IssueTrackerConnections from "../../src/issue/IssueTrackerConnections.ts";
import * as IssueTrackerRegistry from "../../src/issue/IssueTrackerRegistry.ts";
import * as Keybindings from "../../src/keybindings.ts";
import * as IssueTrackerBindings from "../../src/persistence/IssueTrackerBindings.ts";
import * as ProviderSessionManager from "../../src/orchestration-v2/ProviderSessionManager.ts";
import * as ProviderAuthService from "../../src/provider/ProviderAuthService.ts";
import * as ProviderInstallation from "../../src/provider/providerInstallation.ts";
import * as ProviderInstanceRegistry from "../../src/provider/ProviderInstanceRegistry.ts";
import * as ProviderInstanceRegistryMutator from "../../src/provider/ProviderInstanceRegistryMutator.ts";
import * as ProviderMaintenanceRunner from "../../src/provider/providerMaintenanceRunner.ts";
import * as FwaiLocalSync from "../../src/fwai/localSync/FwaiLocalSync.ts";
import * as FwaiSyncBarrier from "../../src/fwai/sync/FwaiSyncBarrier.ts";
import * as FwaiSyncManageHub from "../../src/fwai/sync/FwaiSyncManageHub.ts";
import * as FwaiSyncSnapshots from "../../src/fwai/sync/FwaiSyncSnapshots.ts";
import * as GitWorkflowService from "../../src/git/GitWorkflowService.ts";
import * as LayoutCommandApprovals from "../../src/mcp/fwai/threadProjectTools/layoutCommandApprovals.ts";
import * as HandoffImport from "../../src/peer/handoff/HandoffImport.ts";
import * as ThreadHandoff from "../../src/peer/handoff/ThreadHandoff.ts";
import * as AgentSessionImporter from "../../src/project/AgentSessionImporter.ts";
import * as AgentSessionScanner from "../../src/project/AgentSessionScanner.ts";
import * as RepositoryIdentityResolver from "../../src/project/RepositoryIdentityResolver.ts";
import * as ThreadWorkspaceService from "../../src/project/ThreadWorkspaceService.ts";
import * as DatabaseStorage from "../../src/persistence/DatabaseStorage.ts";
import * as ResourceTelemetry from "../../src/resourceTelemetry/ResourceTelemetry.ts";
import * as SourceControlProviderRegistry from "../../src/sourceControl/SourceControlProviderRegistry.ts";
import * as SourceControlSignIn from "../../src/sourceControl/SourceControlSignIn.ts";
import * as LocalSpeechSynthesis from "../../src/speech/LocalSpeechSynthesis.ts";
import * as SpeechService from "../../src/speech/SpeechService.ts";
import * as StorageCleanup from "../../src/storageCleanup.ts";
import * as ThreadShareService from "../../src/threadShare/ThreadShareService.ts";
import * as UsageLimitSources from "../../src/usage/UsageLimitSources.ts";
import * as UsageService from "../../src/usage/UsageService.ts";
import * as VaultEntrySync from "../../src/vault/sync/VaultEntrySync.ts";
import * as VaultSyncKeys from "../../src/vault/sync/VaultSyncKeys.ts";
import * as VaultService from "../../src/vault/VaultService.ts";
import * as VcsStatusBroadcaster from "../../src/vcs/VcsStatusBroadcaster.ts";
import * as WorkflowRuntime from "../../src/workflows/WorkflowRuntime.ts";
import * as TaskFolders from "../../src/workspace/TaskFolders.ts";
import * as FwaiLocalDevice from "../../src/fwai/localDevice/FwaiLocalDevice.ts";
import * as McpSignInNotices from "../../src/mcp/McpSignInNotices.ts";
import { ModeGateWithoutCardsForTests } from "../../src/mcp/fwai/modeGate.ts";

/**
 * What `fwai_connect` declares, for tests that register every tool and never call it. Kept out of
 * `layer`: harnesses with a real `EnvironmentAuth` (peer links, the HTTP server) must keep theirs.
 */
export const layerConnectUnused = Layer.mergeAll(
  Layer.succeed(EnvironmentAuth.EnvironmentAuth, {} as EnvironmentAuth.EnvironmentAuth["Service"]),
  Layer.succeed(SessionStore.SessionStore, {} as SessionStore.SessionStore["Service"]),
);

/** For tests that list fwai's tools without calling the sync tools: the services they declare. */
export const layerSync = Layer.mergeAll(
  Layer.mock(FwaiLocalSync.FwaiLocalSync)({}),
  Layer.mock(FwaiSyncBarrier.FwaiSyncBarrier)({}),
  Layer.mock(FwaiNotificationCenter.FwaiNotificationCenter)({}),
  Layer.mock(FwaiSyncManageHub.FwaiSyncManageHub)({}),
  Layer.mock(FwaiSyncSnapshots.FwaiSyncSnapshots)({ enabled: false }),
);

/** The services `fwai_privacy_consent`'s registration takes, for tests that never call it. */
export const layerPrivacyConsentUnused = Layer.merge(
  Layer.mock(FwaiClientPreferences.FwaiClientPreferences)({}),
  Layer.mock(CloudLink.CloudLink)({}),
);

const layerVaultSyncAndSignInUnused = Layer.mergeAll(
  Layer.mock(VaultSyncKeys.VaultSyncKeys)({}),
  Layer.mock(VaultEntrySync.VaultEntrySync)({}),
  Layer.mock(SourceControlSignIn.SourceControlSignIn)({}),
  Layer.mock(IssueTrackerConnections.IssueTrackerConnections)({}),
  Layer.succeed(IssueTrackerRegistry.IssueTrackerRegistry, IssueTrackerRegistry.fromTrackers([])),
  Layer.mock(IssueTrackerBindings.IssueTrackerBindingsRepository)({}),
);

/** The services the usage and fwai Gateway tools declare, for tests that call neither. */
const layerUsageAndGatewayUnused = Layer.mergeAll(
  Layer.mock(UsageService.UsageService)({}),
  Layer.mock(UsageLimitSources.UsageLimitSources)({}),
  Layer.mock(FwaiGatewayAuth.FwaiGatewayAuth)({}),
);

/** A pull request checkout or publish pushes the checkout's status; nothing listens in these tests. */
const layerStatusPushesUnused = Layer.mock(VcsStatusBroadcaster.VcsStatusBroadcaster)({});

/**
 * For tests that register every tool and call none of the vault, credentials, usage or fwai
 * Gateway tools.
 */
export const layerVaultAndCredentialsUnused = Layer.mergeAll(
  layerVaultSyncAndSignInUnused,
  layerUsageAndGatewayUnused,
  Layer.mock(SourceControlProviderRegistry.SourceControlProviderRegistry)({}),
  Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({}),
  Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make(() => Effect.die("unexpected HTTP request")),
  ),
);

/** The provider services the `fwai_provider_*` tools declare that a server harness may lack. */
const layerProviderSetup = Layer.mergeAll(
  Layer.mock(AcpRegistrySupport.AcpRegistryCatalog)({}),
  Layer.mock(ProviderInstallation.ProviderInstallation)({}),
  // The personal agent's, which its tools reach.
  Layer.mock(ProviderInstanceRegistryMutator.ProviderInstanceRegistryMutator)({}),
  Layer.mock(ProviderMaintenanceRunner.ProviderMaintenanceRunner)({}),
  // The provider tool's gateway Sign in card; nothing is announced here.
  Layer.succeed(McpSignInNotices.McpSignInNotices, {
    announce: () => Effect.void,
  }),
);

/** The environment services fwai's settings tools declare (mcp/fwai/ops), never called here. */
const layerOpsUnused = Layer.mergeAll(
  Layer.mock(FwaiNotificationCenter.FwaiNotificationCenter)({}),
  Layer.mock(StorageCleanup.StorageCleanup)({}),
  Layer.mock(DatabaseStorage.DatabaseStorage)({}),
  Layer.mock(ServerSelfUpdate.ServerSelfUpdate)({}),
  Layer.mock(ProcessDiagnostics.ProcessDiagnostics)({}),
  Layer.mock(ProcessResourceMonitor.ProcessResourceMonitor)({}),
  Layer.mock(ResourceTelemetry.ResourceTelemetry)({}),
  Layer.mock(TraceDiagnostics.TraceDiagnostics)({}),
  Layer.mock(SpeechService.SpeechService)({}),
  Layer.mock(LocalSpeechSynthesis.LocalSpeechSynthesis)({}),
  // `fwai_plugins`' service, with no tool plugin, and the runner the plugin tools declare.
  Layer.mock(FwaiPluginService.FwaiPluginService)({
    toolCatalog: Effect.succeed({ entries: [], counts: { query: 0, call: 0 } }),
    toolCatalogChanges: Stream.empty,
  }),
  Layer.mock(PluginToolRunner.PluginToolRunner)({}),
);

/** The group AI service `fwai_group_ai` and `fwai_group_schedules` declare, never called here. */
const layerGroupAiUnused = Layer.succeed(
  ChatBotBindings.ChatBotBindings,
  {} as ChatBotBindings.ChatBotBindings["Service"],
);

/**
 * fwai: the vault, sharing, keyboard shortcut, provider setup, sync, ops and client preference
 * services fwai's MCP tools declare, for upstream's toolkit tests; the runtime harness provides the
 * other fwai services. These tests exercise upstream's tools only.
 */
export const layer = Layer.mergeAll(
  Layer.mock(VaultService.VaultService)({}),
  Layer.mock(ThreadShareService.ThreadShareService)({}),
  layerSync,
  layerPrivacyConsentUnused,
  layerVaultSyncAndSignInUnused,
  Layer.mock(Keybindings.Keybindings)({}),
  layerProviderSetup,
  layerUsageAndGatewayUnused,
  layerStatusPushesUnused,
  layerOpsUnused,
  layerGroupAiUnused,
  Layer.mock(JobService)({ isJobThread: () => false, isOwner: () => false }),
  // These tests build no confirm cards: a call the run mode would confirm keeps upstream's checks.
  Layer.succeed(ModeGateWithoutCardsForTests, true),
  // The local device tools read only `deviceId` when listed.
  Layer.succeed(FwaiLocalDevice.FwaiLocalDevice, {
    deviceId: null,
  } as unknown as FwaiLocalDevice.FwaiLocalDevice["Service"]),
);

/** Every service the `fwai_provider_*` tools declare beyond the tool list harness's own. */
export const layerProviderToolServicesWithInstances = Layer.mergeAll(
  layerProviderSetup,
  Layer.mock(ProviderAuthService.ProviderAuthService)({}),
  Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({}),
  Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({}),
);

/**
 * For fwai toolkit tests that never move a thread or touch the environment's settings: the
 * handoff and settings-tool services its tools declare, and an HTTP client no request reaches.
 */
export const layerUnused = Layer.mergeAll(
  layerProviderSetup,
  Layer.mock(ThreadHandoff.ThreadHandoff)({}),
  Layer.mock(HandoffImport.HandoffImport)({}),
  Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make(() => Effect.die("No HTTP request reaches these tests.")),
  ),
  layerOpsUnused,
  layerGroupAiUnused,
);

/**
 * For fwai toolkit tests that register every tool but call none of the thread and project tools:
 * the services those declare beyond the support graph's.
 */
export const layerThreadProjectToolsUnused = Layer.mergeAll(
  Layer.mock(AgentSessionImporter.AgentSessionImporter)({}),
  Layer.mock(AgentSessionScanner.AgentSessionScanner)({}),
  Layer.mock(RepositoryIdentityResolver.RepositoryIdentityResolver)({}),
  Layer.mock(ThreadWorkspaceService.ThreadWorkspaceService)({}),
  Layer.mock(WorkflowRuntime.WorkflowDefinitions)({}),
  LayoutCommandApprovals.layerUnused,
);

/** For tests that build upstream's project toolkit alone: what a pull request launch declares. */
export const layerPullRequestLaunchUnused = Layer.mergeAll(
  Layer.mock(GitWorkflowService.GitWorkflowService)({}),
  Layer.mock(TaskFolders.TaskFolders)({}),
  layerStatusPushesUnused,
);
