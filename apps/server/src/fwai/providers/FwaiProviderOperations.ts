// fwai: what the `fwai_provider_*` MCP tools do, over the services Settings → Providers
// uses. ACP provider configuration, ACP sign-out and feedback uploads repeat the few lines ws.ts
// keeps in its RPC handlers, so upstream's handlers stay as they are.
import {
  type AcpRegistryOperationError,
  type FwaiProviderAuthInput,
  type FwaiProviderAuthResult,
  type FwaiProviderFeedbackResult,
  type FwaiProviderFields,
  type FwaiProviderInstallInput,
  type FwaiProviderInstallResult,
  type FwaiProviderInstanceDetail,
  type FwaiProviderInstanceSummary,
  type FwaiProviderListInput,
  type FwaiProviderListResult,
  type FwaiProviderUpdateInput,
  type FwaiProviderUpdateResult,
  isSecretReference,
  OrchestratorMcpFailure,
  type ProjectId,
  ProviderDriverKind,
  type ProviderInstanceConfig,
  type ProviderInstanceId,
  type ProviderInstanceEnvironmentVariable,
  type ProviderAuthResponse,
  type ProviderSetupError,
  type ProviderInstallState,
  type ServerProvider,
  type ServerSettings,
  type ThreadId,
} from "@t3tools/contracts";
import * as AcpRegistrySupport from "@t3tools/provider-acp-registry/server/AcpRegistrySupport";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { ServerConfig } from "../../config.ts";
import * as McpSignIn from "../../mcpApps/McpSignIn.ts";
import * as ProviderSessionManager from "../../orchestration-v2/ProviderSessionManager.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import * as ManagedProviders from "../../policy/managedProviders.ts";
import * as ProjectService from "../../project/ProjectService.ts";
import { BUILT_IN_DRIVERS } from "../../provider/builtInDrivers.ts";
import * as ProviderAuthService from "../../provider/ProviderAuthService.ts";
import * as ProviderInstallation from "../../provider/providerInstallation.ts";
import * as ProviderInstanceRegistry from "../../provider/ProviderInstanceRegistry.ts";
import * as ProviderMaintenanceRunner from "../../provider/providerMaintenanceRunner.ts";
import * as ProviderRegistry from "../../provider/ProviderRegistry.ts";
import * as SecretRequests from "../../secrets/SecretRequests.ts";
import * as Settings from "../../serverSettings.ts";

const ACP_REGISTRY = ProviderDriverKind.make("acpRegistry");
/** Drivers whose CLI fwai downloads or installs with the vendor's script. */
const INSTALLABLE = new Set(["codex", "claudeAgent", "antigravity"]);
/** How long a read waits for a stream's current value, or an upgrade for an early answer. */
const CURRENT_VALUE_WAIT = "2 seconds";

const failure = (message: string, code: OrchestratorMcpFailure["code"] = "orchestration_error") =>
  new OrchestratorMcpFailure({ code, message });
const invalid = (message: string) => failure(message, "invalid_request");
const setupFailure = (error: ProviderSetupError) => failure(error.detail);
const acpFailure = (error: AcpRegistryOperationError) => failure(error.message);
const settingsFailure = () => failure("Could not read or save this environment's settings.");

const record = (value: unknown): Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

const require = <A>(value: A | undefined, name: string) =>
  value === undefined
    ? Effect.fail(invalid(`This action needs \`${name}\`.`))
    : Effect.succeed(value);

// ── reading ──────────────────────────────────────────────────────────────────

const summaryOf = (provider: ServerProvider): FwaiProviderInstanceSummary => ({
  instanceId: provider.instanceId,
  driver: provider.driver,
  ...(provider.displayName === undefined ? {} : { displayName: provider.displayName }),
  ...(provider.accentColor === undefined ? {} : { accentColor: provider.accentColor }),
  enabled: provider.enabled,
  installed: provider.installed,
  version: provider.version,
  status: provider.status,
  auth: provider.auth,
  ...(provider.message === undefined ? {} : { message: provider.message }),
  ...(() => {
    const model = provider.models.find((candidate) => candidate.isDefault === true);
    return model === undefined ? {} : { defaultModel: model.slug };
  })(),
  customModels: provider.models.filter((model) => model.isCustom).map((model) => model.slug),
  modelCount: provider.models.length,
  ...(provider.updateState === undefined ? {} : { updateState: provider.updateState }),
});

