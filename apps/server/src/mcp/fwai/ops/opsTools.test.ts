// fwai: the environment tools an owner's agent uses (notifications, storage, device hosts, server
// update, diagnostics, speech models), called through the MCP server down to the services they
// change, and refused to a collaborator's run and to a group chat run its owner did not approve.
import { NEVER_FOR_BOTS } from "../../../../testkit/fwai/FwaiBotNever.ts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  AuthSessionId,
  type DeviceServiceState,
  EnvironmentId,
  type EnvironmentSpeechModels,
  type EnvironmentSpeechStatus,
  type ExecutionEnvironmentDescriptor,
  FwaiDeviceHostsToolResult,
  FwaiDiagnosticsToolResult,
  FwaiLocalDeviceId,
  type FwaiLocalDeviceRef,
  type FwaiNotificationServerMessage,
  FwaiNotificationsToolResult,
  FwaiServerUpdateToolResult,
  FwaiSpeechModelsToolResult,
  FwaiStorageToolResult,
  ProjectId,
  ProviderInstanceId,
  type ResourceTelemetryHealth,
  type ResourceTelemetrySnapshot,
  type ServerProcessDiagnosticsEntry,
  type SpeechSynthesisCatalog,
  type StorageCleanupReport,
  ThreadId,
} from "@t3tools/contracts";
import * as McpProviderSessionsLive from "@t3tools/provider-core/server/McpProviderSessions";
import { AgentScope } from "@t3tools/shared/AgentScope";
import {
  FWAI_MCP_TOOLS,
  FWAI_OWNER_OPS_TOOLS,
  agentMcpToolName,
} from "@t3tools/shared/fwaiMcpNames";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { McpSchema, McpServer } from "effect/ai";

import * as ChatBotStore from "../../../chatBot/ChatBotStore.ts";
import * as FwaiDiagnostics from "../../../fwai/ops/diagnostics.ts";
import { heldDelivery } from "../../../chatBot/ChatBotStore.testkit.ts";
import * as NpmRelease from "../../../cloud/npmRelease.ts";
import * as ServerSelfUpdate from "../../../cloud/selfUpdate.ts";
import * as ServerConfig from "../../../config.ts";
import * as DeviceService from "../../../device/DeviceService.ts";
import * as ProcessDiagnostics from "../../../diagnostics/ProcessDiagnostics.ts";
import * as ProcessResourceMonitor from "../../../diagnostics/ProcessResourceMonitor.ts";
import * as TraceDiagnostics from "../../../diagnostics/TraceDiagnostics.ts";
import * as ServerEnvironment from "../../../environment/ServerEnvironment.ts";
import * as FwaiNotificationCenter from "../../../fwai/notifications/FwaiNotificationCenter.ts";
import * as FwaiPeerLinksOff from "../../../fwai/peerLinksOff.ts";
import { UPDATE_START_DELAY } from "../../../fwai/ops/serverUpdate.ts";
import * as ProjectStore from "../../../orchestration-v2/ProjectStore.ts";
import * as DatabaseStorage from "../../../persistence/DatabaseStorage.ts";
import * as SqlitePersistence from "../../../persistence/Sqlite.ts";
import * as PersonalAgentService from "../../../personalAgent/PersonalAgentService.ts";
import * as ResourceTelemetry from "../../../resourceTelemetry/ResourceTelemetry.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as LocalSpeechSynthesis from "../../../speech/LocalSpeechSynthesis.ts";
import * as SpeechService from "../../../speech/SpeechService.ts";
import * as StorageCleanup from "../../../storageCleanup.ts";
import * as McpHttpServer from "../../McpHttpServer.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccessTestkit from "../../McpToolAccess.testkit.ts";
import { COLLABORATOR_TOOL_REFUSAL } from "../collaboratorGate.ts";
import type { FwaiCallerRun } from "../chatBotCaller.ts";
import * as GroupChatGate from "../groupChatGate.ts";
import * as OpsHandlers from "./handlers.ts";
import { OpsToolkit } from "./tools.ts";

/** Held below full access asks the owner; not held under 普通 is refused. */
const OWNER_OR_MISSING = /needs your owner's approval|may not do that here|permission_denied/u;

const threadId = ThreadId.make("thread-owner");
const EPOCH = DateTime.makeUnsafe("2026-12-20T00:00:00.000Z");

/**
 * An in-memory service holding only the members these tools call; the tools never reach the
 * rest. Each test reads what the members were asked to do from its log.
 */
const inMemory = <I, S>(tag: Context.Key<I, S>, members: Partial<S>) =>
  Layer.succeed(tag, members as S);

/** What the services behind the tools were asked to do, in order. */
type Log = Array<string>;

const report: StorageCleanupReport = {
  trigger: "manual",
  startedAt: "2026-12-20T00:00:00.000Z",
  finishedAt: "2026-12-20T00:00:01.000Z",
  entries: [
    {
      kind: "worktree",
      outcome: "removed",
      reason: "merged",
      path: "/work/wt-1",
      projectPath: null,
      threadId: null,
      threadTitle: null,
      bytes: 2048,
      files: null,
    },
  ],
  counts: { removed: 1, kept: 0, failed: 0 },
  omittedCount: 0,
  bytesFreed: 2048,
};

const entry = (
  pid: number,
  ppid: number,
  startTimeMs: number,
  command: string,
): ServerProcessDiagnosticsEntry => ({
  pid,
  startTimeMs,
  ppid,
  pgid: Option.none(),
  status: "S",
  cpuPercent: 1,
  rssBytes: 1024,
  elapsed: "00:01",
  command,
  depth: 0,
  childPids: [],
});

