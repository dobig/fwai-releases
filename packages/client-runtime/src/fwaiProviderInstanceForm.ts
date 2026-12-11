// fwai: the add/edit provider instance logic web's wizard keeps in its components
// (AddProviderInstanceDialog, ProviderSettingsForm), shared so mobile adds, edits and removes
// instances with the same result. fwaiProviderInstanceForm.test.ts in apps/web checks it still
// matches web's field derivation.
import {
  acceptsSecretReference,
  defaultInstanceIdForDriver,
  isManagedDriverAllowed,
  isManagedSettingPath,
  isSecretReference,
  isSecretSetting,
  ProviderDriverKind,
  resolveOfficialAcpRegistryIconUrl,
  resolveProviderInstanceEnabled,
  type AcpRegistryPrepareResult,
  type AcpRegistrySearchAgent,
  type ManagedPolicySummary,
  type ProviderInstanceConfig,
  type ProviderInstanceId,
  type ProviderInstanceMutation,
  type ProviderSettingsFormAnnotation,
  type ProviderSettingsFormControl,
  type ProviderSettingsFormOption,
  type ProviderSettingsFormSchemaAnnotation,
} from "@t3tools/contracts";
import type { ProviderClientDefinition } from "@t3tools/provider-core/client";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { mFallback, msg, type M, type Msg } from "gt-i18n";

import { providerClients } from "./providerClients.ts";
import { deriveAvailableInstanceId, deriveInstanceId } from "./providerInstanceIds.ts";

export type { ProviderClientDefinition };

export const ACP_REGISTRY_DRIVER = ProviderDriverKind.make("acpRegistry");
const CODEX_DRIVER = ProviderDriverKind.make("codex");
const INSTANCE_ID_PATTERN = /^[a-zA-Z][a-zA-Z0-9_-]*$/;

/** Drivers offered in the add flow: every registered one but the ACP Registry, which is searched. */
export function addableProviderDrivers(
  policy: ManagedPolicySummary | undefined,
): ReadonlyArray<ProviderClientDefinition> {
  return providerClients.definitions.filter(
    (definition) =>
      definition.driverKind !== ACP_REGISTRY_DRIVER &&
      isManagedDriverAllowed(policy, definition.driverKind),
  );
}

/** Registry agents a first-class driver already covers; search results leave them out. */
export const FIRST_CLASS_ACP_REGISTRY_AGENT_IDS: ReadonlySet<string> = new Set(
  providerClients.definitions.flatMap((definition) => definition.acpRegistryAgentIds ?? []),
);

export function isConfiguredAcpRegistryAgent(
  instances: Readonly<Record<string, ProviderInstanceConfig>>,
  agentId: string,
): boolean {
  return Object.values(instances).some((instance) => {
    if (instance.driver !== ACP_REGISTRY_DRIVER) return false;
    const config = configRecord(instance.config);
    return config.source !== "local" && config.agentId === agentId;
  });
}

/** The config of an instance for a prepared registry agent, as web's wizard writes it. */
export function acpRegistryAgentConfig(
  agent: Pick<AcpRegistrySearchAgent, "icon">,
  prepared: Pick<AcpRegistryPrepareResult, "agentId">,
): Record<string, unknown> {
  const registryIconUrl = resolveOfficialAcpRegistryIconUrl(agent.icon);
  return {
    agentId: prepared.agentId,
    distribution: "auto",
    ...(registryIconUrl ? { registryIconUrl } : {}),
  };
}

/** The registry agent whose managed files the host may uninstall once this instance is removed. */
export function removedAcpRegistryAgentId(instance: ProviderInstanceConfig): string | null {
  if (instance.driver !== ACP_REGISTRY_DRIVER) return null;
  const config = configRecord(instance.config);
  if (config.source === "local") return null;
  return typeof config.agentId === "string" && config.agentId ? config.agentId : null;
}

/** Codex and Claude run before they are configured, so their default ids are always taken. */
export function reservedProviderInstanceIds(
  instances: Readonly<Record<string, ProviderInstanceConfig>>,
): ReadonlySet<string> {
  return new Set(["codex", "claudeAgent", ...Object.keys(instances)]);
}

