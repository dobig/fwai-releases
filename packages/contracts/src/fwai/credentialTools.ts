import * as Schema from "effect/Schema";

import {
  EnvironmentId,
  IsoDateTime,
  ProjectId,
  SecretRef,
  ThreadId,
  TrimmedNonEmptyString,
  TurnItemId,
} from "../baseSchemas.ts";
import {
  IssueTrackerAccountId,
  IssueTrackerConnection,
  IssueTrackerConnectionList,
} from "../issue.ts";
import { TextGeneratorKind, UsageLimitSourceConfig } from "../settings.ts";
import {
  SourceControlDiscoveryStatus,
  SourceControlProviderAuthStatus,
  SourceControlProviderKind,
} from "../sourceControl.ts";
import {
  VaultDomains,
  VaultEntryId,
  VaultEntryKind,
  VaultEntryName,
  VaultEntrySummary,
  VaultListResult,
  VaultScope,
  VaultSyncStatus,
} from "./vault.ts";

/**
 * fwai: what agents pass and get back from `fwai_vault` and `fwai_credentials`. A secret goes
 * in as a value or a `request_secret` ref and never comes back: reads show `{ stored }` only.
 */
export const FwaiSecretInput = Schema.Union([
  Schema.Struct({ value: Schema.String.check(Schema.isMinLength(1)) }),
  Schema.Struct({ secretRef: SecretRef }),
]);
export type FwaiSecretInput = typeof FwaiSecretInput.Type;

export const FwaiStoredSecret = Schema.Struct({ stored: Schema.Boolean });
export type FwaiStoredSecret = typeof FwaiStoredSecret.Type;

const FWAI_VAULT_TOOL_ACTIONS = [
  "list",
  "create",
  "update",
  "delete",
  "restore_previous",
  "sync_status",
  "sync_join",
  "sync_leave",
  "sync_turn_off",
  "sync_rotate",
  "sync_revoke",
  "approvals",
  "answer_approval",
] as const;
export const FwaiVaultToolAction = Schema.Literals(FWAI_VAULT_TOOL_ACTIONS);
export type FwaiVaultToolAction = typeof FwaiVaultToolAction.Type;

/** Fields of a new or changed entry; omitted fields keep their value, `username: null` clears it. */
export const FwaiVaultToolEntry = Schema.Struct({
  name: Schema.optional(VaultEntryName),
  kind: Schema.optional(VaultEntryKind),
  username: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  domains: Schema.optional(VaultDomains),
  scope: Schema.optional(VaultScope),
  value: Schema.optional(FwaiSecretInput),
});
export type FwaiVaultToolEntry = typeof FwaiVaultToolEntry.Type;

export const FwaiVaultToolInput = Schema.Struct({
  action: FwaiVaultToolAction,
  id: Schema.optional(VaultEntryId),
  entry: Schema.optional(FwaiVaultToolEntry),
  syncEnvironmentId: Schema.optional(EnvironmentId),
  threadId: Schema.optional(ThreadId),
  requestId: Schema.optional(TurnItemId),
  decision: Schema.optional(Schema.Literals(["allow", "deny"])),
});
export type FwaiVaultToolInput = typeof FwaiVaultToolInput.Type;

/** Another account's run waiting for the owner to allow one use of an entry. */
export const FwaiVaultPendingApproval = Schema.Struct({
  threadId: ThreadId,
  requestId: TurnItemId,
  entryId: VaultEntryId,
  entryName: VaultEntryName,
  requestedByAccountId: TrimmedNonEmptyString,
  requestedAt: IsoDateTime,
});
export type FwaiVaultPendingApproval = typeof FwaiVaultPendingApproval.Type;

export const FwaiVaultToolResult = Schema.Union([
  VaultListResult,
  Schema.Struct({ entry: VaultEntrySummary }),
  Schema.Struct({ deleted: VaultEntryId }),
  Schema.Struct({ sync: VaultSyncStatus }),
  Schema.Struct({ approvals: Schema.Array(FwaiVaultPendingApproval) }),
  Schema.Struct({ answered: Schema.Literals(["allow", "deny"]) }),
]);
export type FwaiVaultToolResult = typeof FwaiVaultToolResult.Type;

const FWAI_CREDENTIALS_TOOL_ACTIONS = [
  "read",
  "source_control_token",
  "source_control_sign_in_start",
  "source_control_sign_in_wait",
  "source_control_sign_in_cancel",
  "source_control_sign_out",
  "source_control_account",
  "source_control_setting",
  "speech_key",
  "text_generator",
  "usage_limit_source",
  "issue_tracker_connect",
  "issue_tracker_bind",
] as const;
export const FwaiCredentialsToolAction = Schema.Literals(FWAI_CREDENTIALS_TOOL_ACTIONS);
export type FwaiCredentialsToolAction = typeof FwaiCredentialsToolAction.Type;

const FWAI_SPEECH_PROVIDERS = ["openai", "xai", "openrouter", "elevenlabs"] as const;
export const FwaiSpeechProvider = Schema.Literals(FWAI_SPEECH_PROVIDERS);
export type FwaiSpeechProvider = typeof FwaiSpeechProvider.Type;

