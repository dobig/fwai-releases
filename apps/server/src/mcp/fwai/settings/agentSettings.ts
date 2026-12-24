// fwai: the server settings agents read and change, and the fields they never reach.
import {
  DisabledSkillsProjectOverride,
  isNullableProjectSettingsOverride,
  OrchestratorMcpFailure,
  PROJECT_SCOPED_SERVER_SETTING_KEYS,
  type ProjectId,
  type ProjectScopedServerSettingKey,
  ProjectSettingsOverrides,
  ProviderInstanceId,
  ProviderOptionSelections,
  type ServerSettingsError,
  ServerSettings,
  ServerSettingsPatch,
  TrimmedNonEmptyString,
  WorktreeSubmodules,
} from "@t3tools/contracts";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { Tool } from "effect/ai";

import * as Settings from "../../../serverSettings.ts";
import { advertisedJsonSchema } from "../../advertisedJsonSchema.ts";
import { unavailable } from "../../threadAccess.ts";

const CREDENTIAL = "a credential, not changed here";
const THEME = "set by `t3_theme_set`";
const MCP = "set by `t3_mcp_server_update`";
const PROJECT = "per project: pass `projectId`";
const OFF = "off in fwai";
const GATEWAY = "fwai Gateway routing, not changed here";
const DEVICE_HOSTS = "device hosts, not changed here";

/** Patch fields agents neither read nor write here, and why. Every other patch field is theirs. */
const HIDDEN: Readonly<Record<string, string>> = {
  cloudSpeechCredentials: CREDENTIAL,
  textGenerators: CREDENTIAL,
  usageLimitSources: CREDENTIAL,
  sourceControlHosts: CREDENTIAL,
  secretProviders: OFF,
  threadGroupsEnabled: OFF,
  agentFeedback: OFF,
  mcpServers: MCP,
  removeProjectMcpServer: MCP,
  providerInstances: "provider configuration, not changed here",
  fwaiGatewayEnabled: GATEWAY,
  fwaiGatewayClaude: GATEWAY,
  fwaiGatewayCodex: GATEWAY,
  fwaiGatewayProjectId: GATEWAY,
  deviceHosts: DEVICE_HOSTS,
  easDeviceHosts: DEVICE_HOSTS,
  simlockDeviceHosts: DEVICE_HOSTS,
  defaultTheme: THEME,
  defaultThemeSetAt: THEME,
  defaultAppearance: THEME,
  defaultAppearanceSetAt: THEME,
  defaultSidebarRowLayout: THEME,
  defaultSidebarRowLayoutSetAt: THEME,
  projectSettingsOverrides: PROJECT,
  projectScriptOverrides: PROJECT,
  projectAutoPullOverrides: PROJECT,
  fwaiMergeProjectSettings: PROJECT,
  fwaiClientPreferences: "set by `fwai_client_preferences_update`",
  compactIdleThreads: "replaced by `idleCompaction`",
  backgroundActivityProfile: "replaced by `backgroundActivity`",
  migrateModelPreferences: "internal",
  deviceOnboardingCompleted: "internal",
  githubStarPromptDismissed: "internal",
};

export const HIDDEN_SETTING_KEYS: ReadonlyArray<string> = Object.keys(HIDDEN);

/** Patch-only operations and the settings they change. */
const OPERATIONS: Readonly<Record<string, ReadonlyArray<string>>> = {
  setModelFavorites: ["favorites"],
  setModelsHidden: ["providerModelPreferences"],
  setProviderModelOrder: ["providerModelPreferences"],
  setAgentMcpServerOff: ["disabledAgentMcpServers"],
};

// Settings files read these forgivingly (older spellings, unreadable values dropped); an agent's
// value is checked whole, so a bad one fails instead of saving nothing.
const StrictModelSelection = Schema.Struct({
  instanceId: ProviderInstanceId,
  model: TrimmedNonEmptyString,
  options: Schema.optionalKey(ProviderOptionSelections),
});
const nullableModelSelection = Schema.optionalKey(Schema.NullOr(StrictModelSelection));
const STRICT_MODEL_FIELDS: Schema.Struct.Fields = {
  defaultModelSelection: nullableModelSelection,
  fallbackModelSelection: nullableModelSelection,
  sourceControlWriterModelSelection: nullableModelSelection,
  reviewGuideModelSelection: nullableModelSelection,
  speechPostProcessingModelSelection: nullableModelSelection,
};
const STRICT_ENVIRONMENT_FIELDS: Schema.Struct.Fields = {
  ...STRICT_MODEL_FIELDS,
  disabledSkills: Schema.optionalKey(Schema.Array(TrimmedNonEmptyString)),
};
const STRICT_PROJECT_FIELDS: Schema.Struct.Fields = {
  ...STRICT_MODEL_FIELDS,
  textGenerationModelSelection: Schema.optionalKey(StrictModelSelection),
  worktreeSubmodules: Schema.optionalKey(WorktreeSubmodules),
  disabledSkills: Schema.optionalKey(DisabledSkillsProjectOverride),
};