export function suggestProviderInstanceId(
  definition: ProviderClientDefinition,
  label: string,
  existing: ReadonlySet<string>,
): string {
  const driver = definition.driverKind;
  const fallback = driver === ACP_REGISTRY_DRIVER ? `${driver}_custom` : driver;
  return deriveAvailableInstanceId(
    (candidate) =>
      candidate === definition.label ? fallback : deriveInstanceId(driver, candidate) || fallback,
    label,
    existing,
  );
}

export function providerInstanceIdError(
  id: string,
  existing: ReadonlySet<string>,
  resolve: M = mFallback,
): string | null {
  if (id.length === 0) return resolve(msg("Instance ID is required."));
  if (id.length > 64) return resolve(msg("Instance ID must be 64 characters or fewer."));
  if (!INSTANCE_ID_PATTERN.test(id)) {
    return resolve(
      msg("Instance ID must start with a letter and use only letters, digits, '-', or '_'."),
    );
  }
  if (existing.has(id)) return resolve(msg`An instance named '${{ id }}' already exists.`);
  return null;
}

function configRecord(config: unknown): Record<string, unknown> {
  return config !== null && typeof config === "object" ? (config as Record<string, unknown>) : {};
}

export function readProviderConfigString(config: unknown, key: string): string {
  const value = configRecord(config)[key];
  return typeof value === "string" ? value : "";
}

export function readProviderConfigBoolean(
  config: unknown,
  key: string,
  defaultValue = false,
): boolean {
  const value = configRecord(config)[key];
  return typeof value === "boolean" ? value : defaultValue;
}

export interface ProviderInstanceFieldModel {
  readonly key: string;
  readonly control: ProviderSettingsFormControl;
  readonly label: string;
  readonly description?: string | undefined;
  readonly placeholder?: string | undefined;
  readonly clearWhenEmpty: "omit" | "persist";
  /** Kept in the host's secret store: a saved value comes back redacted and never shows. */
  readonly secret?: boolean | undefined;
  readonly defaultBooleanValue?: boolean | undefined;
  readonly accepts: (value: string) => boolean;
  readonly options?: ReadonlyArray<ProviderSettingsFormOption> | undefined;
}

type FieldSchema = ProviderClientDefinition["settingsSchema"]["fields"][string];

function fieldAnnotations(fieldSchema: FieldSchema) {
  return Schema.resolveAnnotationsKey(fieldSchema) ?? Schema.resolveAnnotations(fieldSchema);
}

function fieldAnnotationString(
  fieldSchema: FieldSchema,
  key: "title" | "description",
): string | undefined {
  const value = fieldAnnotations(fieldSchema)?.[key];
  return typeof value === "string" ? value : undefined;
}

function formAnnotation(fieldSchema: FieldSchema): ProviderSettingsFormAnnotation {
  return fieldAnnotations(fieldSchema)?.providerSettingsForm ?? {};
}

function titleizeFieldKey(key: string): string {
  return key
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[-_]+/g, " ")
    .replace(/^./, (char) => char.toUpperCase());
}