const aggregate = {
  processCount: 0,
  currentCpuPercent: 0,
  cpuTimeMs: 0,
  currentRssBytes: 0,
  peakRssBytes: 0,
  ioReadBytes: 0,
  ioWriteBytes: 0,
  ioReadBytesPerSecond: 0,
  ioWriteBytesPerSecond: 0,
  processStarts: 0,
  processExits: 0,
};
const sourceHealth = {
  status: "healthy",
  lastSampleAt: Option.none(),
  lastError: Option.none(),
} as const;
const health: ResourceTelemetryHealth = {
  native: sourceHealth,
  desktop: sourceHealth,
  sidecarVersion: Option.none(),
  sidecarPid: Option.none(),
  restartCount: 0,
  collectionDurationMicros: 0,
  scannedProcessCount: 0,
  retainedProcessCount: 0,
  inaccessibleProcessCount: 0,
};
const snapshot: ResourceTelemetrySnapshot = {
  readAt: EPOCH,
  sampleIntervalMs: 1000,
  processes: [],
  groups: { backend: aggregate, electron: aggregate, monitor: aggregate, allT3: aggregate },
  power: {
    source: "unknown",
    idle: "unknown",
    idleSeconds: null,
    locked: "unknown",
    suspended: false,
    onBattery: "unknown",
    lowPowerMode: "unknown",
    thermalState: "unknown",
    stale: true,
    updatedAt: EPOCH,
  },
  speedLimitPercent: Option.none(),
  attribution: { readAt: EPOCH, entries: [] },
  health,
};

const transcriptionModels = (installed: ReadonlySet<string>): EnvironmentSpeechModels => ({
  models: ["base", "large"].map((id) => ({
    id,
    name: id,
    description: id,
    size: 100,
    languages: ["en"],
    accuracy: 1,
    speed: 1,
    recommended: id === "base",
    supportsStreaming: true,
    supportsLanguageDetection: false,
    supportsTranslation: false,
    active: id === "base",
    state: installed.has(id) ? ("installed" as const) : ("downloadable" as const),
  })),
});

const transcriptionStatus = (loaded: boolean): EnvironmentSpeechStatus => ({
  supported: true,
  state: "ready",
  modelId: "base",
  model: "base",
  size: 100,
  supportsStreaming: true,
  supportsTranslation: false,
  acceleration: "cpu",
  benchmarkTier: "cpu",
  modelUnloadTimeout: "min_5",
  modelLoadState: loaded ? "loaded" : "unloaded",
  gpuDevices: [],
});

const synthesisCatalog = (installed: ReadonlySet<string>): SpeechSynthesisCatalog => ({
  defaultModel: "kokoro",
  apiKeyProvider: null,
  supportsModelSelection: true,
  supportsVoiceSelection: true,
  speedAppliedByProvider: true,
  models: [
    {
      id: "kokoro",
      name: "Kokoro",
      voices: ["af"],
      install: { state: installed.has("kokoro") ? "installed" : "downloadable", size: 100 },
    },
  ],
});

const deviceState: DeviceServiceState = {
  hostStatus: "ready",
  hostStatuses: {},
  hosts: [],
  devices: [],
  sessions: [],
  onboardingCompleted: true,
  agentAccessEnabled: false,
  hubBasePath: "/hub",
  revision: 1,
};

/** Every service the tools reach, each recording what it was asked into `log`. */
const DEFAULT_ROOTS = new Map([
  [200, { agent: "claude", threadId: "thread-agent", registeredAt: 5_000 }],
  // A shared app-server (Codex, Cursor, OpenCode): registered for no thread.
  [500, { agent: "codex", registeredAt: 5_000 }],
]);