const pickFields = (
  fields: Schema.Struct.Fields,
  keys: ReadonlyArray<string>,
  strict: Schema.Struct.Fields,
): Schema.Struct.Fields =>
  Object.fromEntries(keys.map((key) => [key, strict[key] ?? fields[key]!]));

const ENVIRONMENT_FIELDS: ReadonlyArray<string> = Object.keys(ServerSettingsPatch.fields).filter(
  (key) => !(key in HIDDEN),
);
const ENVIRONMENT_FIELD_SET: ReadonlySet<string> = new Set(ENVIRONMENT_FIELDS);
const PROJECT_FIELDS: ReadonlyArray<ProjectScopedServerSettingKey> =
  PROJECT_SCOPED_SERVER_SETTING_KEYS.filter((key) => key !== "mcpServers");
const PROJECT_FIELD_SET: ReadonlySet<string> = new Set(PROJECT_FIELDS);

/** Settings a read shows: the writable fields that hold a value. */
const SHOWN_FIELDS = ENVIRONMENT_FIELDS.filter((key) => key in ServerSettings.fields);

// Built from field lists at load time; values are typed by the patch they become.
type SettingsCodec = Schema.Codec<Record<string, unknown>, Record<string, unknown>>;
const environmentWriteFields = pickFields(
  ServerSettingsPatch.fields,
  ENVIRONMENT_FIELDS,
  STRICT_ENVIRONMENT_FIELDS,
);
const projectWriteFields = pickFields(
  ProjectSettingsOverrides.fields,
  PROJECT_FIELDS,
  STRICT_PROJECT_FIELDS,
);
const EnvironmentWrite = Schema.Struct(environmentWriteFields) as unknown as SettingsCodec;
const ProjectWrite = Schema.Struct(projectWriteFields) as unknown as SettingsCodec;

/** Each field's JSON Schema, keeping `null` wherever null is a value the field takes. */
const fieldSchemas = (fields: Schema.Struct.Fields) => {
  const nullable = Object.fromEntries(
    Object.entries(fields).map(([key, field]) => [
      key,
      (field as Schema.Top).annotateKey({ advertiseNull: true }),
    ]),
  );
  const { properties, $defs } = advertisedJsonSchema(
    Tool.make("settings", { parameters: Schema.Struct(nullable) }),
  ) as { properties?: Record<string, unknown>; $defs?: Record<string, unknown> };
  return { ...properties, ...($defs === undefined ? {} : { $defs }) };
};

let environmentFieldSchemas: Record<string, unknown> | undefined;
let projectFieldSchemas: Record<string, unknown> | undefined;
const environmentFields = () => (environmentFieldSchemas ??= fieldSchemas(environmentWriteFields));
const projectFields = () => (projectFieldSchemas ??= fieldSchemas(projectWriteFields));

const invalid = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });

/** A save the administrator's policy refuses says so; any other failure stays opaque. */
export const saveFailure = (error: ServerSettingsError) =>
  error.operation === "write-managed-setting" || error.operation === "use-disallowed-provider"
    ? new OrchestratorMcpFailure({ code: "capability_denied", message: error.message })
    : unavailable();

const encodeSettings = Schema.encodeUnknownEffect(ServerSettings);
const encodeProjectWrite = Schema.encodeUnknownEffect(ProjectWrite);
const decodeEnvironmentWrite = Schema.decodeUnknownEffect(EnvironmentWrite);
const decodeProjectWrite = Schema.decodeUnknownEffect(ProjectWrite);
const invalidValue = (error: Schema.SchemaError) => invalid(`settings: ${error.message}`);

/** Values as JSON, secrets redacted as a client sees them; an unset value is null. */
const view = Effect.fn("FwaiAgentSettings.view")(function* (
  settings: ServerSettings,
  keys: ReadonlyArray<string>,
) {
  const redacted = Settings.redactServerSettingsForClient(settings, {
    secretReferences: true,
    httpUsageLimitSources: true,
  });
  const encoded = (yield* encodeSettings(redacted).pipe(Effect.mapError(unavailable))) as Record<
    string,
    unknown
  >;
  return Object.fromEntries(keys.map((key) => [key, encoded[key] ?? null]));
});

