import * as Schema from "effect/Schema";

import {
  AcpRegistryConfigurableProvider,
  AcpRegistryPrepareResult,
  AcpRegistrySearchAgent,
} from "../acpRegistry.ts";
import { ProjectId, SecretRef, ThreadId, TrimmedNonEmptyString } from "../baseSchemas.ts";
import { ModelSelection } from "../modelSelection.ts";
import { McpGatewayServers } from "../provider.ts";
import {
  ProviderDriverKind,
  ProviderInstanceEnvironmentVariableName,
  ProviderInstanceId,
} from "../providerInstance.ts";
import { ProviderAuthState, ProviderInstallState } from "../providerSetup.ts";
import { ServerProviderAuth, ServerProviderState, ServerProviderUpdateState } from "../server.ts";

/**
 * fwai: the `fwai_provider_*` MCP tools. Agents list, configure, install and sign in to
 * the environment's provider instances, and send a thread's session to its provider as feedback.
 */

const ProviderToolText = TrimmedNonEmptyString.check(Schema.isMaxLength(256));
const AcpAgentId = TrimmedNonEmptyString.check(
  Schema.isMaxLength(128),
  Schema.isPattern(/^[a-z0-9][a-z0-9._-]*$/),
);
const McpServerName = TrimmedNonEmptyString.check(Schema.isMaxLength(256));

// ── fwai_provider_list ───────────────────────────────────────────────────────

export const FwaiProviderListInput = Schema.Struct({
  action: Schema.optionalKey(Schema.Literals(["instances", "registry", "acp_providers"])),
  instanceId: Schema.optionalKey(ProviderInstanceId),
  query: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(120))),
  projectId: Schema.optionalKey(ProjectId),
});
export type FwaiProviderListInput = typeof FwaiProviderListInput.Type;

/** A provider instance as the list shows it. */
export const FwaiProviderInstanceSummary = Schema.Struct({
  instanceId: ProviderInstanceId,
  driver: ProviderDriverKind,
  displayName: Schema.optionalKey(Schema.String),
  accentColor: Schema.optionalKey(Schema.String),
  enabled: Schema.Boolean,
  installed: Schema.Boolean,
  version: Schema.NullOr(Schema.String),
  status: ServerProviderState,
  auth: ServerProviderAuth,
  message: Schema.optionalKey(Schema.String),
  defaultModel: Schema.optionalKey(Schema.String),
  customModels: Schema.Array(Schema.String),
  modelCount: Schema.Number,
  updateState: Schema.optionalKey(ServerProviderUpdateState),
});
export type FwaiProviderInstanceSummary = typeof FwaiProviderInstanceSummary.Type;

/** A sensitive value is never shown, only that one is stored. */
export const FwaiProviderEnvironmentValue = Schema.Union([
  Schema.String,
  Schema.Struct({ stored: Schema.Boolean }),
]);

/** One instance in full: the settable fields `fwai_provider_update` takes, as they are now. */
export const FwaiProviderInstanceDetail = Schema.Struct({
  ...FwaiProviderInstanceSummary.fields,
  canInstall: Schema.Boolean,
  canAuthenticate: Schema.Boolean,
  configurableProviders: Schema.Boolean,
  config: Schema.Record(Schema.String, Schema.Unknown),
  environment: Schema.Record(Schema.String, FwaiProviderEnvironmentValue),
  models: Schema.Array(
    Schema.Struct({
      slug: Schema.String,
      name: Schema.String,
      isCustom: Schema.Boolean,
      isDefault: Schema.optionalKey(Schema.Boolean),
    }),
  ),
});
export type FwaiProviderInstanceDetail = typeof FwaiProviderInstanceDetail.Type;