/** An instance's variables as an agent sees them: a sensitive or vault value only as stored. */
const environmentView = (environment: ReadonlyArray<ProviderInstanceEnvironmentVariable> = []) =>
  Object.fromEntries(
    environment.map((variable) => [
      variable.name,
      variable.sensitive || isSecretReference(variable.value)
        ? {
            stored:
              isSecretReference(variable.value) ||
              variable.value !== "" ||
              variable.valueRedacted === true,
          }
        : variable.value,
    ]),
  );

const driverOf = (driver: ProviderDriverKind) =>
  BUILT_IN_DRIVERS.find((candidate) => candidate.driverKind === driver);

const NOT_CHECKED = "1970-01-01T00:00:00.000Z";

/** Each driver's config decoder, by driver. */
const configDecoders: ReadonlyMap<
  string,
  (config: unknown) => Effect.Effect<unknown, Schema.SchemaError>
> = new Map(
  BUILT_IN_DRIVERS.map((driver) => [
    driver.driverKind as string,
    Schema.decodeUnknownEffect(driver.configSchema),
  ]),
);

/** The driver's whole config, defaults filled in, so every settable key shows; secrets redacted. */
const configView = Effect.fn("FwaiProviderOperations.configView")(function* (
  driver: ProviderDriverKind,
  stored: unknown,
) {
  const decode = configDecoders.get(driver);
  if (decode === undefined) return record(stored);
  const decoded = yield* decode(stored ?? {}).pipe(Effect.option);
  const view = Option.isSome(decoded) ? record(decoded.value) : record(stored);
  // Settings saves a driver's legacy `enabled` key as the instance's own switch, so the key only
  // ever decodes to its default here; the instance's `enabled` is the real one.
  const { enabled: _enabled, ...rest } = view;
  return rest;
});

const snapshotOf = Effect.fn("FwaiProviderOperations.snapshotOf")(function* (
  instanceId: ProviderInstanceId,
) {
  const providers = yield* (yield* ProviderRegistry.ProviderRegistry).getProviders;
  return providers.find((provider) => provider.instanceId === instanceId);
});

const pendingSnapshot = (instanceId: ProviderInstanceId, entry: ProviderInstanceConfig) =>
  ({
    instanceId,
    driver: entry.driver,
    ...(entry.displayName === undefined ? {} : { displayName: entry.displayName }),
    ...(entry.accentColor === undefined ? {} : { accentColor: entry.accentColor }),
    enabled: entry.enabled ?? true,
    installed: false,
    version: null,
    status: entry.enabled === false ? "disabled" : "warning",
    auth: { status: "unknown" },
    message: "Not checked yet. Refresh it or read it again shortly.",
    models: [],
    slashCommands: [],
    skills: [],
    checkedAt: NOT_CHECKED,
  }) as unknown as ServerProvider;

const installState = Effect.fn("FwaiProviderOperations.installState")(function* (
  instanceId: ProviderInstanceId,
  driver: ProviderDriverKind,
) {
  if (!INSTALLABLE.has(driver)) return null;
  const installation = yield* ProviderInstallation.ProviderInstallation;
  const first = yield* Stream.runHead(installation.subscribe({ instanceId })).pipe(
    Effect.timeoutOption(CURRENT_VALUE_WAIT),
    Effect.mapError(setupFailure),
  );
  return Option.getOrNull(Option.flatten(first));
});

/**
 * Installed as Settings shows it: the probe's answer, or for the default command the CLI fwai
 * installed, which a disabled instance is never probed for.
 */
const withInstallation = Effect.fn("FwaiProviderOperations.withInstallation")(function* (
  provider: ServerProvider,
  config: unknown,
  known?: ProviderInstallState | null,
) {
  if (provider.installed || !INSTALLABLE.has(provider.driver)) return provider;
  const binaryPath = record(config).binaryPath;
  if (typeof binaryPath === "string" && binaryPath.trim() !== "") return provider;
  const state =
    known !== undefined
      ? known
      : yield* installState(provider.instanceId, provider.driver).pipe(
          Effect.orElseSucceed(() => null),
        );
  if (state?.installedVersion == null) return provider;
  return {
    ...provider,
    installed: true,
    version: provider.version ?? state.installedVersion,
  } satisfies ServerProvider;
});