const layerServices = (log: Log, roots: typeof DEFAULT_ROOTS | null = DEFAULT_ROOTS) => {
  let latest: StorageCleanupReport | null = null;
  const transcribed = new Set<string>(["base"]);
  const synthesized = new Set<string>();
  let loaded = false;
  return Layer.mergeAll(
    Layer.effect(
      FwaiNotificationCenter.FwaiNotificationCenter,
      FwaiNotificationCenter.make({ cloud: true }),
    ).pipe(Layer.provide(Layer.merge(SqlitePersistence.layerMemory, SecureRandom.layerWebCrypto))),
    inMemory(StorageCleanup.StorageCleanup, {
      latestReport: Effect.sync(() => latest),
      runNow: Effect.sync(() => {
        log.push("storage.runNow");
        latest = report;
        return report;
      }),
    }),
    inMemory(DatabaseStorage.DatabaseStorage, {
      status: Stream.succeed({
        databaseBytes: 4096,
        reclaimableBytes: 1024,
        incrementalVacuumEnabled: false,
        compactCommand: "t3 doctor",
        canReclaim: true,
      }),
      requestReclaim: Effect.sync(() => {
        log.push("database.requestReclaim");
      }),
    }),
    Layer.effect(
      DeviceService.DeviceService,
      Effect.gen(function* () {
        const settings = yield* ServerSettings.ServerSettingsService;
        const members: Partial<DeviceService.DeviceService["Service"]> = {
          state: Effect.succeed(deviceState),
          configure: (input) =>
            settings
              .updateSettings({
                ...(input.enabled === undefined ? {} : { enableDeviceSupport: input.enabled }),
                ...(input.agentAccessEnabled === undefined
                  ? {}
                  : { enableAgentDeviceAccess: input.agentAccessEnabled }),
              })
              .pipe(Effect.orDie, Effect.as(deviceState)),
          testHost: (host) =>
            Effect.sync(() => {
              log.push(`device.testHost ${host.target}`);
              return {
                kind: "ssh" as const,
                id: host.id,
                label: host.label,
                platforms: [{ platform: "ios" as const, available: true }],
                hubInstalled: false,
                agentDeviceInstalled: true,
              };
            }),
          easAccount: (input) =>
            Effect.sync(() => {
              log.push(`device.easAccount ${JSON.stringify(input)}`);
              return {
                signedInAs: "expo-me",
                credentialSource: "settings" as const,
                apps: [{ id: "app-1", fullName: "@me/app" }],
              };
            }),
          simlockIdentity: (input) =>
            Effect.sync(() => {
              log.push(`device.simlockIdentity ${JSON.stringify(input)}`);
              return {
                gatewayUrl: input.gatewayUrl ?? "",
                signedInAs: "pool-agent",
                tokenSource: "settings" as const,
              };
            }),
        };
        return members as DeviceService.DeviceService["Service"];
      }),
    ),
    inMemory(ServerSelfUpdate.ServerSelfUpdate, {
      update: (input) =>
        Effect.sync(() => {
          log.push(`selfUpdate.update ${JSON.stringify(input)}`);
          return { targetVersion: input.targetVersion, method: "boot-service" as const };
        }),
    }),
    inMemory(NpmRelease.NpmRelease, {
      get: (input) =>
        Effect.succeed(
          input.spec === "latest" ? { version: "99.0.0", databaseMigration: 7 } : null,
        ),
    }),
    inMemory(ServerEnvironment.ServerEnvironment, {
      getDescriptor: Effect.succeed({
        capabilities: { serverSelfUpdate: "boot-service" },
      } as unknown as ExecutionEnvironmentDescriptor),
    }),
    inMemory(ProcessDiagnostics.ProcessDiagnostics, {
      read: Effect.succeed({
        serverPid: 100,
        readAt: EPOCH,
        processCount: 4,
        totalRssBytes: 4096,
        totalCpuPercent: 4,
        // 200 is an agent with a tool under it; 400 reuses a PID registered before it started.
        processes: [
          entry(200, 100, 4_000, "claude"),
          entry(300, 200, 4_500, "npm test"),
          entry(400, 100, 9_000, "git status"),
          entry(500, 100, 4_000, "codex app-server"),
          entry(600, 100, 4_000, "zsh"),
        ],
        error: Option.none(),
      }),
      signal: (input) =>
        Effect.sync(() => {
          log.push(`process.signal ${input.pid} ${input.startTimeMs} ${input.signal}`);
          return { pid: input.pid, signal: input.signal, signaled: true, message: Option.none() };
        }),
    }),
    inMemory(ProcessResourceMonitor.ProcessResourceMonitor, {
      readHistory: (input) =>
        Effect.sync(() => {
          log.push(`process.readHistory ${input.windowMs} ${input.bucketMs}`);
          return {
            readAt: EPOCH,
            windowMs: input.windowMs,
            bucketMs: input.bucketMs,
            sampleIntervalMs: 1000,
            retainedSampleCount: 0,
            totalCpuSecondsApprox: 0,
            buckets: [],
            topProcesses: [],
            error: Option.none(),
          };
        }),
    }),
    inMemory(ResourceTelemetry.ResourceTelemetry, {
      latest: Effect.succeed({
        ...snapshot,
        processes: [
          { identity: { pid: 500, startTimeMs: 4_000 }, category: "provider-root" },
          { identity: { pid: 600, startTimeMs: 4_000 }, category: "terminal-root" },
        ] as unknown as ResourceTelemetrySnapshot["processes"],
      }),
      readHistory: (input) =>
        Effect.sync(() => {
          log.push(`telemetry.readHistory ${input.windowMs}`);
          return {
            readAt: EPOCH,
            windowMs: input.windowMs,
            bucketMs: input.bucketMs,
            sampleIntervalMs: 1000,
            retainedSampleCount: 0,
            buckets: [],
            topProcesses: [],
            health,
          };
        }),
      retry: Effect.sync(() => {
        log.push("telemetry.retry");
        return { accepted: true, snapshot };
      }),
    }),
    inMemory(TraceDiagnostics.TraceDiagnostics, {
      read: (options) =>
        Effect.sync(() => {
          log.push(`traces.read ${options.traceFilePath.endsWith("server.trace.ndjson")}`);
          return {
            traceFilePath: options.traceFilePath,
            scannedFilePaths: [options.traceFilePath],
            readAt: EPOCH,
            recordCount: 3,
            parseErrorCount: 0,
            firstSpanAt: Option.none(),
            lastSpanAt: Option.none(),
            failureCount: 1,
            interruptionCount: 0,
            slowSpanThresholdMs: 1000,
            slowSpanCount: 0,
            logLevelCounts: {},
            topSpansByCount: [],
            slowestSpans: [],
            commonFailures: [],
            latestFailures: [],
            latestWarningAndErrorLogs: [],
            partialFailure: Option.none(),
            error: Option.none(),
          };
        }),
    }),
    inMemory(SpeechService.SpeechService, {
      status: Effect.sync(() => transcriptionStatus(loaded)),
      models: () => Effect.sync(() => transcriptionModels(transcribed)),
      downloadModel: (modelId) =>
        Effect.sync(() => {
          log.push(`speech.download ${modelId}`);
          transcribed.add(modelId);
          return { ...transcriptionModels(transcribed), cancelled: false };
        }),
      cancelDownload: (modelId) =>
        Effect.sync(() => {
          log.push(`speech.cancel ${modelId}`);
          return transcriptionModels(transcribed);
        }),
      removeModel: (modelId) =>
        Effect.sync(() => {
          log.push(`speech.remove ${modelId}`);
          transcribed.delete(modelId);
          return transcriptionModels(transcribed);
        }),
      linkModels: (path) =>
        Effect.sync(() => {
          log.push(`speech.link ${path}`);
          transcribed.add("large");
          return transcriptionModels(transcribed);
        }),
      prepareModel: Effect.sync(() => {
        log.push("speech.prepare");
        loaded = true;
      }),
      unloadModel: () =>
        Effect.sync(() => {
          log.push("speech.unload");
          loaded = false;
        }),
    }),
    inMemory(LocalSpeechSynthesis.LocalSpeechSynthesis, {
      catalog: Effect.sync(() => synthesisCatalog(synthesized)),
      download: (modelId) =>
        Effect.sync(() => {
          log.push(`synthesis.download ${modelId}`);
          synthesized.add(modelId);
          return synthesisCatalog(synthesized);
        }),
      cancel: (modelId) =>
        Effect.sync(() => {
          log.push(`synthesis.cancel ${modelId}`);
          return synthesisCatalog(synthesized);
        }),
      remove: (modelId) =>
        Effect.sync(() => {
          log.push(`synthesis.remove ${modelId}`);
          synthesized.delete(modelId);
          return synthesisCatalog(synthesized);
        }),
      link: (path) =>
        Effect.sync(() => {
          log.push(`synthesis.link ${path}`);
          synthesized.add("kokoro");
          return synthesisCatalog(synthesized);
        }),
      prepare: (modelId) =>
        Effect.sync(() => {
          log.push(`synthesis.prepare ${modelId}`);
        }),
    }),
    Layer.succeed(AgentScope, {
      ...AgentScope.defaultValue(),
      ...(roots === null ? {} : { processes: { roots, register: () => () => undefined } }),
    }),
    ServerConfig.layerTest(process.cwd(), { prefix: "fwai-ops-tools-" }),
    inMemory(PersonalAgentService.PersonalAgentService, { isRequestThread: () => false }),
    inMemory(ProjectStore.ProjectStoreV2, { getShell: () => Effect.succeedNone }),
    inMemory(ChatBotStore.ChatBotStore, {
      get: (deliveryId) => Effect.succeed(heldDelivery(deliveryId, "thread-bot", false)),
      bots: Effect.succeed([]),
    }),
    McpToolAccessTestkit.liveThreadsLayer,
  ).pipe(Layer.provideMerge(ServerSettings.ServerSettingsService.layerTest()));
};