// Field text authored in the registered provider packages and contracts, keyed by that English as
// web's ProviderSettingsForm does; text not listed shows as authored.
const PROVIDER_FIELD_TEXT: ReadonlyMap<string, string | Msg> = new Map([
  ["Binary path", msg("Binary path")],
  ["CODEX_HOME path", msg("CODEX_HOME path")],
  ["Shadow home path", msg("Shadow home path")],
  ["Launch arguments", msg("Launch arguments")],
  ["CLAUDE_CONFIG_DIR path", msg("CLAUDE_CONFIG_DIR path")],
  ["Auto-compact after", msg("Auto-compact after")],
  ["Compact idle threads", msg("Compact idle threads")],
  ["Sign-in method", msg("Sign-in method")],
  ["API key", msg("API key")],
  ["GCP project", msg("GCP project")],
  ["GCP location", msg("GCP location")],
  ["ACP source", msg("ACP source")],
  ["Registry agent ID", msg("Registry agent ID")],
  ["Executable override", msg("Executable override")],
  ["Authentication method", msg("Authentication method")],
  [
    "Path to the Codex binary used by this instance.",
    msg("Path to the Codex binary used by this instance."),
  ],
  ["Custom Codex home and config directory.", msg("Custom Codex home and config directory.")],
  [
    "Account-specific Codex home. Keeps auth.json separate while sharing state from CODEX_HOME.",
    msg(
      "Account-specific Codex home. Keeps auth.json separate while sharing state from CODEX_HOME.",
    ),
  ],
  [
    "Additional CLI arguments passed to codex app-server on session start.",
    msg("Additional CLI arguments passed to codex app-server on session start."),
  ],
  [
    "Path to the Claude binary used by this instance.",
    msg("Path to the Claude binary used by this instance."),
  ],
  [
    "Custom Claude home and config directory. Keeps .claude.json and .claude separate.",
    msg("Custom Claude home and config directory. Keeps .claude.json and .claude separate."),
  ],
  [
    "Additional CLI arguments passed on session start.",
    msg("Additional CLI arguments passed on session start."),
  ],
  [
    "Compact after 100,000 to 1,000,000 tokens. Leave empty to use Claude's default.",
    msg("Compact after 100,000 to 1,000,000 tokens. Leave empty to use Claude's default."),
  ],
  [
    "When to compact an idle thread over 200,000 tokens: after you return, just before its prompt cache expires, or never. Overrides the default in Providers > Advanced.",
    msg(
      "When to compact an idle thread over 200,000 tokens: after you return, just before its prompt cache expires, or never. Overrides the default in Providers > Advanced.",
    ),
  ],
  [
    "Google account and Gemini Enterprise use your existing plan. Gemini API key and Agent Platform charge per use to your key or Google Cloud project.",
    msg(
      "Google account and Gemini Enterprise use your existing plan. Gemini API key and Agent Platform charge per use to your key or Google Cloud project.",
    ),
  ],
  [
    "Gemini or Vertex AI express key. Stored separately on the host.",
    msg("Gemini or Vertex AI express key. Stored separately on the host."),
  ],
  [
    "Required for Gemini Enterprise. Agent Platform uses it when no API key is set.",
    msg("Required for Gemini Enterprise. Agent Platform uses it when no API key is set."),
  ],
  [
    "Region for Gemini Enterprise or Agent Platform.",
    msg("Region for Gemini Enterprise or Agent Platform."),
  ],
  [
    "Custom ACP executable. Leave empty to select automatically.",
    msg("Custom ACP executable. Leave empty to select automatically."),
  ],
  [
    "Agent identifier from the official ACP Registry, for example 'devin'.",
    msg("Agent identifier from the official ACP Registry, for example 'devin'."),
  ],
  [
    "Executable on this environment. For registry agents, this overrides the distribution executable while keeping its arguments and environment.",
    msg(
      "Executable on this environment. For registry agents, this overrides the distribution executable while keeping its arguments and environment.",
    ),
  ],
  [
    "Optional ACP authentication method ID. By default, the first agent-managed method is selected.",
    msg(
      "Optional ACP authentication method ID. By default, the first agent-managed method is selected.",
    ),
  ],
  [
    "Path to the fx binary. All fx instances on this machine share its fx login.",
    msg("Path to the fx binary. All fx instances on this machine share its fx login."),
  ],
  ["Path to the Kiro CLI binary.", msg("Path to the Kiro CLI binary.")],
  ["Stored separately on the host.", msg("Stored separately on the host.")],
  ["e.g. --chrome", msg("e.g. --chrome")],
  ["e.g. 300000", msg("e.g. 300000")],
  ["Optional", msg({ context: "placeholder of an optional settings field" })`Optional`],
  ["Automatic", msg({ context: "placeholder, chosen automatically when empty" })`Automatic`],
  ["Registry default", msg("Registry default")],
  ["When you return", msg("When you return")],
  ["Before the cache expires (beta)", msg("Before the cache expires (beta)")],
  ["Never", msg({ context: "option, never compact idle threads" })`Never`],
  ["Use default", msg("Use default")],
  ["Google account", msg("Google account")],
  ["Gemini API key", msg("Gemini API key")],
  ["Local command", msg("Local command")],
]);

function providerFieldText(text: string, resolve: M): string {
  const entry = PROVIDER_FIELD_TEXT.get(text);
  return entry === undefined ? text : resolve(entry);
}

/** An unset select shows, and acts as, its first option. */
export function readProviderSelectValue(
  config: unknown,
  key: string,
  options: ReadonlyArray<ProviderSettingsFormOption> | undefined,
): string {
  return readProviderConfigString(config, key) || (options?.[0]?.value ?? "");
}