/** A project's stored overrides, in the shape `fwai_settings_update` takes them. */
const overridesView = Effect.fn("FwaiAgentSettings.overridesView")(function* (
  settings: ServerSettings,
  projectId: ProjectId,
) {
  const stored: Record<string, unknown> = settings.projectSettingsOverrides[projectId] ?? {};
  const defined = Object.fromEntries(
    PROJECT_FIELDS.flatMap((key) => (stored[key] === undefined ? [] : [[key, stored[key]]])),
  );
  return (yield* encodeProjectWrite(defined).pipe(Effect.mapError(unavailable))) as Record<
    string,
    unknown
  >;
});

const refuseUnknown = (
  keys: ReadonlyArray<string>,
  allowed: ReadonlySet<string>,
  scope: "environment" | "project",
) => {
  const refused = keys.filter((key) => !allowed.has(key));
  if (refused.length === 0) return Effect.void;
  const reasons = refused.map((key) => {
    const reason =
      HIDDEN[key] ??
      (scope === "project" && ENVIRONMENT_FIELD_SET.has(key)
        ? "environment-wide: omit `projectId`"
        : "not a setting; see `fwai_settings_read`'s `fields`");
    return `${key} (${reason})`;
  });
  return Effect.fail(invalid(`Cannot change ${reasons.join(", ")}.`));
};

/** The environment's writable settings, or a project's effective values and its overrides. */
export const read = Effect.fn("FwaiAgentSettings.read")(function* (
  settings: ServerSettings,
  projectId: ProjectId | undefined,
) {
  if (projectId === undefined) {
    return {
      scope: "environment" as const,
      settings: yield* view(settings, SHOWN_FIELDS),
      fields: environmentFields(),
    };
  }
  return {
    scope: "project" as const,
    settings: yield* view(resolveProjectSettings(settings, projectId).settings, PROJECT_FIELDS),
    overrides: yield* overridesView(settings, projectId),
    fields: projectFields(),
  };
});

/** The environment-wide patch for `values`, refusing fields agents do not change here. */
export const environmentPatch = Effect.fn("FwaiAgentSettings.environmentPatch")(function* (
  values: Readonly<Record<string, unknown>>,
) {
  yield* refuseUnknown(Object.keys(values), ENVIRONMENT_FIELD_SET, "environment");
  return (yield* decodeEnvironmentWrite(values).pipe(
    Effect.mapError(invalidValue),
  )) as ServerSettingsPatch;
});

/** The settings a patch with these fields changed, for the result. */
export const changedFields = (keys: ReadonlyArray<string>) => [
  ...new Set(keys.flatMap((key) => OPERATIONS[key] ?? [key])),
];

/**
 * The patch that lays `values` over a project's saved overrides and drops `reset`, applied under
 * the settings write lock (`fwaiMergeProjectSettings`).
 */
export const projectPatch = Effect.fn("FwaiAgentSettings.projectPatch")(function* (
  projectId: ProjectId,
  values: Readonly<Record<string, unknown>>,
  reset: ReadonlyArray<string>,
) {
  yield* refuseUnknown([...Object.keys(values), ...reset], PROJECT_FIELD_SET, "project");
  const cleared = Object.entries(values).flatMap(([key, value]) =>
    value === null && !isNullableProjectSettingsOverride(key as ProjectScopedServerSettingKey)
      ? [key]
      : [],
  );
  if (cleared.length > 0) {
    return yield* invalid(
      `${cleared.join(", ")} cannot be null; list ${cleared.length === 1 ? "it" : "them"} in \`reset\` to inherit the environment's value.`,
    );
  }
  const both = reset.filter((key) => key in values);
  if (both.length > 0)
    return yield* invalid(`${both.join(", ")}: give a value or reset, not both.`);
  const decoded = yield* decodeProjectWrite(values).pipe(Effect.mapError(invalidValue));
  return {
    patch: {
      projectSettingsOverrides: { [projectId]: decoded },
      fwaiMergeProjectSettings: { [projectId]: { reset: [...reset] } },
    } as ServerSettingsPatch,
    changed: [...new Set([...Object.keys(values), ...reset])],
  };
});

/** Values of `keys` after a save, as a read shows them. */
export const changedView = Effect.fn("FwaiAgentSettings.changedView")(function* (
  settings: ServerSettings,
  projectId: ProjectId | undefined,
  keys: ReadonlyArray<string>,
) {
  if (projectId === undefined) {
    return { scope: "environment" as const, settings: yield* view(settings, keys) };
  }
  return {
    scope: "project" as const,
    settings: yield* view(resolveProjectSettings(settings, projectId).settings, keys),
    overrides: yield* overridesView(settings, projectId),
  };
});
