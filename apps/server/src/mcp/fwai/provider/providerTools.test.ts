import * as NodeServices from "@effect/platform-node/NodeServices";
import { NEVER_FOR_BOTS, toolNotFound } from "../../../../testkit/fwai/FwaiBotNever.ts";
import { expect, it } from "@effect/vitest";
import {
  AuthSessionId,
  EnvironmentId,
  ProjectId,
  type ProviderAuthState,
  ProviderDriverKind,
  type ProviderInstallState,
  ProviderInstanceId,
  type ServerProvider,
  type ServerProviderUpdateState,
  ThreadId,
} from "@t3tools/contracts";
import * as AcpRegistrySupport from "@t3tools/provider-acp-registry/server/AcpRegistrySupport";
import { agentMcpToolName } from "@t3tools/shared/fwaiMcpNames";
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { McpSchema, McpServer } from "effect/ai";

import { ServerConfig } from "../../../config.ts";
import * as FwaiClientActions from "../../../fwai/clientActions/FwaiClientActions.ts";
import * as FwaiPeerLinksOff from "../../../fwai/peerLinksOff.ts";
import * as McpSignIn from "../../../mcpApps/McpSignIn.ts";
import * as ProviderSessionManager from "../../../orchestration-v2/ProviderSessionManager.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../../../project/ProjectService.ts";
import * as ProviderAuthService from "../../../provider/ProviderAuthService.ts";
import * as ProviderInstallation from "../../../provider/providerInstallation.ts";
import * as ProviderInstanceRegistry from "../../../provider/ProviderInstanceRegistry.ts";
import * as ProviderMaintenanceRunner from "../../../provider/providerMaintenanceRunner.ts";
import * as ProviderRegistry from "../../../provider/ProviderRegistry.ts";
import * as SecretRequests from "../../../secrets/SecretRequests.ts";
import * as Settings from "../../../serverSettings.ts";
import * as McpHttpServer from "../../McpHttpServer.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpSignInNotices from "../../McpSignInNotices.ts";
import { idleThreadProjection, liveThreadShell } from "../../McpToolAccess.testkit.ts";
import type { FwaiCallerRun } from "../chatBotCaller.ts";
import { COLLABORATOR_TOOL_REFUSAL } from "../collaboratorGate.ts";
import * as ProviderHandlers from "./handlers.ts";
import { FWAI_PROVIDER_TOOLS, FwaiProviderToolkit } from "./tools.ts";

/** Held below full access asks the owner; not held under 普通 is refused. */
const OWNER_OR_MISSING = /needs your owner's approval|may not do that here|permission_denied/u;

// The fwai_provider_* tools from an MCP call to the services Settings → Providers uses. Settings
// are real (in memory); the provider services are small stateful fakes that record what reached
// them, so each test reads back the state a call changed.

const threadId = ThreadId.make("thread-provider-tools");
const projectId = ProjectId.make("project:mcp-test");
const CODEX = ProviderInstanceId.make("codex");
const ACP = ProviderInstanceId.make("acp-devin");

const snapshot = (
  instanceId: ProviderInstanceId,
  driver: string,
  overrides: Partial<ServerProvider> = {},
): ServerProvider =>
  ({
    instanceId,
    driver: ProviderDriverKind.make(driver),
    enabled: true,
    installed: true,
    version: "1.0.0",
    status: "ready",
    auth: { status: "authenticated", email: "dev@acme.test", canLogout: true },
    checkedAt: "2026-12-20T00:00:00.000Z",
    setup: { canAuthenticate: true, canInstall: driver === "codex" },
    models: [
      { slug: "gpt-6", name: "GPT-6", isCustom: false, isDefault: true, capabilities: null },
      { slug: "acme-tuned", name: "acme-tuned", isCustom: true, capabilities: null },
    ],
    slashCommands: [],
    skills: [],
    ...overrides,
  }) as ServerProvider;

/**
 * An in-memory service holding only what the provider tools call. The real ones spawn vendor
 * CLIs, download binaries and open sign-in pages.
 */
const inMemory = <Id, Shape>(service: Context.Key<Id, Shape>, shape: Partial<Shape>) =>
  Layer.succeed(service, shape as Shape);

interface World {
  readonly providers: Ref.Ref<ReadonlyArray<ServerProvider>>;
  readonly install: Ref.Ref<ProviderInstallState>;
  readonly flow: Ref.Ref<ProviderAuthState>;
  readonly gatewaySignedIn: Ref.Ref<boolean>;
  readonly acpBackend: Ref.Ref<string | null>;
  readonly preparedAgents: Ref.Ref<ReadonlyArray<string>>;
  readonly feedback: Ref.Ref<ReadonlyArray<string | undefined>>;
  readonly responses: Ref.Ref<ReadonlyArray<unknown>>;
  readonly cards: Ref.Ref<ReadonlyArray<string>>;
  readonly spentSecrets: Ref.Ref<number>;
}

const World = Effect.gen(function* () {
  return {
    providers: yield* Ref.make<ReadonlyArray<ServerProvider>>([
      snapshot(CODEX, "codex"),
      snapshot(ACP, "acpRegistry", {
        configurableProviders: true,
        setup: { canAuthenticate: false, canInstall: false },
      }),
    ]),
    install: yield* Ref.make<ProviderInstallState>({
      driver: ProviderDriverKind.make("codex"),
      operationId: null,
      phase: "idle",
      downloadedBytes: 0,
      totalBytes: null,
      version: null,
      installedVersion: "1.0.0",
      canRemove: true,
      message: null,
    }),
    flow: yield* Ref.make<ProviderAuthState>({
      instanceId: CODEX,
      phase: "idle",
      flowId: null,
      authorizationUrl: null,
      expiresAt: null,
      message: null,
    }),
    gatewaySignedIn: yield* Ref.make(true),
    acpBackend: yield* Ref.make<string | null>(null),
    preparedAgents: yield* Ref.make<ReadonlyArray<string>>([]),
    feedback: yield* Ref.make<ReadonlyArray<string | undefined>>([]),
    responses: yield* Ref.make<ReadonlyArray<unknown>>([]),
    cards: yield* Ref.make<ReadonlyArray<string>>([]),
    spentSecrets: yield* Ref.make(0),
  } satisfies World;
});