export const FwaiProviderListResult = Schema.Struct({
  instances: Schema.optionalKey(Schema.Array(FwaiProviderInstanceSummary)),
  instance: Schema.optionalKey(FwaiProviderInstanceDetail),
  /** Drivers a new instance can use. */
  drivers: Schema.optionalKey(Schema.Array(ProviderDriverKind)),
  defaultModelSelection: Schema.optionalKey(Schema.NullOr(ModelSelection)),
  registry: Schema.optionalKey(Schema.Array(AcpRegistrySearchAgent)),
  acpProviders: Schema.optionalKey(Schema.Array(AcpRegistryConfigurableProvider)),
});
export type FwaiProviderListResult = typeof FwaiProviderListResult.Type;

// ── fwai_provider_update ─────────────────────────────────────────────────────

/** A value for one environment variable: plain text, a `request_secret` reference, or null to remove. */
export const FwaiProviderEnvironmentWrite = Schema.NullOr(
  Schema.Union([
    Schema.String.check(Schema.isMaxLength(16_384)),
    Schema.Struct({ secretRef: SecretRef, prefix: Schema.optionalKey(Schema.String) }),
  ]),
);

export const FwaiProviderFields = Schema.Struct({
  enabled: Schema.optionalKey(Schema.Boolean),
  displayName: Schema.optionalKey(Schema.NullOr(Schema.String.check(Schema.isMaxLength(128)))),
  accentColor: Schema.optionalKey(Schema.NullOr(Schema.String.check(Schema.isMaxLength(64)))),
  environment: Schema.optionalKey(
    Schema.Record(ProviderInstanceEnvironmentVariableName, FwaiProviderEnvironmentWrite),
  ),
  config: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
});
export type FwaiProviderFields = typeof FwaiProviderFields.Type;

export const FwaiProviderUpdateInput = Schema.Struct({
  action: Schema.Literals([
    "create",
    "update",
    "remove",
    "refresh",
    "acp_set_provider",
    "acp_disable_provider",
  ]),
  instanceId: Schema.optionalKey(ProviderInstanceId),
  driver: Schema.optionalKey(ProviderDriverKind),
  fields: Schema.optionalKey(FwaiProviderFields),
  projectId: Schema.optionalKey(ProjectId),
  providerId: Schema.optionalKey(ProviderToolText),
  apiType: Schema.optionalKey(ProviderToolText),
  baseUrl: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(2_048))),
  headers: Schema.optionalKey(
    Schema.Record(ProviderToolText, Schema.String.check(Schema.isMaxLength(8_192))),
  ),
});
export type FwaiProviderUpdateInput = typeof FwaiProviderUpdateInput.Type;

export const FwaiProviderUpdateResult = Schema.Struct({
  instance: Schema.optionalKey(FwaiProviderInstanceDetail),
  instances: Schema.optionalKey(Schema.Array(FwaiProviderInstanceSummary)),
  removed: Schema.optionalKey(ProviderInstanceId),
  acpProvider: Schema.optionalKey(
    Schema.Struct({ providerId: Schema.String, configured: Schema.Boolean }),
  ),
});
export type FwaiProviderUpdateResult = typeof FwaiProviderUpdateResult.Type;

// ── fwai_provider_install ────────────────────────────────────────────────────

export const FwaiProviderInstallInput = Schema.Struct({
  action: Schema.Literals(["status", "install", "cancel", "uninstall", "upgrade"]),
  instanceId: Schema.optionalKey(ProviderInstanceId),
  agentId: Schema.optionalKey(AcpAgentId),
  operationId: Schema.optionalKey(ProviderToolText),
});
export type FwaiProviderInstallInput = typeof FwaiProviderInstallInput.Type;

