// fwai: agents list, configure, install and sign in to this environment's providers, and send a
// thread's session to its provider as feedback. Every action but the reads changes the
// whole environment, for every thread, as Settings → Providers does.
import {
  FwaiClientActionError,
  FwaiProviderAuthInput,
  FwaiProviderAuthResult,
  FwaiProviderFeedbackInput,
  FwaiProviderFeedbackResult,
  FwaiProviderInstallInput,
  FwaiProviderInstallResult,
  FwaiProviderListInput,
  FwaiProviderListResult,
  FwaiProviderUpdateInput,
  FwaiProviderUpdateResult,
  OrchestratorMcpFailure,
} from "@t3tools/contracts";
import * as AcpRegistrySupport from "@t3tools/provider-acp-registry/server/AcpRegistrySupport";
import { Tool, Toolkit } from "effect/ai";
import * as Schema from "effect/Schema";

import { ServerConfig } from "../../../config.ts";
import * as McpSignIn from "../../../mcpApps/McpSignIn.ts";
import * as ProviderSessionManager from "../../../orchestration-v2/ProviderSessionManager.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as Project from "../../../project/ProjectService.ts";
import * as ProviderAuthService from "../../../provider/ProviderAuthService.ts";
import * as ProviderInstallation from "../../../provider/providerInstallation.ts";
import * as ProviderInstanceRegistry from "../../../provider/ProviderInstanceRegistry.ts";
import * as ProviderMaintenanceRunner from "../../../provider/providerMaintenanceRunner.ts";
import * as ProviderRegistry from "../../../provider/ProviderRegistry.ts";
import * as SecretRequests from "../../../secrets/SecretRequests.ts";
import * as Settings from "../../../serverSettings.ts";
import * as FwaiClientActions from "../../../fwai/clientActions/FwaiClientActions.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpSignInNotices from "../../McpSignInNotices.ts";

const shared = {
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    Settings.ServerSettingsService,
    ProviderRegistry.ProviderRegistry,
    ProviderInstanceRegistry.ProviderInstanceRegistry,
    ProviderInstallation.ProviderInstallation,
    Project.ProjectService,
    AcpRegistrySupport.AcpRegistryCatalog,
    ProviderSessionManager.ProviderSessionManagerV2,
  ],
};

const ProviderListTool = Tool.make("fwai_provider_list", {
  ...shared,
  description:
    "Read this environment's provider instances (Codex, Claude, ACP agents…): status, install, sign-in, models, default model. With `instanceId`, that instance's settable fields (`config`, `environment`) for fwai_provider_update. `action: registry` (+ `query`) lists ACP Registry agents one can add; `acp_providers` (+ `instanceId`, `projectId`) the backends an ACP agent can use.",
  parameters: FwaiProviderListInput,
  success: FwaiProviderListResult,
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false);

const ProviderUpdateTool = Tool.make("fwai_provider_update", {
  ...shared,
  dependencies: [...shared.dependencies, SecretRequests.SecretRequests],
  description:
    "Change this environment's providers, for every thread, not only this one. `create` (`instanceId`, `driver`, `fields`), `update` (`instanceId`, `fields`), `remove`, `refresh` (re-check status; all without `instanceId`). `fields`: `enabled`, `displayName`, `accentColor`, `environment` (name → value, `{ secretRef }` from request_secret, or null to remove), `config` (driver keys from fwai_provider_list, e.g. binaryPath, launchArgs, customModels; null resets one). `acp_set_provider`/`acp_disable_provider` point an ACP agent at a backend (`projectId`, `providerId`, `apiType`, `baseUrl`, `headers`).",
  parameters: FwaiProviderUpdateInput,
  success: FwaiProviderUpdateResult,
}).annotate(Tool.Destructive, true);

const ProviderInstallTool = Tool.make("fwai_provider_install", {
  ...shared,
  dependencies: [...shared.dependencies, ProviderMaintenanceRunner.ProviderMaintenanceRunner],
  description:
    "Install, upgrade or uninstall a provider's CLI on this environment, for every thread. `status` shows install progress and version; `install`, `cancel` (`operationId`), `uninstall`, `upgrade` take `instanceId`. An ACP Registry agent's binary: `install`/`uninstall` with its instance or `agentId`. Long work runs on: read `status` again later.",
  parameters: FwaiProviderInstallInput,
  success: FwaiProviderInstallResult,
})
  .annotate(Tool.Destructive, true)
  .annotate(Tool.OpenWorld, true);

const ProviderAuthTool = Tool.make("fwai_provider_auth", {
  ...shared,
  dependencies: [
    ...shared.dependencies,
    ProviderAuthService.ProviderAuthService,
    McpSignIn.McpSignIn,
    McpSignInNotices.McpSignInNotices,
    FwaiClientActions.FwaiClientActions,
    SecretRequests.SecretRequests,
    ServerConfig,
  ],
  description:
    "Sign this environment in or out of a provider, for every thread. `sign_in` (`methodId` optional) starts it in the app the user sent this message from, as its Settings would: `opened` true means that app opened the page; otherwise give the user the flow's link or device code. Its Settings shows the same sign-in. `respond` (`flowId`, `interactionId`, `response`) answers the flow's prompt: browser accept or decline, terminal input, or credentials (each value as written or `{ secretRef }` from request_secret). `status`, `complete` (`flowId`, `callbackUrl` the user pasted), `cancel` (`flowId`), `sign_out`; all take `instanceId`. MCP servers' OAuth: `gateway_status`, `gateway_sign_out` with `server`; `gateway_sign_in` shows a Sign in card in this thread for the user to finish.",
  parameters: FwaiProviderAuthInput,
  success: FwaiProviderAuthResult,
  failure: Schema.Union([FwaiClientActionError, OrchestratorMcpFailure]),
  failureMode: "return",
})
  .annotate(Tool.Destructive, true)
  .annotate(Tool.OpenWorld, true);

const ProviderFeedbackTool = Tool.make("fwai_provider_feedback", {
  ...shared,
  description:
    "Send a thread's provider session to its provider as feedback, like Codex's /feedback; the provider receives that conversation. This thread unless `threadId`; `reason` says what went wrong. Only when the user asks.",
  parameters: FwaiProviderFeedbackInput,
  success: FwaiProviderFeedbackResult,
})
  .annotate(Tool.Destructive, false)
  .annotate(Tool.OpenWorld, true);

export const FwaiProviderToolkit = Toolkit.make(
  ProviderListTool,
  ProviderUpdateTool,
  ProviderInstallTool,
  ProviderAuthTool,
  ProviderFeedbackTool,
);

/** Source names; agents see them as `fwai_code_provider_*`. */
export const FWAI_PROVIDER_TOOLS = Object.keys(FwaiProviderToolkit.tools);