function hasConfiguredValue(config: unknown, key: string): boolean {
  const value = configRecord(config)[key];
  return value !== undefined && value !== "";
}

/**
 * The settings fields of a driver in schema order. A `visibleWhen` field is hidden only while
 * empty, so a leftover value stays visible and clearable.
 */
export function providerInstanceFields(
  definition: ProviderClientDefinition,
  value: unknown,
  resolve: M = mFallback,
): ReadonlyArray<ProviderInstanceFieldModel> {
  const isLocalAcp =
    definition.driverKind === ACP_REGISTRY_DRIVER &&
    readProviderConfigString(value, "source") === "local";
  const schemaAnnotation: ProviderSettingsFormSchemaAnnotation =
    Schema.resolveAnnotations(definition.settingsSchema)?.providerSettingsFormSchema ?? {};
  const order = new Map((schemaAnnotation.order ?? []).map((key, index) => [key, index] as const));
  const fields = definition.settingsSchema.fields;
  return Object.keys(fields)
    .map((key, index) => ({ key, rank: order.get(key) ?? order.size + index }))
    .sort((left, right) => left.rank - right.rank)
    .flatMap(({ key }) => {
      const fieldSchema = fields[key]!;
      const form = formAnnotation(fieldSchema);
      if (form.hidden) return [];
      const visibleWhen = form.visibleWhen;
      const controller = visibleWhen === undefined ? undefined : fields[visibleWhen.field];
      if (
        visibleWhen !== undefined &&
        !hasConfiguredValue(value, key) &&
        !visibleWhen.values.includes(
          readProviderSelectValue(
            value,
            visibleWhen.field,
            controller && formAnnotation(controller).options,
          ),
        )
      ) {
        return [];
      }
      if (isLocalAcp && key !== "source" && key !== "commandPath") return [];
      const localCommand = isLocalAcp && key === "commandPath";
      const title = fieldAnnotationString(fieldSchema, "title");
      const description = fieldAnnotationString(fieldSchema, "description");
      const decode = Schema.decodeUnknownOption(fieldSchema as Schema.Decoder<unknown>);
      const defaultValue = decode(undefined);
      return [
        {
          key,
          control: form.control ?? "text",
          label: localCommand
            ? resolve(msg("Executable"))
            : title !== undefined
              ? providerFieldText(title, resolve)
              : titleizeFieldKey(key),
          ...(localCommand
            ? { description: resolve(msg("Executable name or path on this environment.")) }
            : description !== undefined
              ? { description: providerFieldText(description, resolve) }
              : {}),
          ...(localCommand
            ? { placeholder: resolve(msg("e.g. dsh")) }
            : form.placeholder !== undefined
              ? { placeholder: providerFieldText(form.placeholder, resolve) }
              : {}),
          clearWhenEmpty: form.clearWhenEmpty ?? "omit",
          ...(isSecretSetting(fieldSchema) || acceptsSecretReference(fieldSchema)
            ? { secret: true }
            : {}),
          ...(form.control === "switch"
            ? {
                defaultBooleanValue:
                  Option.isSome(defaultValue) && typeof defaultValue.value === "boolean"
                    ? defaultValue.value
                    : undefined,
              }
            : {}),
          accepts: (text: string) => Option.isSome(decode(text)),
          ...(form.control === "select" && form.options
            ? {
                options: form.options.map((option) => ({
                  ...option,
                  label: providerFieldText(option.label, resolve),
                })),
              }
            : {}),
        } satisfies ProviderInstanceFieldModel,
      ];
    });
}

/** The config with one field changed; an empty "omit" field, or a rejected string, is dropped. */
export function nextProviderInstanceConfig(
  config: unknown,
  field: ProviderInstanceFieldModel,
  value: string | boolean,
): Record<string, unknown> {
  const next = { ...configRecord(config) };
  if (typeof value === "boolean") {
    if (field.clearWhenEmpty === "omit" && value === (field.defaultBooleanValue ?? false)) {
      delete next[field.key];
    } else {
      next[field.key] = value;
    }
    return next;
  }
  if (field.clearWhenEmpty === "omit" && value.trim().length === 0) delete next[field.key];
  else if (field.accepts(value)) next[field.key] = value;
  return next;
}