const detailOf = Effect.fn("FwaiProviderOperations.detailOf")(function* (
  instanceId: ProviderInstanceId,
) {
  const settings = yield* Settings.ServerSettingsService;
  const current = yield* settings.getSettings.pipe(Effect.mapError(settingsFailure));
  const view = Settings.redactServerSettingsForClient(current, {
    secretReferences: true,
    httpUsageLimitSources: true,
  });
  const snapshot = yield* snapshotOf(instanceId);
  const entry = view.providerInstances[instanceId];
  if (snapshot === undefined && entry === undefined) {
    return yield* failure(`No provider instance ${instanceId}.`, "provider_unavailable");
  }
  const provider = yield* withInstallation(
    snapshot ?? pendingSnapshot(instanceId, entry!),
    entry?.config,
  );
  return {
    ...summaryOf(provider),
    canInstall: provider.setup?.canInstall ?? INSTALLABLE.has(provider.driver),
    canAuthenticate: provider.setup?.canAuthenticate ?? false,
    configurableProviders: provider.configurableProviders === true,
    config: yield* configView(provider.driver, entry?.config),
    environment: environmentView(entry?.environment),
    models: provider.models.map((model) => ({
      slug: model.slug,
      name: model.name,
      isCustom: model.isCustom,
      ...(model.isDefault === undefined ? {} : { isDefault: model.isDefault }),
    })),
  } satisfies FwaiProviderInstanceDetail;
});

const summaries = Effect.fn("FwaiProviderOperations.summaries")(function* (
  entries: ServerSettings["providerInstances"],
) {
  const providers = yield* (yield* ProviderRegistry.ProviderRegistry).getProviders;
  return yield* Effect.forEach(
    providers,
    (provider) =>
      Effect.map(withInstallation(provider, entries[provider.instanceId]?.config), summaryOf),
    { concurrency: "unbounded" },
  );
});

/** An ACP agent's session manager, as AcpRegistrySessions finds it for the WebSocket handlers. */
const acpManager = Effect.fn("FwaiProviderOperations.acpManager")(function* (
  instanceId: ProviderInstanceId,
) {
  const registry = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
  const instance = yield* registry.getInstance(instanceId);
  if (instance === undefined) {
    return yield* failure(`No provider instance ${instanceId}.`, "provider_unavailable");
  }
  if (instance.acpSessionManagement === undefined) {
    return yield* invalid(`${instanceId} is not an ACP agent.`);
  }
  return { instance, manager: instance.acpSessionManagement };
});

const acpProject = Effect.fn("FwaiProviderOperations.acpProject")(function* (
  instanceId: ProviderInstanceId | undefined,
  projectId: ProjectId | undefined,
) {
  const id = yield* require(instanceId, "instanceId");
  const found = yield* (yield* ProjectService.ProjectService)
    .getById(yield* require(projectId, "projectId"))
    .pipe(Effect.mapError(() => failure("The project could not be read.")));
  if (Option.isNone(found)) return yield* invalid(`Project ${projectId} was not found.`);
  const project = found.value;
  const { instance, manager } = yield* acpManager(id);
  const snapshot = yield* instance.snapshot.getSnapshot;
  if (snapshot.configurableProviders !== true) {
    return yield* invalid("This ACP agent does not offer provider configuration.");
  }
  return { instanceId: id, cwd: project.workspaceRoot, manager };
});

export const list = Effect.fn("FwaiProviderOperations.list")(function* (
  input: FwaiProviderListInput,
) {
  const action = input.action ?? "instances";
  if (action === "registry") {
    const catalog = yield* AcpRegistrySupport.AcpRegistryCatalog;
    const found = yield* catalog
      .search({ query: input.query ?? "", limit: 25 })
      .pipe(
        Effect.mapError((error) =>
          acpFailure(AcpRegistrySupport.toAcpRegistryOperationError(error)),
        ),
      );
    return { registry: found.agents } satisfies FwaiProviderListResult;
  }
  if (action === "acp_providers") {
    const { cwd, manager } = yield* acpProject(input.instanceId, input.projectId);
    const listed = yield* manager.listProviders(cwd).pipe(Effect.mapError(acpFailure));
    return { acpProviders: listed.providers } satisfies FwaiProviderListResult;
  }
  if (input.instanceId !== undefined) {
    return { instance: yield* detailOf(input.instanceId) } satisfies FwaiProviderListResult;
  }
  const settings = yield* (yield* Settings.ServerSettingsService).getSettings.pipe(
    Effect.mapError(settingsFailure),
  );
  return {
    instances: yield* summaries(settings.providerInstances),
    drivers: BUILT_IN_DRIVERS.map((driver) => driver.driverKind),
    defaultModelSelection: settings.defaultModelSelection,
  } satisfies FwaiProviderListResult;
});