export const FwaiTextGeneratorFields = Schema.Struct({
  kind: TextGeneratorKind,
  label: Schema.optional(TrimmedNonEmptyString),
  baseUrl: TrimmedNonEmptyString,
  enabled: Schema.optional(Schema.Boolean),
});
export type FwaiTextGeneratorFields = typeof FwaiTextGeneratorFields.Type;

export const FwaiUsageLimitSourceFields = Schema.Struct({
  kind: UsageLimitSourceConfig.fields.kind,
  label: Schema.optional(TrimmedNonEmptyString),
  url: TrimmedNonEmptyString,
  enabled: Schema.optional(Schema.Boolean),
});
export type FwaiUsageLimitSourceFields = typeof FwaiUsageLimitSourceFields.Type;

export const FwaiCredentialsToolInput = Schema.Struct({
  action: FwaiCredentialsToolAction,
  /** A source control kind, a speech provider or an issue tracker, per action. */
  provider: Schema.optional(TrimmedNonEmptyString),
  host: Schema.optional(TrimmedNonEmptyString),
  /** A host's CLI login to use; `null` follows the CLI's active one. */
  account: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  enabled: Schema.optional(Schema.Boolean),
  /** A source control host's setting, from `read`'s `settings`. */
  field: Schema.optional(TrimmedNonEmptyString),
  /** A setting that is not secret; `null` clears it. */
  value: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  /** The token or key; `null` removes the saved one. Omitted on an update keeps it. */
  secret: Schema.optional(Schema.NullOr(FwaiSecretInput)),
  id: Schema.optional(TrimmedNonEmptyString),
  textGenerator: Schema.optional(Schema.NullOr(FwaiTextGeneratorFields)),
  usageLimitSource: Schema.optional(Schema.NullOr(FwaiUsageLimitSourceFields)),
  accountId: Schema.optional(IssueTrackerAccountId),
  addAccount: Schema.optional(Schema.Boolean),
  fields: Schema.optional(Schema.Record(Schema.String, TrimmedNonEmptyString)),
  projectId: Schema.optional(ProjectId),
  binding: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        scope: TrimmedNonEmptyString,
        additionalScopes: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
      }),
    ),
  ),
});
export type FwaiCredentialsToolInput = typeof FwaiCredentialsToolInput.Type;

export const FwaiSourceControlCredentials = Schema.Struct({
  kind: SourceControlProviderKind,
  label: TrimmedNonEmptyString,
  cli: SourceControlDiscoveryStatus,
  auth: Schema.Struct({
    status: SourceControlProviderAuthStatus,
    account: Schema.optional(TrimmedNonEmptyString),
    host: Schema.optional(TrimmedNonEmptyString),
    detail: Schema.optional(TrimmedNonEmptyString),
  }),
  appSignIn: Schema.Boolean,
  accounts: Schema.Array(
    Schema.Struct({
      host: TrimmedNonEmptyString,
      account: TrimmedNonEmptyString,
      active: Schema.Boolean,
      authenticated: Schema.Boolean,
      error: Schema.optional(TrimmedNonEmptyString),
      environmentVariable: Schema.optional(TrimmedNonEmptyString),
    }),
  ),
  /** Hosts with a token saved in Settings; absent where the host takes none. */
  tokenHosts: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
  /** Hosts signed in through the forge's app. */
  signInHosts: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
  /** Per host, the CLI login chosen instead of the active one, and whether the host is on. */
  hosts: Schema.optional(
    Schema.Record(
      Schema.String,
      Schema.Struct({ account: Schema.optional(TrimmedNonEmptyString), enabled: Schema.Boolean }),
    ),
  ),
  /** The host's own settings: a secret shows `{ stored }`, any other field its value. */
  settings: Schema.optional(
    Schema.Record(Schema.String, Schema.Union([FwaiStoredSecret, Schema.String])),
  ),
});
export type FwaiSourceControlCredentials = typeof FwaiSourceControlCredentials.Type;

export const FwaiCredentialsView = Schema.Struct({
  sourceControl: Schema.Array(FwaiSourceControlCredentials),
  speech: Schema.Record(Schema.String, FwaiStoredSecret),
  textGenerators: Schema.Record(
    Schema.String,
    Schema.Struct({ ...FwaiTextGeneratorFields.fields, apiKey: FwaiStoredSecret }),
  ),
  usageLimitSources: Schema.Record(
    Schema.String,
    Schema.Struct({ ...FwaiUsageLimitSourceFields.fields, managementKey: FwaiStoredSecret }),
  ),
  issueTrackers: IssueTrackerConnectionList,
});
export type FwaiCredentialsView = typeof FwaiCredentialsView.Type;

export const FwaiCredentialsToolResult = Schema.Union([
  FwaiCredentialsView,
  Schema.Struct({
    signIn: Schema.Struct({
      userCode: TrimmedNonEmptyString,
      verificationUri: TrimmedNonEmptyString,
      expiresAt: Schema.Number,
    }),
  }),
  Schema.Struct({ signedIn: TrimmedNonEmptyString }),
  /** The sign-in is still waiting for the user; call wait again. */
  Schema.Struct({ waiting: Schema.Literal(true) }),
  Schema.Struct({ issueTracker: IssueTrackerConnection }),
  Schema.Struct({ ok: Schema.Literal(true) }),
]);
export type FwaiCredentialsToolResult = typeof FwaiCredentialsToolResult.Type;