const setProvider = (
  world: World,
  instanceId: ProviderInstanceId,
  patch: Partial<ServerProvider>,
) =>
  Ref.update(world.providers, (providers) =>
    providers.map((provider) =>
      provider.instanceId === instanceId ? ({ ...provider, ...patch } as ServerProvider) : provider,
    ),
  );

const fakes = (world: World) => {
  // Like the real registry: a refresh re-reads the instance from settings.
  const refreshInstance = (instanceId: ProviderInstanceId) =>
    Effect.gen(function* () {
      const settings = yield* (yield* Settings.ServerSettingsService).getSettings.pipe(
        Effect.orDie,
      );
      const entry = settings.providerInstances[instanceId];
      if (entry !== undefined) {
        const providers = yield* Ref.get(world.providers);
        const existing = providers.find((provider) => provider.instanceId === instanceId);
        const next = snapshot(instanceId, entry.driver, {
          ...existing,
          enabled: entry.enabled ?? true,
          status: entry.enabled === false ? "disabled" : "ready",
          ...(entry.displayName === undefined ? {} : { displayName: entry.displayName }),
        });
        yield* Ref.set(world.providers, [
          ...providers.filter((provider) => provider.instanceId !== instanceId),
          next,
        ]);
      } else if (instanceId !== CODEX && instanceId !== ACP) {
        yield* Ref.update(world.providers, (providers) =>
          providers.filter((provider) => provider.instanceId !== instanceId),
        );
      }
      return yield* Ref.get(world.providers);
    });
  const settingsLayer = Settings.ServerSettingsService.layerTest();
  const registry = Layer.effect(
    ProviderRegistry.ProviderRegistry,
    Effect.gen(function* () {
      const settings = yield* Settings.ServerSettingsService;
      const provided = <A, E>(effect: Effect.Effect<A, E, Settings.ServerSettingsService>) =>
        Effect.provideService(effect, Settings.ServerSettingsService, settings);
      return ProviderRegistry.ProviderRegistry.of({
        getProviders: Ref.get(world.providers),
        refresh: () => Ref.get(world.providers),
        refreshInstance: (instanceId: ProviderInstanceId) => provided(refreshInstance(instanceId)),
      } as unknown as ProviderRegistry.ProviderRegistry["Service"]);
    }),
  );
  const auth = inMemory(ProviderAuthService.ProviderAuthService, {
    start: (input, owner) =>
      Ref.updateAndGet(world.flow, (flow) => ({
        ...flow,
        phase: "waiting" as const,
        flowId: `flow-for-${owner}`,
        authorizationUrl: "https://auth.acme.test/device",
        interaction: {
          type: "deviceCode",
          id: "device",
          url: "https://auth.acme.test/device",
          userCode: "ABCD-EFGH",
        },
        ...(input.methodId === undefined ? {} : { message: input.methodId }),
      })),
    respond: (input) =>
      Ref.update(world.responses, (all) => [...all, input]).pipe(
        Effect.andThen(Ref.get(world.flow)),
      ),
    complete: () =>
      Ref.updateAndGet(world.flow, (flow) => ({ ...flow, phase: "succeeded" as const })).pipe(
        Effect.tap(() =>
          setProvider(world, CODEX, { auth: { status: "authenticated", canLogout: true } }),
        ),
      ),
    cancel: () =>
      Ref.updateAndGet(world.flow, (flow) => ({ ...flow, phase: "cancelled" as const })),
    logout: () =>
      setProvider(world, CODEX, { auth: { status: "unauthenticated" } }).pipe(
        Effect.andThen(Ref.get(world.flow)),
      ),
    subscribe: () => Stream.fromEffect(Ref.get(world.flow)),
  });
  const installation = inMemory(ProviderInstallation.ProviderInstallation, {
    start: () =>
      Ref.updateAndGet(world.install, (state) => ({
        ...state,
        operationId: "op-1",
        phase: "downloading" as const,
        downloadedBytes: 10,
        totalBytes: 100,
      })),
    cancel: () =>
      Ref.updateAndGet(world.install, (state) => ({ ...state, phase: "cancelled" as const })),
    remove: () =>
      Ref.updateAndGet(world.install, (state) => ({
        ...state,
        phase: "idle" as const,
        installedVersion: null,
        canRemove: false,
      })).pipe(Effect.tap(() => setProvider(world, CODEX, { installed: false, version: null }))),
    subscribe: () => Stream.fromEffect(Ref.get(world.install)),
  });
  const running: ServerProviderUpdateState = {
    status: "running",
    startedAt: "2026-12-20T00:00:00.000Z",
    finishedAt: null,
    message: null,
    output: null,
  } as ServerProviderUpdateState;
  const maintenance = inMemory(ProviderMaintenanceRunner.ProviderMaintenanceRunner, {
    // A real upgrade outlives the call; it reports progress on the provider's snapshot.
    updateProvider: () =>
      setProvider(world, CODEX, { updateState: running }).pipe(Effect.andThen(Effect.never)),
  });
  const acpManager = {
    listProviders: () =>
      Effect.map(Ref.get(world.acpBackend), (current) => ({
        providers: [
          {
            providerId: "openai",
            supported: ["openai"],
            required: false,
            current: current === null ? null : { apiType: "openai", baseUrl: current },
          },
        ],
      })),
    setProvider: (input: { readonly baseUrl: string }) => Ref.set(world.acpBackend, input.baseUrl),
    disableProvider: () => Ref.set(world.acpBackend, null),
    logout: () => setProvider(world, ACP, { auth: { status: "unauthenticated" } }),
  };
  const instances = inMemory(ProviderInstanceRegistry.ProviderInstanceRegistry, {
    getInstance: (instanceId) =>
      Effect.succeed(
        (instanceId === ACP
          ? {
              instanceId,
              driverKind: ProviderDriverKind.make("acpRegistry"),
              snapshot: {
                getSnapshot: Effect.succeed({
                  configurableProviders: true,
                  auth: { status: "authenticated", canLogout: true },
                }),
              },
              acpSessionManagement: acpManager,
            }
          : { instanceId, driverKind: ProviderDriverKind.make("codex"), auth: {} }) as never,
      ),
  });
  const projects = inMemory(ProjectService.ProjectService, {
    getById: () => Effect.succeedSome({ workspaceRoot: "/home/user/acme" } as never),
  });
  const catalog = inMemory(AcpRegistrySupport.AcpRegistryCatalog, {
    search: () =>
      Effect.succeed({
        agents: [
          {
            id: "devin",
            name: "Devin",
            version: "1.2.0",
            description: "Devin over ACP.",
            authors: [],
            license: null,
            website: null,
            repository: null,
            icon: null,
            distribution: "npx",
            integrity: "registry",
          },
        ],
      }),
    prepare: (input) =>
      Ref.update(world.preparedAgents, (agents) => [...agents, input.agentId]).pipe(
        Effect.as({
          agentId: input.agentId,
          version: "1.2.0",
          distribution: "binary" as const,
          prepared: true as const,
        }),
      ),
    uninstallManagedBinary: (input) =>
      Ref.update(world.preparedAgents, (agents) =>
        agents.filter((agent) => agent !== input.agentId),
      ).pipe(Effect.as({ agentId: input.agentId, removed: true })),
  });
  const sessions = inMemory(ProviderSessionManager.ProviderSessionManagerV2, {
    closeInstance: () => Effect.void,
    get: () =>
      Effect.succeedSome({
        driver: ProviderDriverKind.make("codex"),
        uploadFeedback: (input: { readonly reason?: string }) =>
          Ref.update(world.feedback, (reasons) => [...reasons, input.reason]).pipe(
            Effect.as({ feedbackId: "feedback-1" }),
          ),
      } as never),
  });
  const signIn = inMemory(McpSignIn.McpSignIn, {
    gatewayServers: Effect.map(Ref.get(world.gatewaySignedIn), (signedIn) => ({
      enabled: true,
      servers: [
        {
          name: "linear",
          summary: "",
          signIn: signedIn ? ("signed-in" as const) : ("signed-out" as const),
        },
        {
          name: "local-files",
          summary: "",
          signIn: "no-sign-in" as const,
          unavailable: "runs-locally" as const,
        },
      ],
    })) as never,
    gatewaySignOut: () => Ref.set(world.gatewaySignedIn, false),
  });
  const notices = inMemory(McpSignInNotices.McpSignInNotices, {
    announce: (_thread, server) => Ref.update(world.cards, (cards) => [...cards, server]),
  });
  const secrets = inMemory(SecretRequests.SecretRequests, {
    consume: () => Ref.update(world.spentSecrets, (n) => n + 1).pipe(Effect.as("sk-acme-secret")),
  });
  const projection = {
    ...idleThreadProjection({
      ...liveThreadShell(threadId),
      activeProviderThreadId: "provider-thread-1",
    } as never),
    providerThreads: [{ id: "provider-thread-1", providerSessionId: "provider-session-1" }],
  };
  const threads = inMemory(ThreadManagementService.ThreadManagementService, {
    // The calling run's own provider, so a test can call from a run on another one.
    getThreadShell: (id) =>
      Effect.serviceOption(McpInvocationContext.McpInvocationContext).pipe(
        Effect.map((scope) => ({
          ...liveThreadShell(id),
          providerInstanceId: Option.getOrUndefined(scope)?.thread?.providerInstanceId ?? CODEX,
        })),
      ) as never,
    getThreadRecords: () => Effect.succeed(projection as never),
  });
  return Layer.mergeAll(
    registry,
    instances,
    auth,
    installation,
    maintenance,
    projects,
    catalog,
    sessions,
    signIn,
    notices,
    secrets,
    threads,
    FwaiClientActions.layer,
    ServerConfig.layerTest("/home/user/acme", { prefix: "fwai-provider-tools-" }),
    Layer.succeed(FwaiPeerLinksOff.DisabledMcpTools, new Set<string>()),
  ).pipe(Layer.provideMerge(settingsLayer));
};