// ── configuring ──────────────────────────────────────────────────────────────

const environmentWith = Effect.fn("FwaiProviderOperations.environmentWith")(function* (
  existing: ReadonlyArray<ProviderInstanceEnvironmentVariable>,
  changes: NonNullable<FwaiProviderFields["environment"]>,
  projectId: ProjectId | undefined,
) {
  const next = new Map(existing.map((variable) => [variable.name as string, variable]));
  const secretRequests = yield* SecretRequests.SecretRequests;
  for (const [name, value] of Object.entries(changes)) {
    if (value === null) {
      next.delete(name);
    } else if (typeof value === "string") {
      next.set(name, { name, value, sensitive: false });
    } else {
      if (projectId === undefined) {
        return yield* invalid("A `secretRef` can only be used from the thread that asked for it.");
      }
      const secret = yield* secretRequests
        .consume({ ref: value.secretRef, projectId })
        .pipe(Effect.mapError((error) => invalid(error.message)));
      next.set(name, { name, value: (value.prefix ?? "") + secret, sensitive: true });
    }
  }
  return [...next.values()];
});

/** `fields` applied to `entry`: a null clears a name, colour, variable or config key. */
const applyFields = Effect.fn("FwaiProviderOperations.applyFields")(function* (
  entry: ProviderInstanceConfig,
  fields: FwaiProviderFields,
  projectId: ProjectId | undefined,
) {
  const { displayName, accentColor, environment, ...rest } = entry;
  const text = (value: string | null | undefined, previous: string | undefined) =>
    value === undefined
      ? previous
      : value === null || value.trim() === ""
        ? undefined
        : value.trim();
  const name = text(fields.displayName, displayName);
  const color = text(fields.accentColor, accentColor);
  const variables =
    fields.environment === undefined
      ? environment
      : yield* environmentWith(environment ?? [], fields.environment, projectId);
  const config =
    fields.config === undefined
      ? entry.config
      : Object.fromEntries(
          Object.entries({ ...record(entry.config), ...fields.config }).filter(
            ([, value]) => value !== null,
          ),
        );
  const decode = configDecoders.get(entry.driver);
  if (decode !== undefined && fields.config !== undefined) {
    const decoded = yield* decode(config).pipe(Effect.result);
    if (decoded._tag === "Failure") {
      return yield* invalid(
        `That config does not fit the ${entry.driver} driver; read the instance for its keys.`,
      );
    }
  }
  return {
    ...rest,
    ...(name === undefined ? {} : { displayName: name }),
    ...(color === undefined ? {} : { accentColor: color }),
    ...(variables === undefined || variables.length === 0 ? {} : { environment: variables }),
    ...(fields.enabled === undefined ? {} : { enabled: fields.enabled }),
    ...(config === undefined ? {} : { config }),
  } satisfies ProviderInstanceConfig;
});

const saveInstance = Effect.fn("FwaiProviderOperations.saveInstance")(function* (
  operation: "create" | "upsert",
  instanceId: ProviderInstanceId,
  instance: ProviderInstanceConfig,
) {
  const settings = yield* Settings.ServerSettingsService;
  yield* settings
    .updateProviderInstance({ operation, instanceId, instance })
    .pipe(Effect.mapError(settingsFailure));
  yield* (yield* ProviderRegistry.ProviderRegistry).refreshInstance(instanceId);
  return yield* detailOf(instanceId);
});

const acpSetProvider = Effect.fn("FwaiProviderOperations.acpSetProvider")(function* (
  input: FwaiProviderUpdateInput,
) {
  const { instanceId, cwd, manager } = yield* acpProject(input.instanceId, input.projectId);
  const providerId = yield* require(input.providerId, "providerId");
  const apiType = yield* require(input.apiType, "apiType");
  const baseUrl = yield* require(input.baseUrl, "baseUrl");
  if (input.headers !== undefined && Object.keys(input.headers).length > 32) {
    return yield* invalid("ACP provider configuration accepts at most 32 headers.");
  }
  const listed = yield* manager.listProviders(cwd).pipe(Effect.mapError(acpFailure));
  const provider = listed.providers.find((candidate) => candidate.providerId === providerId);
  if (provider === undefined || !provider.supported.includes(apiType)) {
    return yield* invalid(`Provider ${providerId} does not support ${apiType}.`);
  }
  yield* (yield* ProviderSessionManager.ProviderSessionManagerV2)
    .closeInstance(instanceId)
    .pipe(
      Effect.mapError(() =>
        failure("Could not stop live sessions before updating the ACP provider."),
      ),
    );
  yield* manager
    .setProvider({
      cwd,
      providerId,
      apiType,
      baseUrl,
      ...(input.headers === undefined ? {} : { headers: input.headers }),
    })
    .pipe(Effect.mapError(acpFailure));
  yield* (yield* ProviderRegistry.ProviderRegistry).refreshInstance(instanceId);
  return { acpProvider: { providerId, configured: true } } satisfies FwaiProviderUpdateResult;
});