const layerTools = (log: Log, roots?: typeof DEFAULT_ROOTS | null) =>
  McpHttpServer.toolkitRegistration(OpsToolkit, OpsHandlers.layer).pipe(
    Layer.provide(Layer.succeed(FwaiPeerLinksOff.DisabledMcpTools, new Set<string>())),
    Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
    Layer.provideMerge(layerServices(log, roots === null ? null : DEFAULT_ROOTS)),
    Layer.provideMerge(NodeServices.layer),
    Layer.provideMerge(McpProviderSessionsLive.layer),
  );

const client = McpSchema.McpServerClient.of({
  clientId: 1,
  clientCapabilities: {},
  clientInfo: { name: "fwai-ops-tools-test", version: "1.0.0" },
  protocolVersion: "2025-06-18",
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "fwai-ops-tools-test", version: "1.0.0" },
  },
  getClient: Effect.die("unused"),
});

const scopeOf = (fwaiRun?: FwaiCallerRun): McpInvocationContext.McpInvocationScope => ({
  environmentId: EnvironmentId.make("environment-ops"),
  requestNamespace: "session-ops",
  thread: {
    threadId,
    providerSessionId: "session-ops",
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
  client: undefined,
  capabilities: new Set<McpInvocationContext.McpCapability>(["orchestration"]),
  issuedAt: 1,
  ...(fwaiRun === undefined ? {} : { fwaiRun }),
});
const owner = scopeOf();
const collaborator = scopeOf({ actingAccountId: "mallory" });
const groupRun = scopeOf({
  originBotDeliveryId: "delivery-1",
  botDeliveryId: "delivery-1",
  groupChat: {
    threadId,
    projectId: ProjectId.make("project-group"),
    worktreePath: null,
    runtimeMode: "full-access",
  },
});

interface OpsResults {
  readonly fwai_notifications: FwaiNotificationsToolResult;
  readonly fwai_storage: FwaiStorageToolResult;
  readonly fwai_device_hosts: FwaiDeviceHostsToolResult;
  readonly fwai_server_update: FwaiServerUpdateToolResult;
  readonly fwai_diagnostics: FwaiDiagnosticsToolResult;
  readonly fwai_speech_models: FwaiSpeechModelsToolResult;
}
type OpsTool = keyof OpsResults;

const decodeResult: { readonly [Name in OpsTool]: (data: unknown) => OpsResults[Name] } = {
  fwai_notifications: Schema.decodeUnknownSync(Schema.toCodecJson(FwaiNotificationsToolResult)),
  fwai_storage: Schema.decodeUnknownSync(Schema.toCodecJson(FwaiStorageToolResult)),
  fwai_device_hosts: Schema.decodeUnknownSync(Schema.toCodecJson(FwaiDeviceHostsToolResult)),
  fwai_server_update: Schema.decodeUnknownSync(Schema.toCodecJson(FwaiServerUpdateToolResult)),
  fwai_diagnostics: Schema.decodeUnknownSync(Schema.toCodecJson(FwaiDiagnosticsToolResult)),
  fwai_speech_models: Schema.decodeUnknownSync(Schema.toCodecJson(FwaiSpeechModelsToolResult)),
};

interface Answer<Name extends string> {
  readonly tool: Name;
  readonly isError: boolean;
  readonly text: string;
  readonly data: unknown;
}

/** Calls the tool agents know as `fwai_code_*`, by its source name. */
const call = <Name extends string>(
  name: Name,
  args: Record<string, unknown>,
  scope: McpInvocationContext.McpInvocationScope = owner,
) =>
  Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const result = yield* server
      .callTool({ name: agentMcpToolName(name), arguments: args })
      .pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
        Effect.provideService(McpSchema.McpServerClient, client),
        Effect.orDie,
      );
    const tool = result as McpSchema.CallToolResult;
    return {
      tool: name,
      isError: tool.isError === true,
      text: tool.content.map((part) => ("text" in part ? part.text : "")).join(""),
      data: tool.structuredContent,
    } satisfies Answer<Name>;
  });