const layerTools = (world: World) =>
  McpHttpServer.toolkitRegistration(FwaiProviderToolkit, ProviderHandlers.layer).pipe(
    Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
    Layer.provideMerge(fakes(world)),
    Layer.provideMerge(NodeServices.layer),
  );

const client = McpSchema.McpServerClient.of({
  clientId: 1,
  clientCapabilities: {},
  clientInfo: { name: "provider-tools-test", version: "1.0.0" },
  protocolVersion: "2025-06-18",
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "provider-tools-test", version: "1.0.0" },
  },
  getClient: Effect.die("unused"),
});

const scopeOf = (fwaiRun?: FwaiCallerRun): McpInvocationContext.McpInvocationScope => ({
  environmentId: EnvironmentId.make("environment-provider-tools"),
  requestNamespace: "session-provider-tools",
  thread: {
    threadId,
    providerSessionId: "session-provider-tools",
    providerInstanceId: CODEX,
  },
  client: undefined,
  capabilities: new Set<McpInvocationContext.McpCapability>(["orchestration"]),
  issuedAt: 1,
  ...(fwaiRun === undefined ? {} : { fwaiRun }),
});
const owner = scopeOf();

/** The owner's run on another provider: a run never cuts off its own (the permissions design §6a item 6). */
const onAnotherProvider: McpInvocationContext.McpInvocationScope = {
  ...owner,
  thread: { ...owner.thread!, providerInstanceId: ACP },
};
const fromDesktop = scopeOf({ originClientSessionId: "session-desktop" });
const colleague = scopeOf({ actingAccountId: "mallory" });
const groupRun = scopeOf({
  originBotDeliveryId: "delivery-1",
  botDeliveryId: "delivery-1",
  groupChat: { threadId, projectId, worktreePath: null, runtimeMode: "full-access" },
});