const acpDisableProvider = Effect.fn("FwaiProviderOperations.acpDisableProvider")(function* (
  input: FwaiProviderUpdateInput,
) {
  const { instanceId, cwd, manager } = yield* acpProject(input.instanceId, input.projectId);
  const providerId = yield* require(input.providerId, "providerId");
  const listed = yield* manager.listProviders(cwd).pipe(Effect.mapError(acpFailure));
  const provider = listed.providers.find((candidate) => candidate.providerId === providerId);
  if (provider === undefined || provider.required) {
    return yield* invalid(
      provider === undefined
        ? `Provider ${providerId} was not advertised by the ACP agent.`
        : `Provider ${providerId} is required and cannot be disabled.`,
    );
  }
  yield* (yield* ProviderSessionManager.ProviderSessionManagerV2)
    .closeInstance(instanceId)
    .pipe(
      Effect.mapError(() =>
        failure("Could not stop live sessions before disabling the ACP provider."),
      ),
    );
  yield* manager.disableProvider({ cwd, providerId }).pipe(Effect.mapError(acpFailure));
  yield* (yield* ProviderRegistry.ProviderRegistry).refreshInstance(instanceId);
  return { acpProvider: { providerId, configured: false } } satisfies FwaiProviderUpdateResult;
});

export const update = Effect.fn("FwaiProviderOperations.update")(function* (
  input: FwaiProviderUpdateInput,
  callerProjectId: ProjectId | undefined,
) {
  const settings = yield* Settings.ServerSettingsService;
  const registry = yield* ProviderRegistry.ProviderRegistry;
  switch (input.action) {
    case "refresh": {
      if (input.instanceId === undefined) {
        return {
          instances: (yield* registry.refresh()).map(summaryOf),
        } satisfies FwaiProviderUpdateResult;
      }
      yield* registry.refreshInstance(input.instanceId);
      return { instance: yield* detailOf(input.instanceId) } satisfies FwaiProviderUpdateResult;
    }
    case "acp_set_provider":
      return yield* acpSetProvider(input);
    case "acp_disable_provider":
      return yield* acpDisableProvider(input);
    case "create": {
      const instanceId = yield* require(input.instanceId, "instanceId");
      const driver = yield* require(input.driver, "driver");
      if (driverOf(driver) === undefined) {
        return yield* invalid(`Unknown driver ${driver}; list the instances for the drivers here.`);
      }
      const blocked = ManagedProviders.disallowedDriverReason(settings.managedPolicy, driver);
      if (blocked !== undefined) return yield* failure(blocked, "capability_denied");
      const current = yield* settings.getSettings.pipe(Effect.mapError(settingsFailure));
      if (
        Object.hasOwn(current.providerInstances, instanceId) ||
        (yield* snapshotOf(instanceId)) !== undefined
      ) {
        return yield* invalid(`Provider instance ${instanceId} already exists; update it instead.`);
      }
      const instance = yield* applyFields({ driver }, input.fields ?? {}, callerProjectId);
      return {
        instance: yield* saveInstance("create", instanceId, instance),
      } satisfies FwaiProviderUpdateResult;
    }
    case "update": {
      const instanceId = yield* require(input.instanceId, "instanceId");
      const fields = yield* require(input.fields, "fields");
      const current = yield* settings.getSettings.pipe(Effect.mapError(settingsFailure));
      const snapshot = yield* snapshotOf(instanceId);
      const entry =
        current.providerInstances[instanceId] ??
        (snapshot === undefined
          ? undefined
          : ({ driver: snapshot.driver } as ProviderInstanceConfig));
      if (entry === undefined) {
        return yield* failure(`No provider instance ${instanceId}.`, "provider_unavailable");
      }
      const instance = yield* applyFields(entry, fields, callerProjectId);
      return {
        instance: yield* saveInstance("upsert", instanceId, instance),
      } satisfies FwaiProviderUpdateResult;
    }
    case "remove": {
      const instanceId = yield* require(input.instanceId, "instanceId");
      const current = yield* settings.getSettings.pipe(Effect.mapError(settingsFailure));
      if (!Object.hasOwn(current.providerInstances, instanceId)) {
        return yield* invalid(
          (yield* snapshotOf(instanceId)) === undefined
            ? `No provider instance ${instanceId}.`
            : `${instanceId} is a built-in instance with nothing saved; disable it instead.`,
        );
      }
      yield* settings
        .updateProviderInstance({ operation: "remove", instanceId })
        .pipe(Effect.mapError(settingsFailure));
      return { removed: instanceId } satisfies FwaiProviderUpdateResult;
    }
  }
});