/** The successful result, decoded with the tool's own result schema. */
const ok = <Name extends OpsTool>(answer: Answer<Name>): OpsResults[Name] => {
  assert.isFalse(answer.isError, answer.text);
  return decodeResult[answer.tool](answer.data);
};

/** `unattributed`: a platform that cannot tell whose a process is (no roots, no cgroups). */
const withTools = <A, E, R>(
  body: (log: Log) => Effect.Effect<A, E, R>,
  options: { readonly unattributed?: boolean } = {},
) => {
  const log: Log = [];
  return body(log).pipe(
    Effect.provide(layerTools(log, options.unattributed === true ? null : undefined)),
  );
};

describe("names", () => {
  it("source names are fwai_*, agents see fwai_code_*", () => {
    assert.deepStrictEqual(
      [...FWAI_OWNER_OPS_TOOLS].map((name) => [name, agentMcpToolName(name)]),
      [
        ["fwai_notifications", "fwai_code_notifications"],
        ["fwai_storage", "fwai_code_storage"],
        ["fwai_device_hosts", "fwai_code_device_hosts"],
        ["fwai_server_update", "fwai_code_server_update"],
        ["fwai_diagnostics", "fwai_code_diagnostics"],
        ["fwai_speech_models", "fwai_code_speech_models"],
      ],
    );
    for (const name of FWAI_OWNER_OPS_TOOLS) assert.isTrue(FWAI_MCP_TOOLS.has(name));
  });

  it.effect("agents are offered each under its fwai_code_ name", () =>
    withTools(() =>
      Effect.gen(function* () {
        const server = yield* McpServer.McpServer;
        assert.deepStrictEqual(
          server.tools.map(({ tool }) => tool.name),
          [...FWAI_OWNER_OPS_TOOLS].map(agentMcpToolName),
        );
      }),
    ),
  );
});

const windowsId = FwaiLocalDeviceId.make("0f8fad5b-d9cb-469f-a165-70867728950e");
const windows: FwaiLocalDeviceRef = { deviceId: windowsId, name: "windows-exp" };
const windowsSession = { sessionId: AuthSessionId.make("session-windows") };

describe("fwai_notifications", () => {
  it.effect("lists, marks read, clears, and acts through the computer that holds the item", () =>
    withTools(() =>
      Effect.gen(function* () {
        const center = yield* FwaiNotificationCenter.FwaiNotificationCenter;
        const received = yield* Queue.unbounded<FwaiNotificationServerMessage>();
        yield* center.serve(windowsSession, { device: windows }).pipe(
          Stream.runForEach((message) => Queue.offer(received, message)),
          Effect.forkChild,
        );
        assert.deepStrictEqual(yield* Queue.take(received), { type: "ready" });
        const at = DateTime.formatIso(yield* DateTime.now);
        yield* center.report(windowsSession, {
          syncing: true,
          actions: [
            {
              id: "sync-hold:bindingone",
              kind: "action",
              at,
              subject: {
                type: "sync-deletions-held",
                bindingId: "bindingone",
                folder: "app",
                deletions: 40,
                total: 60,
              },
            },
          ],
          info: [
            {
              id: "sync-event:e1",
              kind: "info",
              at,
              subject: {
                type: "sync-conflict-resolved",
                bindingId: "bindingone",
                folder: "app",
                path: "notes.md",
                savedAs: null,
              },
            },
          ],
        });

        const listed = ok(yield* call("fwai_notifications", { action: "list" }));
        assert.deepStrictEqual(
          listed.center.items
            .map((item: { id: string; read: boolean }) => [item.id, item.read])
            .toSorted(),
          [
            ["sync-event:e1", false],
            ["sync-hold:bindingone", false],
          ],
        );
        assert.strictEqual(listed.center.computers[0]?.name, "windows-exp");

        const conflict = { deviceId: windowsId, id: "sync-event:e1" };
        const marked = ok(
          yield* call("fwai_notifications", { action: "mark_read", items: [conflict] }),
        );
        assert.isTrue(marked.center.items.find((item) => item.id === "sync-event:e1")?.read);

        // The computer answers the forwarded action; the call returns once it has.
        const acting = yield* call("fwai_notifications", {
          action: "act",
          item: { deviceId: windowsId, id: "sync-hold:bindingone" },
          act: "discardDeletions",
        }).pipe(Effect.forkChild);
        const forwarded = yield* Queue.take(received);
        assert.strictEqual(forwarded.type, "act");
        if (forwarded.type !== "act") return;
        assert.deepStrictEqual(
          [forwarded.action, forwarded.bindingId],
          ["discardDeletions", "bindingone"],
        );
        yield* center.answer(windowsSession, { requestId: forwarded.requestId, error: null });
        ok(yield* Fiber.join(acting));

        const cleared = ok(
          yield* call("fwai_notifications", { action: "clear", items: [conflict] }),
        );
        assert.deepStrictEqual(
          cleared.center.items.map((item: { id: string }) => item.id),
          ["sync-hold:bindingone"],
        );
      }),
    ),
  );

  it.effect("an action on an item that is not there, or a missing argument, is refused", () =>
    withTools(() =>
      Effect.gen(function* () {
        const missing = yield* call("fwai_notifications", {
          action: "act",
          item: { deviceId: windowsId, id: "sync-hold:gone" },
          act: "confirmDeletions",
        });
        assert.isTrue(missing.isError);
        assert.include(missing.text, "nothing left to do");
        const noItems = yield* call("fwai_notifications", { action: "clear" });
        assert.isTrue(noItems.isError);
        assert.include(noItems.text, "`items`");
      }),
    ),
  );
});