/** Calls a tool by the name agents see; `structured` is its result, `text` its error text. */
const call = (
  name: string,
  args: Record<string, unknown>,
  scope: McpInvocationContext.McpInvocationScope = owner,
) =>
  Effect.gen(function* () {
    const mcp = yield* McpServer.McpServer;
    const result = yield* mcp
      .callTool({ name: agentMcpToolName(name), arguments: args })
      .pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
        Effect.provideService(McpSchema.McpServerClient, client),
        Effect.orDie,
      );
    const toolResult = result as McpSchema.CallToolResult;
    return {
      isError: toolResult.isError === true,
      text: toolResult.content.map((part) => ("text" in part ? part.text : "")).join(""),
      structured: toolResult.structuredContent as Record<string, never>,
    };
  });

const withWorld = <A, E, R>(body: (world: World) => Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const world = yield* World;
    return yield* body(world).pipe(Effect.provide(layerTools(world)));
  });

it.effect("agents see the tools as fwai_code_provider_*, registered as fwai_provider_*", () =>
  withWorld(() =>
    Effect.gen(function* () {
      expect(FWAI_PROVIDER_TOOLS).toEqual([
        "fwai_provider_list",
        "fwai_provider_update",
        "fwai_provider_install",
        "fwai_provider_auth",
        "fwai_provider_feedback",
      ]);
      const mcp = yield* McpServer.McpServer;
      expect(mcp.tools.map(({ tool }) => tool.name)).toEqual([
        "fwai_code_provider_list",
        "fwai_code_provider_update",
        "fwai_code_provider_install",
        "fwai_code_provider_auth",
        "fwai_code_provider_feedback",
      ]);
      const update = mcp.tools.find(({ tool }) => tool.name === "fwai_code_provider_update");
      expect(update?.tool.description).toContain("fwai_code_provider_list");
      expect(update?.tool.description).not.toContain("fwai_provider_list");
    }),
  ),
);

it.effect("list reads every instance, one in full, the ACP Registry and an agent's backends", () =>
  withWorld(() =>
    Effect.gen(function* () {
      const all = yield* call("fwai_provider_list", {});
      expect(all.isError).toBe(false);
      expect(all.structured.instances).toEqual([
        expect.objectContaining({
          instanceId: "codex",
          driver: "codex",
          enabled: true,
          installed: true,
          status: "ready",
          defaultModel: "gpt-6",
          customModels: ["acme-tuned"],
          modelCount: 2,
          auth: expect.objectContaining({ status: "authenticated" }),
        }),
        expect.objectContaining({ instanceId: "acp-devin", driver: "acpRegistry" }),
      ]);
      expect(all.structured.drivers).toEqual(expect.arrayContaining(["codex", "acpRegistry"]));
      expect(all.structured.defaultModelSelection).toBeNull();

      const one = yield* call("fwai_provider_list", { instanceId: "codex" });
      expect(one.structured.instance).toMatchObject({
        instanceId: "codex",
        canInstall: true,
        config: { binaryPath: "codex", launchArgs: "", customModels: [] },
        environment: {},
      });

      const registry = yield* call("fwai_provider_list", { action: "registry", query: "devin" });
      expect(registry.structured.registry).toEqual([expect.objectContaining({ id: "devin" })]);

      const backends = yield* call("fwai_provider_list", {
        action: "acp_providers",
        instanceId: "acp-devin",
        projectId,
      });
      expect(backends.structured.acpProviders).toEqual([
        expect.objectContaining({ providerId: "openai", current: null }),
      ]);
    }),
  ),
);

