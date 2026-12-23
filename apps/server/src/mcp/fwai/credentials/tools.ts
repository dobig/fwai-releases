import {
  FwaiCredentialsToolInput,
  FwaiCredentialsToolResult,
  OrchestratorMcpFailure,
} from "@t3tools/contracts";
import { Tool, Toolkit } from "effect/ai";

import * as IssueTrackerConnections from "../../../issue/IssueTrackerConnections.ts";
import * as IssueTrackerRegistry from "../../../issue/IssueTrackerRegistry.ts";
import * as IssueTrackerBindings from "../../../persistence/IssueTrackerBindings.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as SecretRequests from "../../../secrets/SecretRequests.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as SourceControlProviderRegistry from "../../../sourceControl/SourceControlProviderRegistry.ts";
import * as SourceControlSignIn from "../../../sourceControl/SourceControlSignIn.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

// fwai: the credentials Settings keeps for this environment, beside the vault.

const CredentialsTool = Tool.make("fwai_credentials", {
  description:
    "Manage this environment's saved credentials, which every project and thread here uses (not only this thread). read: each source control host with its CLI sign-in state and accounts, saved token hosts, app sign-in hosts, per-host account choices and its own settings; which speech keys, text generators, usage limit sources and issue trackers are set up, and project issue tracker bindings; never values. A secret is `secret` as {value} or {secretRef} from `request_secret`, never asked in chat; `secret: null` removes it. source_control_token: `provider` (kind from read, e.g. github), `host`, `secret`. source_control_sign_in_start: `provider`, `host`; gives the user a code to enter at a URL, then source_control_sign_in_wait until it returns signedIn (waiting: call again), or source_control_sign_in_cancel. source_control_sign_out: `provider`, `host`. source_control_account: `provider`, `host`, `account` (a CLI login from read, null for the CLI's active one) and/or `enabled`. source_control_setting: `provider`, `field` from read's settings, `secret` for a secret field or `value` otherwise (null clears). speech_key: `provider` (openai, xai, openrouter, elevenlabs), `secret`. text_generator: `id`, `textGenerator` {kind, baseUrl, label?, enabled?} or null to remove, `secret` its API key (omit to keep; a new baseUrl drops it). usage_limit_source: `id`, `usageLimitSource` {kind, url, label?, enabled?} or null, `secret` its management key (omit to keep; a new url drops it). issue_tracker_connect: `provider` (tracker), `secret` (null disconnects and unbinds), `fields`, `accountId` or `addAccount`. issue_tracker_bind: `projectId`, `provider`, `accountId?`, `binding` {scope, additionalScopes?} or null to unbind.",
  parameters: FwaiCredentialsToolInput,
  success: FwaiCredentialsToolResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    ServerSettings.ServerSettingsService,
    SourceControlProviderRegistry.SourceControlProviderRegistry,
    SourceControlSignIn.SourceControlSignIn,
    IssueTrackerConnections.IssueTrackerConnections,
    IssueTrackerRegistry.IssueTrackerRegistry,
    IssueTrackerBindings.IssueTrackerBindingsRepository,
    SecretRequests.SecretRequests,
  ],
})
  .annotate(Tool.Title, "Manage saved credentials")
  .annotate(Tool.Destructive, true)
  .annotate(Tool.OpenWorld, true);

export const CredentialsToolkit = Toolkit.make(CredentialsTool);