describe("fwai_storage", () => {
  it.effect("reads the last cleanup and the database, runs a cleanup and starts a repair", () =>
    withTools((log) =>
      Effect.gen(function* () {
        const before = ok(yield* call("fwai_storage", { action: "status" }));
        assert.strictEqual(before.cleanup, null);
        assert.strictEqual(before.database?.reclaimableBytes, 1024);

        const cleaned = ok(yield* call("fwai_storage", { action: "cleanup" }));
        assert.strictEqual(cleaned.cleanup?.bytesFreed, 2048);
        const after = ok(yield* call("fwai_storage", { action: "status" }));
        assert.strictEqual(after.cleanup?.counts.removed, 1);

        const repair = ok(yield* call("fwai_storage", { action: "reclaim_database" }));
        assert.isTrue(repair.restarting);
        assert.deepStrictEqual(log, ["storage.runNow", "database.requestReclaim"]);
      }),
    ),
  );
});

describe("fwai_device_hosts", () => {
  it.effect("adds, edits, tests and removes hosts; tokens stay saved and unseen", () =>
    withTools((log) =>
      Effect.gen(function* () {
        const settings = yield* ServerSettings.ServerSettingsService;
        ok(
          yield* call("fwai_device_hosts", {
            action: "save",
            kind: "ssh",
            host: { id: "mac-mini", label: "Mac mini", target: "me@mini" },
          }),
        );
        ok(
          yield* call("fwai_device_hosts", {
            action: "save",
            kind: "eas",
            host: { id: "expo", label: "Expo", accessToken: "expo-secret" },
          }),
        );
        // An edit without the token keeps it.
        const edited = ok(
          yield* call("fwai_device_hosts", {
            action: "save",
            kind: "eas",
            host: { id: "expo", label: "Expo cloud", maxSessionMinutes: 60, idleMinutes: 5 },
          }),
        );
        const saved = yield* settings.getSettings;
        assert.deepStrictEqual(
          saved.deviceHosts.map((host) => [host.id, host.target]),
          [["mac-mini", "me@mini"]],
        );
        assert.deepStrictEqual(
          saved.easDeviceHosts.map((host) => [
            host.label,
            host.accessToken,
            host.maxSessionMinutes,
          ]),
          [["Expo cloud", "expo-secret", 60]],
        );
        assert.notInclude(JSON.stringify(edited), "expo-secret");
        assert.deepStrictEqual(
          edited.hosts.map((host) => [host.kind, host.id, host.tokenSaved]),
          [
            ["ssh", "mac-mini", undefined],
            ["eas", "expo", true],
          ],
        );

        const tested = ok(yield* call("fwai_device_hosts", { action: "test", hostId: "mac-mini" }));
        assert.deepStrictEqual(tested.test?.kind, "ssh");
        const easTested = ok(yield* call("fwai_device_hosts", { action: "test", hostId: "expo" }));
        const easTest = easTested.test;
        assert(easTest?.kind === "eas");
        assert.strictEqual(easTest.signedInAs, "expo-me");
        const draft = ok(
          yield* call("fwai_device_hosts", {
            action: "test",
            kind: "simlock",
            host: { gatewayUrl: "https://pool.example:4700", agentToken: "draft-token" },
          }),
        );
        const draftTest = draft.test;
        assert(draftTest?.kind === "simlock");
        assert.strictEqual(draftTest.gatewayUrl, "https://pool.example:4700");
        assert.deepStrictEqual(log, [
          "device.testHost me@mini",
          'device.easAccount {"hostId":"expo"}',
          'device.simlockIdentity {"gatewayUrl":"https://pool.example:4700","agentToken":"draft-token"}',
        ]);

        const invalid = yield* call("fwai_device_hosts", {
          action: "save",
          kind: "ssh",
          host: { id: "broken", label: "Broken" },
        });
        assert.isTrue(invalid.isError);
        assert.include(invalid.text, "not valid");

        ok(yield* call("fwai_device_hosts", { action: "remove", hostId: "mac-mini" }));
        const removed = ok(yield* call("fwai_device_hosts", { action: "remove", hostId: "expo" }));
        assert.deepStrictEqual(removed.hosts, []);
        const after = yield* settings.getSettings;
        assert.deepStrictEqual([after.deviceHosts, after.easDeviceHosts], [[], []]);
      }),
    ),
  );

  it.effect("turns the Device hub, agents' access and Simlock hosts on and off", () =>
    withTools(() =>
      Effect.gen(function* () {
        const on = ok(
          yield* call("fwai_device_hosts", {
            action: "configure",
            enabled: true,
            agentAccess: true,
            simlock: true,
          }),
        );
        assert.deepStrictEqual([on.enabled, on.agentAccess, on.simlock], [true, true, true]);
        const off = ok(
          yield* call("fwai_device_hosts", {
            action: "configure",
            enabled: false,
            agentAccess: false,
            simlock: false,
          }),
        );
        assert.deepStrictEqual([off.enabled, off.agentAccess, off.simlock], [false, false, false]);
      }),
    ),
  );
});

describe("fwai_server_update", () => {
  it.effect("checks, then prepares the update and starts it only after answering", () =>
    withTools((log) =>
      Effect.gen(function* () {
        const checked = ok(yield* call("fwai_server_update", { action: "check" }));
        assert.deepStrictEqual(
          [checked.method, checked.newest?.version, checked.updateAvailable],
          ["boot-service", "99.0.0", true],
        );

        const started = ok(yield* call("fwai_server_update", { action: "update" }));
        assert.strictEqual(started.updatingTo, "99.0.0");
        // Only the download and checks ran while the agent waited.
        assert.deepStrictEqual(log, [
          'selfUpdate.update {"targetVersion":"99.0.0","targetDatabaseMigration":7,"stageOnly":true}',
        ]);
        yield* TestClock.adjust(UPDATE_START_DELAY);
        assert.deepStrictEqual(log.slice(1), [
          'selfUpdate.update {"targetVersion":"99.0.0","targetDatabaseMigration":7}',
        ]);
      }),
    ),
  );
});