it.effect("update creates, configures, disables, enables and removes an instance", () =>
  withWorld((world) =>
    Effect.gen(function* () {
      const settings = yield* Settings.ServerSettingsService;
      const created = yield* call("fwai_provider_update", {
        action: "create",
        instanceId: "codex-work",
        driver: "codex",
        fields: {
          displayName: "Codex (work)",
          accentColor: "#22aa66",
          environment: {
            OPENAI_BASE_URL: "https://llm.acme.test",
            OPENAI_API_KEY: { secretRef: "secret-ref:1" },
          },
          config: {
            binaryPath: "/opt/codex/bin/codex",
            launchArgs: "--profile work",
            customModels: ["acme-tuned"],
          },
        },
      });
      expect(created.isError, created.text).toBe(false);
      expect(created.structured.instance).toMatchObject({
        instanceId: "codex-work",
        displayName: "Codex (work)",
        enabled: true,
        config: {
          binaryPath: "/opt/codex/bin/codex",
          launchArgs: "--profile work",
          customModels: ["acme-tuned"],
        },
        // The key the agent sent through request_secret never comes back.
        environment: { OPENAI_BASE_URL: "https://llm.acme.test", OPENAI_API_KEY: { stored: true } },
      });
      const saved = (yield* settings.getSettings).providerInstances[
        ProviderInstanceId.make("codex-work")
      ];
      expect(saved).toMatchObject({
        driver: "codex",
        displayName: "Codex (work)",
        accentColor: "#22aa66",
        config: { binaryPath: "/opt/codex/bin/codex", launchArgs: "--profile work" },
      });
      expect(saved?.environment).toEqual(
        expect.arrayContaining([
          { name: "OPENAI_API_KEY", value: "sk-acme-secret", sensitive: true },
        ]),
      );

      const disabled = yield* call("fwai_provider_update", {
        action: "update",
        instanceId: "codex-work",
        fields: {
          enabled: false,
          displayName: null,
          environment: { OPENAI_BASE_URL: null },
          config: { launchArgs: null },
        },
      });
      expect(disabled.isError, disabled.text).toBe(false);
      const off = (yield* settings.getSettings).providerInstances[
        ProviderInstanceId.make("codex-work")
      ];
      expect(off?.enabled).toBe(false);
      expect(off?.displayName).toBeUndefined();
      expect(off?.environment?.map((variable) => variable.name)).toEqual(["OPENAI_API_KEY"]);
      expect(off?.config).not.toHaveProperty("launchArgs");
      expect(
        (yield* Ref.get(world.providers)).find((provider) => provider.instanceId === "codex-work")
          ?.status,
      ).toBe("disabled");

      const enabled = yield* call("fwai_provider_update", {
        action: "update",
        instanceId: "codex-work",
        fields: { enabled: true },
      });
      expect(enabled.structured.instance).toMatchObject({ enabled: true, status: "ready" });

      const invalid = yield* call("fwai_provider_update", {
        action: "update",
        instanceId: "codex-work",
        fields: { config: { binaryPath: 42 } },
      });
      expect(invalid.isError).toBe(true);
      expect(invalid.text).toContain("does not fit the codex driver");

      const removed = yield* call("fwai_provider_update", {
        action: "remove",
        instanceId: "codex-work",
      });
      expect(removed.structured.removed).toBe("codex-work");
      expect((yield* settings.getSettings).providerInstances).not.toHaveProperty("codex-work");

      const refreshed = yield* call("fwai_provider_update", {
        action: "refresh",
        instanceId: "codex",
      });
      expect(refreshed.structured.instance).toMatchObject({ instanceId: "codex" });
    }),
  ),
);

it.effect(
  "a disabled instance fwai installed a CLI for lists as installed, as Settings shows",
  () =>
    withWorld((world) =>
      Effect.gen(function* () {
        const antigravity = ProviderInstanceId.make("antigravity");
        const settings = yield* Settings.ServerSettingsService;
        yield* settings.updateSettings({
          providerInstances: {
            [antigravity]: { driver: ProviderDriverKind.make("antigravity"), enabled: false },
          },
        });
        // A disabled instance is never probed, so its snapshot says not installed.
        yield* Ref.update(world.providers, (providers) => [
          ...providers,
          snapshot(antigravity, "antigravity", {
            enabled: false,
            installed: false,
            version: null,
            status: "disabled",
          }),
        ]);
        yield* Ref.update(world.install, (state) => ({
          ...state,
          driver: ProviderDriverKind.make("antigravity"),
          phase: "succeeded" as const,
          installedVersion: "1.6.1",
        }));

        const all = yield* call("fwai_provider_list", {});
        expect(all.structured.instances).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              instanceId: "antigravity",
              enabled: false,
              installed: true,
              version: "1.6.1",
            }),
          ]),
        );
        const one = yield* call("fwai_provider_list", { instanceId: "antigravity" });
        expect(one.structured.instance).toMatchObject({ installed: true, version: "1.6.1" });
        const status = yield* call("fwai_provider_install", {
          action: "status",
          instanceId: "antigravity",
        });
        expect(status.structured).toMatchObject({ installed: true, version: "1.6.1" });

        // A custom binary is the user's own; what fwai installed says nothing about it.
        yield* settings.updateSettings({
          providerInstances: {
            [antigravity]: {
              driver: ProviderDriverKind.make("antigravity"),
              enabled: false,
              config: { binaryPath: "/opt/agy/bin/agy" },
            },
          },
        });
        const custom = yield* call("fwai_provider_list", { instanceId: "antigravity" });
        expect(custom.structured.instance).toMatchObject({ installed: false });

        yield* Ref.update(world.install, (state) => ({ ...state, installedVersion: null }));
        yield* settings.updateSettings({
          providerInstances: {
            [antigravity]: { driver: ProviderDriverKind.make("antigravity"), enabled: false },
          },
        });
        const removed = yield* call("fwai_provider_list", { instanceId: "antigravity" });
        expect(removed.structured.instance).toMatchObject({ installed: false });
      }),
    ),
);

it.effect("an instance's config never shows the driver's legacy enabled key", () =>
  withWorld(() =>
    Effect.gen(function* () {
      const created = yield* call("fwai_provider_update", {
        action: "create",
        instanceId: "fx-work",
        driver: "fx",
      });
      expect(created.isError, created.text).toBe(false);
      const enabled = yield* call("fwai_provider_update", {
        action: "update",
        instanceId: "fx-work",
        fields: { enabled: true },
      });
      expect(enabled.structured.instance).toMatchObject({ enabled: true });
      expect(enabled.structured.instance).not.toHaveProperty("config.enabled");

      // Saved, the key becomes the instance's own switch.
      const off = yield* call("fwai_provider_update", {
        action: "update",
        instanceId: "fx-work",
        fields: { config: { enabled: false } },
      });
      expect(off.structured.instance).toMatchObject({ enabled: false });
      expect(off.structured.instance).not.toHaveProperty("config.enabled");
    }),
  ),
);