// ── installing ───────────────────────────────────────────────────────────────

/** The registry agent an ACP Registry instance runs, so install and uninstall can name it. */
const registryAgentOf = Effect.fn("FwaiProviderOperations.registryAgentOf")(function* (
  instanceId: ProviderInstanceId,
) {
  const current = yield* (yield* Settings.ServerSettingsService).getSettings.pipe(
    Effect.mapError(settingsFailure),
  );
  const entry = current.providerInstances[instanceId];
  if (entry?.driver !== ACP_REGISTRY) return undefined;
  const agentId = record(entry.config).agentId;
  return typeof agentId === "string" && agentId.trim() !== "" ? agentId.trim() : undefined;
});

const installStatus = Effect.fn("FwaiProviderOperations.installStatus")(function* (
  instanceId: ProviderInstanceId,
) {
  const snapshot = yield* snapshotOf(instanceId);
  if (snapshot === undefined) {
    return yield* failure(`No provider instance ${instanceId}.`, "provider_unavailable");
  }
  const settings = yield* (yield* Settings.ServerSettingsService).getSettings.pipe(
    Effect.mapError(settingsFailure),
  );
  const install = yield* installState(instanceId, snapshot.driver);
  const provider = yield* withInstallation(
    snapshot,
    settings.providerInstances[instanceId]?.config,
    install,
  );
  return {
    instanceId,
    installed: provider.installed,
    version: provider.version,
    install,
    updateState: provider.updateState ?? null,
  } satisfies FwaiProviderInstallResult;
});

const prepareAgent = Effect.fn("FwaiProviderOperations.prepareAgent")(function* (agentId: string) {
  const settings = yield* Settings.ServerSettingsService;
  const blocked = ManagedProviders.disallowedDriverReason(settings.managedPolicy, ACP_REGISTRY);
  if (blocked !== undefined) return yield* failure(blocked, "capability_denied");
  const catalog = yield* AcpRegistrySupport.AcpRegistryCatalog;
  const prepared = yield* catalog
    .prepare({ agentId })
    .pipe(
      Effect.mapError((error) => acpFailure(AcpRegistrySupport.toAcpRegistryOperationError(error))),
    );
  return { agentId: prepared.agentId, prepared } satisfies FwaiProviderInstallResult;
});

const uninstallAgent = Effect.fn("FwaiProviderOperations.uninstallAgent")(function* (
  agentId: string,
) {
  const catalog = yield* AcpRegistrySupport.AcpRegistryCatalog;
  const result = yield* catalog
    .uninstallManagedBinary({ agentId })
    .pipe(
      Effect.mapError((error) => acpFailure(AcpRegistrySupport.toAcpRegistryOperationError(error))),
    );
  return { agentId: result.agentId, removed: result.removed } satisfies FwaiProviderInstallResult;
});

/** Starts a one-click upgrade; a quick refusal comes back, a long upgrade reports its progress. */
const upgrade = Effect.fn("FwaiProviderOperations.upgrade")(function* (
  instanceId: ProviderInstanceId,
) {
  const provider = yield* snapshotOf(instanceId);
  if (provider === undefined) {
    return yield* failure(`No provider instance ${instanceId}.`, "provider_unavailable");
  }
  const runner = yield* ProviderMaintenanceRunner.ProviderMaintenanceRunner;
  const running = yield* runner
    .updateProvider({ provider: provider.driver, instanceId })
    .pipe(Effect.forkDetach);
  const early = yield* Fiber.join(running).pipe(
    Effect.timeoutOption(CURRENT_VALUE_WAIT),
    Effect.result,
  );
  if (early._tag === "Failure") return yield* failure(early.failure.reason);
  return yield* installStatus(instanceId);
});