describe("fwai_diagnostics", () => {
  it.effect("shows which thread each agent process works for", () =>
    withTools(() =>
      Effect.gen(function* () {
        const read = ok(yield* call("fwai_diagnostics", { action: "processes" }));
        assert.deepStrictEqual(
          read.processes?.processes.map((process) => [process.pid, process.threadId]),
          [
            [200, ThreadId.make("thread-agent")],
            [300, ThreadId.make("thread-agent")],
            [400, undefined],
            [500, undefined],
            [600, undefined],
          ],
        );
      }),
    ),
  );

  it.effect("reads resource history and traces, retries telemetry and signals a process", () =>
    withTools((log) =>
      Effect.gen(function* () {
        const resources = ok(
          yield* call("fwai_diagnostics", { action: "resources", windowMinutes: 60 }),
        );
        assert.strictEqual(resources.processHistory?.windowMs, 3_600_000);
        assert.strictEqual(resources.telemetryHistory?.windowMs, 3_600_000);
        const traces = ok(yield* call("fwai_diagnostics", { action: "traces" }));
        assert.strictEqual(traces.traces?.failureCount, 1);
        const retried = ok(yield* call("fwai_diagnostics", { action: "retry_telemetry" }));
        assert.isTrue(retried.telemetryRetry?.accepted);
        const incomplete = yield* call("fwai_diagnostics", { action: "signal", pid: 300 });
        assert.isTrue(incomplete.isError);
        const signaled = ok(
          yield* call("fwai_diagnostics", {
            action: "signal",
            pid: 300,
            startTimeMs: 4_500,
            signal: "SIGINT",
          }),
        );
        assert.isTrue(signaled.signal?.signaled);
        assert.deepStrictEqual(log, [
          "process.readHistory 3600000 600000",
          "telemetry.readHistory 3600000",
          "traces.read true",
          "telemetry.retry",
          "process.signal 300 4500 SIGINT",
        ]);
      }),
    ),
  );

  it.effect(
    "never signals the calling thread's own agent (the permissions design §6a item 6)",
    () =>
      withTools((log) =>
        Effect.gen(function* () {
          const agentThread: McpInvocationContext.McpInvocationScope = {
            ...owner,
            thread: { ...owner.thread!, threadId: ThreadId.make("thread-agent") },
          };
          const own = yield* call(
            "fwai_diagnostics",
            { action: "signal", pid: 300, startTimeMs: 4_500, signal: "SIGKILL" },
            agentThread,
          );
          assert.isTrue(own.isError);
          assert.include(own.text, "this thread's own agent");
          assert.notInclude(log, "process.signal 300 4500 SIGKILL");
        }),
      ),
  );

  it.effect("never lets a thread signal a provider process every thread shares", () =>
    withTools((log) =>
      Effect.gen(function* () {
        const shared = yield* call("fwai_diagnostics", {
          action: "signal",
          pid: 500,
          startTimeMs: 4_000,
          signal: "SIGKILL",
        });
        assert.isTrue(shared.isError);
        assert.include(shared.text, "every thread on that provider shares");
        assert.include(shared.text, "ask the user to do it themselves");
        assert.notInclude(log, "process.signal 500 4000 SIGKILL");
      }),
    ),
  );

  it("a thread's signal is refused on what its own run depends on", () => {
    const refusal = (
      target: { agent?: string; threadId?: ThreadId } | undefined,
      attributed = true,
      category?: "terminal-root" | "provider-root",
    ) =>
      FwaiDiagnostics.threadSignalRefusal({ callerThreadId: "t-1", target, attributed, category });
    assert.isDefined(refusal({ agent: "claude", threadId: ThreadId.make("t-1") }));
    assert.isDefined(refusal({ agent: "codex" }));
    assert.isUndefined(refusal({ agent: "claude", threadId: ThreadId.make("t-2") }));
    assert.isUndefined(refusal({}));
    assert.isUndefined(refusal(undefined));
    assert.isDefined(refusal(undefined, false));
    assert.isDefined(refusal({}, false, "provider-root"));
    assert.isUndefined(refusal({}, false, "terminal-root"));
  });

  it.effect("where no process is attributed, a thread signals only a terminal", () =>
    withTools(
      (log) =>
        Effect.gen(function* () {
          const read = ok(yield* call("fwai_diagnostics", { action: "processes" }));
          assert.isTrue(read.processes?.processes.every((entry) => entry.agent === undefined));
          for (const pid of [300, 400, 500]) {
            const refused = yield* call("fwai_diagnostics", {
              action: "signal",
              pid,
              startTimeMs: pid === 500 ? 4_000 : pid === 300 ? 4_500 : 9_000,
              signal: "SIGINT",
            });
            assert.isTrue(refused.isError, `${pid}`);
            assert.include(refused.text, "cannot tell");
          }
          const terminal = ok(
            yield* call("fwai_diagnostics", {
              action: "signal",
              pid: 600,
              startTimeMs: 4_000,
              signal: "SIGINT",
            }),
          );
          assert.isTrue(terminal.signal?.signaled);
          assert.deepStrictEqual(
            log.filter((line) => line.startsWith("process.signal")),
            ["process.signal 600 4000 SIGINT"],
          );
        }),
      { unattributed: true },
    ),
  );
});

const loadState = ({ status }: FwaiSpeechModelsToolResult) =>
  status?.supported === true ? status.modelLoadState : undefined;