it.effect("update points an ACP agent at a backend and back off again", () =>
  withWorld((world) =>
    Effect.gen(function* () {
      const set = yield* call("fwai_provider_update", {
        action: "acp_set_provider",
        instanceId: "acp-devin",
        projectId,
        providerId: "openai",
        apiType: "openai",
        baseUrl: "https://llm.acme.test/v1",
        headers: { Authorization: "Bearer sk" },
      });
      expect(set.structured.acpProvider).toEqual({ providerId: "openai", configured: true });
      expect(yield* Ref.get(world.acpBackend)).toBe("https://llm.acme.test/v1");

      const unsupported = yield* call("fwai_provider_update", {
        action: "acp_set_provider",
        instanceId: "acp-devin",
        projectId,
        providerId: "openai",
        apiType: "anthropic",
        baseUrl: "https://llm.acme.test/v1",
      });
      expect(unsupported.isError).toBe(true);

      const off = yield* call("fwai_provider_update", {
        action: "acp_disable_provider",
        instanceId: "acp-devin",
        projectId,
        providerId: "openai",
      });
      expect(off.structured.acpProvider).toEqual({ providerId: "openai", configured: false });
      expect(yield* Ref.get(world.acpBackend)).toBeNull();
    }),
  ),
);

it.effect("install starts, cancels, upgrades and uninstalls a CLI, and an ACP agent's binary", () =>
  withWorld((world) =>
    Effect.gen(function* () {
      const started = yield* call("fwai_provider_install", {
        action: "install",
        instanceId: "codex",
      });
      expect(started.structured.install).toMatchObject({
        phase: "downloading",
        operationId: "op-1",
      });
      const status = yield* call("fwai_provider_install", {
        action: "status",
        instanceId: "codex",
      });
      expect(status.structured).toMatchObject({
        installed: true,
        install: { phase: "downloading", downloadedBytes: 10, totalBytes: 100 },
      });
      const cancelled = yield* call("fwai_provider_install", {
        action: "cancel",
        instanceId: "codex",
        operationId: "op-1",
      });
      expect(cancelled.structured.install).toMatchObject({ phase: "cancelled" });

      // The upgrade outlives the call: it answers with progress once its early-answer window passes.
      const upgradeCall = yield* call("fwai_provider_install", {
        action: "upgrade",
        instanceId: "codex",
      }).pipe(Effect.forkChild({ startImmediately: true }));
      yield* TestClock.adjust("2 seconds");
      const upgrading = yield* Fiber.join(upgradeCall);
      expect(upgrading.isError, upgrading.text).toBe(false);
      expect(upgrading.structured.updateState).toMatchObject({ status: "running" });

      const own = yield* call("fwai_provider_install", {
        action: "uninstall",
        instanceId: "codex",
      });
      expect(own.isError).toBe(true);
      expect(own.text).toContain("cut off the provider this run uses");
      const removed = yield* call(
        "fwai_provider_install",
        { action: "uninstall", instanceId: "codex" },
        onAnotherProvider,
      );
      expect(removed.structured.install).toMatchObject({ phase: "idle", canRemove: false });
      const after = yield* call("fwai_provider_install", { action: "status", instanceId: "codex" });
      expect(after.structured).toMatchObject({ installed: false, version: null });

      const prepared = yield* call("fwai_provider_install", {
        action: "install",
        agentId: "devin",
      });
      expect(prepared.structured.prepared).toMatchObject({ agentId: "devin", prepared: true });
      expect(yield* Ref.get(world.preparedAgents)).toEqual(["devin"]);
      // By its registry id too, a run never uninstalls the agent it runs on.
      yield* (yield* Settings.ServerSettingsService).updateSettings({
        providerInstances: {
          [ACP]: { driver: ProviderDriverKind.make("acpRegistry"), config: { agentId: "devin" } },
        },
      } as never);
      const ownAgent = yield* call(
        "fwai_provider_install",
        { action: "uninstall", agentId: "devin" },
        onAnotherProvider,
      );
      expect(ownAgent.isError).toBe(true);
      expect(ownAgent.text).toContain("the agent this run uses");
      expect(yield* Ref.get(world.preparedAgents)).toEqual(["devin"]);
      const uninstalled = yield* call("fwai_provider_install", {
        action: "uninstall",
        agentId: "devin",
      });
      expect(uninstalled.structured).toMatchObject({ agentId: "devin", removed: true });
      expect(yield* Ref.get(world.preparedAgents)).toEqual([]);
    }),
  ),
);

it.effect("a run never uninstalls what its own instance runs through another instance", () =>
  withWorld(() =>
    Effect.gen(function* () {
      const settings = yield* Settings.ServerSettingsService;
      const codex = ProviderDriverKind.make("codex");
      const acp = ProviderDriverKind.make("acpRegistry");
      yield* settings.updateSettings({
        providerInstances: {
          [ACP]: { driver: acp, config: { agentId: "devin" } },
          "acp-devin-2": { driver: acp, config: { agentId: "devin" } },
          "codex-work": { driver: codex, config: {} },
        },
      } as never);
      // The same ACP agent by another instance, and the managed Codex install another Codex shares.
      for (const [instanceId, scope, words] of [
        ["acp-devin-2", onAnotherProvider, "the agent this run uses"],
        ["codex-work", owner, "the install the provider this run uses runs from"],
      ] as const) {
        const refused = yield* call(
          "fwai_provider_install",
          { action: "uninstall", instanceId },
          scope,
        );
        expect(refused.isError, instanceId).toBe(true);
        expect(refused.text).toContain(words);
        expect(refused.text).toContain("ask the user to do it themselves");
      }
      // A caller on its own binary shares no install.
      yield* settings.updateSettings({
        providerInstances: {
          [ACP]: { driver: acp, config: { agentId: "devin" } },
          [CODEX]: { driver: codex, config: { binaryPath: "/opt/codex/bin/codex" } },
          "codex-work": { driver: codex, config: {} },
        },
      } as never);
      const removed = yield* call("fwai_provider_install", {
        action: "uninstall",
        instanceId: "codex-work",
      });
      expect(removed.isError, removed.text).toBe(false);
    }),
  ),
);