/** Config keys the administrator's policy pins for this driver; they show but cannot change. */
export function managedProviderConfigKeys(
  policy: ManagedPolicySummary | undefined,
  driver: ProviderDriverKind,
): ReadonlySet<string> {
  const paths = policy?.limits?.providers?.lockedInstanceFields?.[driver] ?? [];
  return new Set(
    paths.flatMap((path) => (path.startsWith("config.") ? [path.slice("config.".length)] : [])),
  );
}

export function isManagedProviderInstance(
  policy: ManagedPolicySummary | undefined,
  instanceId: string,
): boolean {
  return policy !== undefined && isManagedSettingPath(policy, `providerInstances.${instanceId}`);
}

/**
 * A driver's default instance runs without configuration, so it is edited but never removed. A
 * driver without one (the ACP Registry) can have an instance at that id, which removes as any other.
 */
export function canRemoveProviderInstance(
  policy: ManagedPolicySummary | undefined,
  definition: Pick<ProviderClientDefinition, "driverKind" | "hasDefaultInstance">,
  instanceId: ProviderInstanceId,
): boolean {
  return (
    (definition.hasDefaultInstance === false ||
      instanceId !== defaultInstanceIdForDriver(definition.driverKind)) &&
    !isManagedProviderInstance(policy, instanceId)
  );
}

/** Whether an instance runs; one never configured follows its driver's default (fx, Kiro and Antigravity start off). */
export function providerInstanceEnabled(
  configured: ProviderInstanceConfig | undefined,
  driver: ProviderDriverKind,
): boolean {
  return resolveProviderInstanceEnabled(configured ?? { driver });
}

/** A saved secret reaches clients redacted or as a reference to a secret provider. */
export function hasStoredSecret(value: unknown): boolean {
  return isSecretReference(value) || (typeof value === "string" && value.length > 0);
}

/**
 * The config after a secret field's draft changes. Typed text replaces the secret; an empty draft
 * puts back what was saved (the server keeps a secret sent back redacted), or leaves the key out
 * once the saved secret was cleared or there was none.
 */
export function nextSecretFieldConfig(input: {
  readonly config: Record<string, unknown>;
  readonly field: ProviderInstanceFieldModel;
  readonly saved: unknown;
  readonly draft: string;
}): Record<string, unknown> {
  if (input.draft.length > 0)
    return nextProviderInstanceConfig(input.config, input.field, input.draft);
  const next = { ...input.config };
  if (hasStoredSecret(input.saved)) next[input.field.key] = input.saved;
  else delete next[input.field.key];
  return next;
}

export interface ProviderInstanceDraft {
  readonly label: string;
  readonly config: Record<string, unknown>;
}

/** A new instance, as web's wizard saves it: enabled, and Codex using its existing setup. */
export function planProviderInstanceCreate(input: {
  readonly driver: ProviderDriverKind;
  readonly instanceId: ProviderInstanceId;
  readonly draft: ProviderInstanceDraft;
}): ProviderInstanceMutation {
  const config =
    input.driver === CODEX_DRIVER
      ? { ...input.draft.config, setupMode: "existing" }
      : input.draft.config;
  const label = input.draft.label.trim();
  return {
    operation: "create",
    instanceId: input.instanceId,
    instance: {
      driver: input.driver,
      enabled: true,
      ...(label ? { displayName: label } : {}),
      ...(Object.keys(config).length > 0 ? { config } : {}),
    },
  };
}

/** An edit that keeps every field the form doesn't show (accent color, environment, models). */
export function planProviderInstanceUpdate(input: {
  readonly instanceId: ProviderInstanceId;
  readonly current: ProviderInstanceConfig;
  readonly draft: ProviderInstanceDraft;
  readonly enabled: boolean;
}): ProviderInstanceMutation {
  const { displayName: _displayName, config: _config, enabled: _enabled, ...rest } = input.current;
  const label = input.draft.label.trim();
  return {
    operation: "upsert",
    instanceId: input.instanceId,
    instance: {
      ...rest,
      enabled: input.enabled,
      ...(label ? { displayName: label } : {}),
      ...(Object.keys(input.draft.config).length > 0 ? { config: input.draft.config } : {}),
    },
  };
}