describe("fwai_speech_models", () => {
  it.effect("downloads, links, loads, unloads, cancels and removes transcription models", () =>
    withTools((log) =>
      Effect.gen(function* () {
        const status = ok(yield* call("fwai_speech_models", { action: "status" }));
        assert.strictEqual(loadState(status), "unloaded");
        const started = ok(
          yield* call("fwai_speech_models", { action: "download", modelId: "large" }),
        );
        assert.isTrue(started.downloadStarted);
        // The download runs on after the answer.
        yield* Effect.yieldNow;
        const listed = ok(yield* call("fwai_speech_models", { action: "list" }));
        assert.strictEqual(
          listed.models?.models.find((model) => model.id === "large")?.state,
          "installed",
        );
        ok(yield* call("fwai_speech_models", { action: "cancel", modelId: "large" }));
        const removed = ok(
          yield* call("fwai_speech_models", { action: "remove", modelId: "large" }),
        );
        assert.strictEqual(
          removed.models?.models.find((model) => model.id === "large")?.state,
          "downloadable",
        );
        ok(yield* call("fwai_speech_models", { action: "link", path: "/models/ggml-large.bin" }));
        const loaded = ok(yield* call("fwai_speech_models", { action: "prepare" }));
        assert.strictEqual(loadState(loaded), "loaded");
        const unloaded = ok(yield* call("fwai_speech_models", { action: "unload" }));
        assert.strictEqual(loadState(unloaded), "unloaded");
        assert.deepStrictEqual(log, [
          "speech.download large",
          "speech.cancel large",
          "speech.remove large",
          "speech.link /models/ggml-large.bin",
          "speech.prepare",
          "speech.unload",
        ]);
      }),
    ),
  );

  it.effect("manages read-aloud models the same way", () =>
    withTools((log) =>
      Effect.gen(function* () {
        const kind = "synthesis";
        ok(yield* call("fwai_speech_models", { action: "download", kind, modelId: "kokoro" }));
        yield* Effect.yieldNow;
        const listed = ok(yield* call("fwai_speech_models", { action: "list", kind }));
        assert.strictEqual(listed.catalog?.models[0]?.install?.state, "installed");
        ok(yield* call("fwai_speech_models", { action: "prepare", kind, modelId: "kokoro" }));
        ok(yield* call("fwai_speech_models", { action: "cancel", kind, modelId: "kokoro" }));
        const removed = ok(
          yield* call("fwai_speech_models", { action: "remove", kind, modelId: "kokoro" }),
        );
        assert.strictEqual(removed.catalog?.models[0]?.install?.state, "downloadable");
        ok(yield* call("fwai_speech_models", { action: "link", kind, path: "/models/kokoro" }));
        const unload = yield* call("fwai_speech_models", { action: "unload", kind });
        assert.isTrue(unload.isError);
        assert.deepStrictEqual(log, [
          "synthesis.download kokoro",
          "synthesis.prepare kokoro",
          "synthesis.cancel kokoro",
          "synthesis.remove kokoro",
          "synthesis.link /models/kokoro",
        ]);
      }),
    ),
  );
});

/** One call per tool that would change something if it ran. */
const CHANGES: ReadonlyArray<readonly [string, Record<string, unknown>]> = [
  ["fwai_notifications", { action: "list" }],
  ["fwai_storage", { action: "cleanup" }],
  ["fwai_device_hosts", { action: "configure", enabled: true }],
  ["fwai_server_update", { action: "update", targetVersion: "99.0.0" }],
  ["fwai_diagnostics", { action: "signal", pid: 300, startTimeMs: 4_500, signal: "SIGKILL" }],
  ["fwai_speech_models", { action: "remove", modelId: "base" }],
];

describe("who may call them", () => {
  it.effect("a collaborator's run is refused every one, before it reaches a service", () =>
    withTools((log) =>
      Effect.gen(function* () {
        for (const [name, args] of CHANGES) {
          const answer = yield* call(name, args, collaborator);
          assert.isTrue(answer.isError, name);
          assert.strictEqual(answer.text, COLLABORATOR_TOOL_REFUSAL);
        }
        assert.deepStrictEqual(log, []);
        const settings = yield* (yield* ServerSettings.ServerSettingsService).getSettings;
        assert.isFalse(settings.enableDeviceSupport);
      }),
    ),
  );

  it.effect("a read-only client lists device hosts but may not test one", () =>
    withTools((log) =>
      Effect.gen(function* () {
        const readOnly: McpInvocationContext.McpInvocationScope = {
          ...owner,
          thread: undefined,
          client: { sessionId: "session-read-only", label: "Claude Code", access: "read-only" },
        };
        ok(yield* call("fwai_device_hosts", { action: "list" }, readOnly));
        // A test opens a connection with a key file on disk or a saved token.
        for (const args of [
          { action: "test", hostId: "expo" },
          { action: "test", kind: "ssh", host: { target: "x@any-host", identityFile: "~/.ssh/k" } },
        ]) {
          const answer = yield* call("fwai_device_hosts", args, readOnly);
          assert.isTrue(answer.isError);
          assert.include(answer.text, "approved for read-only access");
        }
        assert.deepStrictEqual(log, []);
      }),
    ),
  );

  it.effect("a group chat run is refused them unless the bot's owner approves the call", () =>
    withTools((log) =>
      Effect.gen(function* () {
        for (const [name, args] of CHANGES) {
          // Off the group list: even a bot with full access asks its owner first.
          assert.isFalse(GroupChatGate.GROUP_CHAT_TOOLS.has(name));
          assert.isTrue(GroupChatGate.asksOwner(name, args, groupRun), name);
          const answer = yield* call(name, args, groupRun);
          assert.isTrue(answer.isError, name);
          // Restarting, signalling and host settings are never a bot's: refused outright.
          const never = ["configure", "update", "signal"].includes(String(args.action));
          if (never) assert.include(answer.text, NEVER_FOR_BOTS, name);
          else assert.match(answer.text, OWNER_OR_MISSING, name);
        }
        assert.deepStrictEqual(log, []);
      }),
    ),
  );
});