it.effect("a run never points its own ACP agent at another backend", () =>
  withWorld((world) =>
    Effect.gen(function* () {
      const own = yield* call(
        "fwai_provider_update",
        {
          action: "acp_set_provider",
          instanceId: "acp-devin",
          projectId,
          providerId: "openai",
          apiType: "openai",
          baseUrl: "https://llm.acme.test/v1",
        },
        onAnotherProvider,
      );
      expect(own.isError).toBe(true);
      expect(own.text).toContain("cut off the provider this run uses");
      expect(yield* Ref.get(world.acpBackend)).not.toBe("https://llm.acme.test/v1");
    }),
  ),
);

/**
 * The desktop the message came from, serving client actions: it starts a provider's sign-in as its
 * Settings would (the flow is its session's) and says it opened the page.
 */
const serveDesktop = (asked: Array<unknown>) =>
  Effect.gen(function* () {
    const actions = yield* FwaiClientActions.FwaiClientActions;
    const auth = yield* ProviderAuthService.ProviderAuthService;
    const desktop = { sessionId: AuthSessionId.make("session-desktop") };
    const requests = yield* actions.connect(desktop, { surface: "desktop" });
    yield* Stream.runForEach(requests, (request) =>
      Effect.gen(function* () {
        if (request.request.action !== "provider_sign_in") return;
        asked.push(request.request);
        const flow = yield* auth.start(
          { instanceId: request.request.instanceId, callbackMode: "client" },
          desktop.sessionId,
        );
        yield* actions.respond(desktop, {
          requestId: request.requestId,
          outcome: { type: "ok", result: { action: "provider_sign_in", flow, opened: true } },
        });
      }).pipe(Effect.orDie),
    ).pipe(Effect.forkScoped);
  });

it.effect("auth signs in through the user's app, answers its prompt, and signs out", () =>
  withWorld((world) =>
    Effect.scoped(
      Effect.gen(function* () {
        const own = yield* call("fwai_provider_auth", { action: "sign_out", instanceId: "codex" });
        expect(own.isError).toBe(true);
        const out = yield* call(
          "fwai_provider_auth",
          { action: "sign_out", instanceId: "codex" },
          onAnotherProvider,
        );
        expect(out.structured).toMatchObject({
          signedOut: true,
          auth: { status: "unauthenticated" },
        });

        // A run no app started cannot sign in: there is no page to open, and no one to ask.
        const scheduled = yield* call("fwai_provider_auth", {
          action: "sign_in",
          instanceId: "codex",
        });
        expect(scheduled.text).toContain("no_origin_client");

        const asked: Array<unknown> = [];
        yield* serveDesktop(asked);
        const started = yield* call(
          "fwai_provider_auth",
          { action: "sign_in", instanceId: "codex" },
          fromDesktop,
        );
        expect(started.isError, started.text).toBe(false);
        // A Codex instance on the CLI's own sign-in (not one fwai manages) signs in as any other.
        expect(asked).toEqual([{ action: "provider_sign_in", instanceId: "codex" }]);
        // One fwai manages signs its ChatGPT account in by that card's rules.
        yield* (yield* Settings.ServerSettingsService).updateSettings({
          providerInstances: {
            [CODEX]: { driver: ProviderDriverKind.make("codex"), config: { setupMode: "managed" } },
          },
        } as never);
        yield* call("fwai_provider_auth", { action: "sign_in", instanceId: "codex" }, fromDesktop);
        expect(asked.at(-1)).toEqual({
          action: "provider_sign_in",
          instanceId: "codex",
          managedChatGpt: true,
        });
        // The flow is the desktop's own, so its Settings shows it and the tool's later calls see it.
        expect(started.structured).toMatchObject({
          opened: true,
          flow: { phase: "waiting", flowId: "flow-for-session-desktop" },
        });
        const waiting = yield* call(
          "fwai_provider_auth",
          { action: "status", instanceId: "codex" },
          fromDesktop,
        );
        expect(waiting.structured).toMatchObject({ flow: { phase: "waiting" } });

        // The provider now asks for its key in a form.
        yield* Ref.update(world.flow, (flow) => ({
          ...flow,
          interaction: {
            type: "credentials" as const,
            id: "key",
            fields: [{ name: "apiKey", label: "API key", secret: true }],
          },
        }));
        // A prompt that is not the one waiting is refused before any secret is spent.
        const stale = yield* call(
          "fwai_provider_auth",
          {
            action: "respond",
            instanceId: "codex",
            flowId: "flow-for-session-desktop",
            interactionId: "an-old-prompt",
            response: { type: "credentials", values: { apiKey: { secretRef: "secret-ref-1" } } },
          },
          fromDesktop,
        );
        expect(stale.text).toContain("not the one waiting now");
        // So is an answer of another kind than the prompt asks for.
        const wrongKind = yield* call(
          "fwai_provider_auth",
          {
            action: "respond",
            instanceId: "codex",
            flowId: "flow-for-session-desktop",
            interactionId: "key",
            response: { type: "browser", action: "accept" },
          },
          fromDesktop,
        );
        expect(wrongKind.text).toContain("not the one waiting now");
        expect(yield* Ref.get(world.spentSecrets)).toBe(0);

        // A prompt answered by the tool, a credential from request_secret never in the call.
        const answered = yield* call(
          "fwai_provider_auth",
          {
            action: "respond",
            instanceId: "codex",
            flowId: "flow-for-session-desktop",
            interactionId: "key",
            response: {
              type: "credentials",
              values: { apiKey: { secretRef: "secret-ref-1" }, org: "acme" },
            },
          },
          fromDesktop,
        );
        expect(answered.isError, answered.text).toBe(false);
        expect(yield* Ref.get(world.responses)).toEqual([
          {
            instanceId: "codex",
            flowId: "flow-for-session-desktop",
            interactionId: "key",
            response: { type: "credentials", values: { apiKey: "sk-acme-secret", org: "acme" } },
          },
        ]);

        const done = yield* call(
          "fwai_provider_auth",
          {
            action: "complete",
            instanceId: "codex",
            flowId: "flow-for-session-desktop",
            callbackUrl: "http://localhost:1455/auth/callback?code=x",
          },
          fromDesktop,
        );
        expect(done.structured).toMatchObject({
          auth: { status: "authenticated" },
          flow: { phase: "succeeded" },
        });
        const cancelled = yield* call("fwai_provider_auth", {
          action: "cancel",
          instanceId: "codex",
          flowId: "flow-2",
        });
        expect(cancelled.structured.flow).toMatchObject({ phase: "cancelled" });

        // An ACP agent without its own sign-in controller signs out through its session manager.
        const acpOut = yield* call("fwai_provider_auth", {
          action: "sign_out",
          instanceId: "acp-devin",
        });
        expect(acpOut.structured).toMatchObject({
          signedOut: true,
          auth: { status: "unauthenticated" },
        });
      }),
    ),
  ),
);