export const FwaiProviderInstallResult = Schema.Struct({
  instanceId: Schema.optionalKey(ProviderInstanceId),
  installed: Schema.optionalKey(Schema.Boolean),
  version: Schema.optionalKey(Schema.NullOr(Schema.String)),
  /** The CLI download or vendor script, for drivers fwai installs itself. */
  install: Schema.optionalKey(Schema.NullOr(ProviderInstallState)),
  /** A one-click upgrade's progress. */
  updateState: Schema.optionalKey(Schema.NullOr(ServerProviderUpdateState)),
  agentId: Schema.optionalKey(AcpAgentId),
  prepared: Schema.optionalKey(AcpRegistryPrepareResult),
  removed: Schema.optionalKey(Schema.Boolean),
});
export type FwaiProviderInstallResult = typeof FwaiProviderInstallResult.Type;

// ── fwai_provider_auth ───────────────────────────────────────────────────────

/** A credential field's value: as written, or a `request_secret` ref so it never passes the model. */
const FwaiProviderCredentialValue = Schema.Union([
  Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(16_384)),
  Schema.Struct({ secretRef: SecretRef }),
]);

/** For `respond`: what the flow's current interaction asks for. */
export const FwaiProviderAuthResponse = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("browser"),
    action: Schema.Literals(["accept", "decline"]),
  }),
  Schema.Struct({
    type: Schema.Literal("terminal"),
    data: Schema.String.check(Schema.isMaxLength(4_096)),
  }),
  Schema.Struct({
    type: Schema.Literal("credentials"),
    values: Schema.Record(ProviderToolText, FwaiProviderCredentialValue).check(
      Schema.isMaxProperties(16),
    ),
  }),
]);
export type FwaiProviderAuthResponse = typeof FwaiProviderAuthResponse.Type;

export const FwaiProviderAuthInput = Schema.Struct({
  action: Schema.Literals([
    "status",
    "sign_in",
    "respond",
    "complete",
    "cancel",
    "sign_out",
    "gateway_status",
    "gateway_sign_in",
    "gateway_sign_out",
  ]),
  instanceId: Schema.optionalKey(ProviderInstanceId),
  methodId: Schema.optionalKey(ProviderToolText),
  flowId: Schema.optionalKey(ProviderToolText),
  interactionId: Schema.optionalKey(ProviderToolText),
  response: Schema.optionalKey(FwaiProviderAuthResponse),
  callbackUrl: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(16_384))),
  server: Schema.optionalKey(McpServerName),
});
export type FwaiProviderAuthInput = typeof FwaiProviderAuthInput.Type;

export const FwaiProviderAuthResult = Schema.Struct({
  instanceId: Schema.optionalKey(ProviderInstanceId),
  auth: Schema.optionalKey(ServerProviderAuth),
  /** The sign-in this tool started, if any: its link, device code or prompt. */
  flow: Schema.optionalKey(Schema.NullOr(ProviderAuthState)),
  /** `sign_in`: the user's app opened the sign-in page itself; otherwise give them the link. */
  opened: Schema.optionalKey(Schema.Boolean),
  /** `gateway_sign_in`: a Sign in card is shown in this thread for the user to finish. */
  card: Schema.optionalKey(Schema.Boolean),
  signedOut: Schema.optionalKey(Schema.Boolean),
  gateway: Schema.optionalKey(McpGatewayServers),
  server: Schema.optionalKey(Schema.String),
  /** `gateway_sign_in`: fwai already holds this server's sign-in; no card was needed. */
  completed: Schema.optionalKey(Schema.Boolean),
});
export type FwaiProviderAuthResult = typeof FwaiProviderAuthResult.Type;

// ── fwai_provider_feedback ───────────────────────────────────────────────────

export const FwaiProviderFeedbackInput = Schema.Struct({
  threadId: Schema.optionalKey(ThreadId),
  reason: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(4_000))),
});
export type FwaiProviderFeedbackInput = typeof FwaiProviderFeedbackInput.Type;

export const FwaiProviderFeedbackResult = Schema.Struct({
  threadId: ThreadId,
  feedbackId: TrimmedNonEmptyString,
});
export type FwaiProviderFeedbackResult = typeof FwaiProviderFeedbackResult.Type;