export const install = Effect.fn("FwaiProviderOperations.install")(function* (
  input: FwaiProviderInstallInput,
) {
  const installation = yield* ProviderInstallation.ProviderInstallation;
  if (input.agentId !== undefined && input.instanceId === undefined) {
    if (input.action === "install") return yield* prepareAgent(input.agentId);
    if (input.action === "uninstall") return yield* uninstallAgent(input.agentId);
    return yield* invalid(
      "With `agentId`, use install or uninstall; other actions take `instanceId`.",
    );
  }
  const instanceId = yield* require(input.instanceId, "instanceId");
  switch (input.action) {
    case "status":
      return yield* installStatus(instanceId);
    case "install": {
      const agentId = yield* registryAgentOf(instanceId);
      if (agentId !== undefined) return yield* prepareAgent(agentId);
      const state = yield* installation.start({ instanceId }).pipe(Effect.mapError(setupFailure));
      return { instanceId, install: state } satisfies FwaiProviderInstallResult;
    }
    case "cancel": {
      const operationId = yield* require(input.operationId, "operationId");
      const state = yield* installation
        .cancel({ instanceId, operationId })
        .pipe(Effect.mapError(setupFailure));
      return { instanceId, install: state } satisfies FwaiProviderInstallResult;
    }
    case "uninstall": {
      const agentId = yield* registryAgentOf(instanceId);
      if (agentId !== undefined) return yield* uninstallAgent(agentId);
      const state = yield* installation.remove({ instanceId }).pipe(Effect.mapError(setupFailure));
      return { instanceId, install: state } satisfies FwaiProviderInstallResult;
    }
    case "upgrade":
      return yield* upgrade(instanceId);
  }
});

// ── signing in ───────────────────────────────────────────────────────────────

/** The sign-in flows a thread starts belong to it, so its later calls see and finish them. */
export const authOwner = (threadId: ThreadId | undefined) =>
  `fwai-mcp:${threadId ?? "environment"}`;

const authStatus = Effect.fn("FwaiProviderOperations.authStatus")(function* (
  instanceId: ProviderInstanceId,
  owner: string,
) {
  const provider = yield* snapshotOf(instanceId);
  if (provider === undefined) {
    return yield* failure(`No provider instance ${instanceId}.`, "provider_unavailable");
  }
  const registry = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
  const instance = yield* registry.getInstance(instanceId);
  const auth = yield* ProviderAuthService.ProviderAuthService;
  const flow =
    instance?.auth === undefined
      ? null
      : Option.getOrNull(
          Option.flatten(
            yield* Stream.runHead(auth.subscribe({ instanceId }, owner)).pipe(
              Effect.timeoutOption(CURRENT_VALUE_WAIT),
              Effect.orElseSucceed(() => Option.none()),
            ),
          ),
        );
  return { instanceId, auth: provider.auth, flow } satisfies FwaiProviderAuthResult;
});

/** ACP agents without their own sign-in controller sign out through their session manager. */
const acpSignOut = Effect.fn("FwaiProviderOperations.acpSignOut")(function* (
  instanceId: ProviderInstanceId,
) {
  const { instance, manager } = yield* acpManager(instanceId);
  const snapshot = yield* instance.snapshot.getSnapshot;
  if (snapshot.auth.canLogout !== true) {
    return yield* invalid("This ACP agent does not offer sign-out.");
  }
  yield* (yield* ProviderSessionManager.ProviderSessionManagerV2)
    .closeInstance(instanceId)
    .pipe(Effect.mapError(() => failure("Could not stop live sessions before signing out.")));
  yield* manager.logout((yield* ServerConfig).cwd).pipe(Effect.mapError(acpFailure));
});

/**
 * Every action but `sign_in` and `gateway_sign_in`, which the user's own app runs (the tool asks
 * it), on flows `owner` started.
 */