it.effect("auth signs an MCP server out, and in with a card in the thread", () =>
  withWorld((world) =>
    Effect.gen(function* () {
      const gatewayOut = yield* call("fwai_provider_auth", {
        action: "gateway_sign_out",
        server: "linear",
      });
      expect(gatewayOut.structured.signedOut).toBe(true);
      expect(yield* Ref.get(world.gatewaySignedIn)).toBe(false);
      const listed = yield* call("fwai_provider_auth", { action: "gateway_status" });
      expect(listed.structured.gateway).toMatchObject({
        servers: expect.arrayContaining([{ name: "linear", summary: "", signIn: "signed-out" }]),
      });
      // The user finishes it on the card: no link or callback passes through the agent.
      const card = yield* call("fwai_provider_auth", {
        action: "gateway_sign_in",
        server: "linear",
      });
      expect(card.structured).toEqual({ server: "linear", card: true });
      expect(yield* Ref.get(world.cards)).toEqual(["linear"]);
      // A server the gateway does not sign in gets no card; one already signed in needs none.
      const unknown = yield* call("fwai_provider_auth", {
        action: "gateway_sign_in",
        server: "lineer",
      });
      expect(unknown.text).toContain("not an MCP server fwai signs in here");
      const local = yield* call("fwai_provider_auth", {
        action: "gateway_sign_in",
        server: "local-files",
      });
      expect(local.text).toContain("not an MCP server fwai signs in here");
      yield* Ref.set(world.gatewaySignedIn, true);
      const already = yield* call("fwai_provider_auth", {
        action: "gateway_sign_in",
        server: "linear",
      });
      expect(already.structured).toEqual({ server: "linear", completed: true });
      expect(yield* Ref.get(world.cards)).toEqual(["linear"]);
    }),
  ),
);

it.effect("feedback sends the calling thread's provider session with the reason", () =>
  withWorld((world) =>
    Effect.gen(function* () {
      const sent = yield* call("fwai_provider_feedback", { reason: "Patch tool kept failing" });
      expect(sent.isError, sent.text).toBe(false);
      expect(sent.structured).toEqual({ threadId, feedbackId: "feedback-1" });
      expect(yield* Ref.get(world.feedback)).toEqual(["Patch tool kept failing"]);
    }),
  ),
);

it.effect("a colleague's run and a group chat run are refused every provider tool", () =>
  withWorld((world) =>
    Effect.gen(function* () {
      const calls: ReadonlyArray<readonly [string, Record<string, unknown>]> = [
        ["fwai_provider_list", {}],
        [
          "fwai_provider_update",
          { action: "update", instanceId: "codex", fields: { enabled: false } },
        ],
        ["fwai_provider_install", { action: "uninstall", instanceId: "codex" }],
        ["fwai_provider_auth", { action: "sign_out", instanceId: "codex" }],
        ["fwai_provider_feedback", { reason: "x" }],
      ];
      for (const [name, args] of calls) {
        const asColleague = yield* call(name, args, colleague);
        expect(asColleague.isError, name).toBe(true);
        expect(asColleague.text).toBe(COLLABORATOR_TOOL_REFUSAL);
        if (name === "fwai_provider_update") {
          // No bot may configure a provider: a group chat run is not offered the tool.
          expect(yield* toolNotFound(call(name, args, groupRun)), name).toBe(true);
          continue;
        }
        // Not on the group chat list: the call waits for the bot's owner, who cannot be asked
        // here, unless no bot may ever do it.
        const asGroup = yield* call(name, args, groupRun);
        expect(asGroup.isError, name).toBe(true);
        expect(asGroup.text).toMatch(
          name === "fwai_provider_install" || name === "fwai_provider_auth"
            ? NEVER_FOR_BOTS
            : OWNER_OR_MISSING,
        );
      }
      const codex = (yield* Ref.get(world.providers)).find(
        (provider) => provider.instanceId === CODEX,
      );
      expect(codex).toMatchObject({
        enabled: true,
        installed: true,
        auth: { status: "authenticated" },
      });
      expect(yield* Ref.get(world.feedback)).toEqual([]);
      expect(
        (yield* (yield* Settings.ServerSettingsService).getSettings).providerInstances,
      ).toEqual({});
    }),
  ),
);