export const auth = Effect.fn("FwaiProviderOperations.auth")(function* (
  input: FwaiProviderAuthInput,
  owner: string,
  /** `respond`'s answer as the flow takes it; it spends any secret refs, so it runs last. */
  resolveResponse?: Effect.Effect<
    ProviderAuthResponse,
    OrchestratorMcpFailure,
    SecretRequests.SecretRequests
  >,
) {
  const signIn = yield* McpSignIn.McpSignIn;
  const mcpFailure = (error: { readonly detail?: string; readonly message: string }) =>
    failure(error.detail ?? error.message);
  switch (input.action) {
    case "gateway_status":
      return {
        gateway: yield* signIn.gatewayServers.pipe(Effect.mapError(settingsFailure)),
      } satisfies FwaiProviderAuthResult;
    case "gateway_sign_in":
      return yield* invalid("A gateway sign-in is shown as a card in the thread.");
    case "gateway_sign_out": {
      const server = yield* require(input.server, "server");
      yield* signIn.gatewaySignOut({ server }).pipe(Effect.mapError(mcpFailure));
      return { server, signedOut: true } satisfies FwaiProviderAuthResult;
    }
  }
  const instanceId = yield* require(input.instanceId, "instanceId");
  const service = yield* ProviderAuthService.ProviderAuthService;
  const registry = yield* ProviderRegistry.ProviderRegistry;
  switch (input.action) {
    case "status":
      return yield* authStatus(instanceId, owner);
    case "sign_in":
      return yield* invalid("A sign-in starts in the user's app.");
    case "respond": {
      const flowId = yield* require(input.flowId, "flowId");
      const interactionId = yield* require(input.interactionId, "interactionId");
      const resolve = yield* require(resolveResponse, "response");
      const { flow: current } = yield* authStatus(instanceId, owner);
      if (
        current?.flowId !== flowId ||
        current.interaction?.id !== interactionId ||
        current.interaction.type !== input.response?.type
      ) {
        return yield* invalid(
          "That sign-in prompt is not the one waiting now; read `status` for the current flow.",
        );
      }
      const flow = yield* service
        .respond({ instanceId, flowId, interactionId, response: yield* resolve }, owner)
        .pipe(Effect.mapError(setupFailure));
      return { instanceId, flow } satisfies FwaiProviderAuthResult;
    }
    case "complete": {
      const flow = yield* service
        .complete(
          {
            instanceId,
            flowId: yield* require(input.flowId, "flowId"),
            callbackUrl: yield* require(input.callbackUrl, "callbackUrl"),
          },
          owner,
        )
        .pipe(Effect.mapError(setupFailure));
      yield* registry.refreshInstance(instanceId);
      return { ...(yield* authStatus(instanceId, owner)), flow } satisfies FwaiProviderAuthResult;
    }
    case "cancel": {
      const flow = yield* service
        .cancel({ instanceId, flowId: yield* require(input.flowId, "flowId") }, owner)
        .pipe(Effect.mapError(setupFailure));
      return { instanceId, flow } satisfies FwaiProviderAuthResult;
    }
    case "sign_out": {
      const instance =
        yield* (yield* ProviderInstanceRegistry.ProviderInstanceRegistry).getInstance(instanceId);
      if (instance?.auth === undefined && instance?.driverKind === ACP_REGISTRY) {
        yield* acpSignOut(instanceId);
      } else {
        yield* service.logout({ instanceId }).pipe(Effect.mapError(setupFailure));
      }
      yield* registry.refreshInstance(instanceId);
      return {
        ...(yield* authStatus(instanceId, owner)),
        signedOut: true,
      } satisfies FwaiProviderAuthResult;
    }
  }
});

// ── feedback ─────────────────────────────────────────────────────────────────

/** The thread's latest provider session sends its conversation to the provider (Codex /feedback). */
export const uploadFeedback = Effect.fn("FwaiProviderOperations.uploadFeedback")(function* (
  threadId: ThreadId,
  reason: string | undefined,
) {
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const sessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
  const projection = yield* threads
    .getThreadRecords(threadId, ["providerThreads"])
    .pipe(Effect.mapError(() => failure(`Thread ${threadId} was not found.`, "thread_not_found")));
  const providerThread =
    projection.providerThreads.find(
      (candidate) => candidate.id === projection.thread.activeProviderThreadId,
    ) ?? projection.providerThreads.at(-1);
  const providerSessionId = providerThread?.providerSessionId ?? null;
  if (providerThread === undefined || providerSessionId === null) {
    return yield* invalid("No provider session has run in this thread yet.");
  }
  const runtime = Option.getOrNull(
    yield* sessions
      .get(providerSessionId)
      .pipe(Effect.mapError(() => failure("The provider session could not be read."))),
  );
  if (runtime === null) {
    return yield* invalid("The provider session is no longer running. Send a message first.");
  }
  if (runtime.uploadFeedback === undefined) {
    return yield* invalid(`Provider '${runtime.driver}' does not support feedback uploads.`);
  }
  const uploaded = yield* runtime
    .uploadFeedback({ providerThread, ...(reason === undefined ? {} : { reason }) })
    .pipe(Effect.mapError(() => failure("The provider did not accept the feedback upload.")));
  return { threadId, feedbackId: uploaded.feedbackId } satisfies FwaiProviderFeedbackResult;
});
