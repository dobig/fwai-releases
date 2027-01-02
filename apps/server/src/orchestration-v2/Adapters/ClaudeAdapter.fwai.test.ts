import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  ClaudeSettings,
  type ResolvedProviderInstanceEnvironment,
  EnvironmentId,
  MessageId,
  type ModelSelection,
  NodeId,
  ProjectId,
  ProviderInstanceId,
  ProviderSessionId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { TestClock } from "effect/testing";

import * as ServerConfig from "../../config.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as FwaiAttestation from "../../fwaiGateway/FwaiAttestation.ts";
import { FWAI_GATEWAY_ROUTE_ENV } from "../../fwaiGateway/routeEnv.ts";
import * as CodexManagedTokenBroker from "../../provider/CodexManagedTokenBroker.ts";
import * as ProviderInstallationGate from "../../provider/ProviderInstallationGate.ts";
import * as ClaudeAdapter from "./ClaudeAdapter.ts";

const DEFAULT_CLAUDE_SETTINGS = Schema.decodeSync(ClaudeSettings)({});
const modelSelection = {
  instanceId: ProviderInstanceId.make(ClaudeAdapter.CLAUDE_PROVIDER),
  model: "claude-sonnet-4-6",
} satisfies ModelSelection;

interface TurnOptions {
  readonly sdkSettings?: ClaudeAdapter.ClaudeAdapterOptions["sdkSettings"];
  readonly launchArgs?: string;
  readonly autoCompactWindow?: string;
  readonly projectSettings?: unknown;
  /** Builds the adapter through the driver with this instance environment. */
  readonly driverEnvironment?: ResolvedProviderInstanceEnvironment;
}

/** Opens a Claude session with a recording query runner and starts one turn. */
const startTurn = (options: TurnOptions) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "fwai-claude-settings-" });
    if (options.projectSettings !== undefined) {
      yield* fileSystem.makeDirectory(`${cwd}/.claude`);
      yield* fileSystem.writeFileString(
        `${cwd}/.claude/settings.json`,
        JSON.stringify(options.projectSettings),
      );
    }
    const opened: Array<ClaudeAdapter.ClaudeAgentSdkQueryOptions> = [];
    const flagSettings: Array<object> = [];
    const queryRunner: ClaudeAdapter.ClaudeAdapterOptions["queryRunner"] = {
      allocateSessionId: Effect.succeed("native-thread-fwai-settings"),
      open: (input) =>
        Effect.sync(() => {
          opened.push(input.options);
          return {
            messages: Stream.never,
            offer: () => Effect.void,
            setModel: () => Effect.void,
            applyFlagSettings: (settings) => Effect.sync(() => void flagSettings.push(settings)),
            setPermissionMode: () => Effect.void,
            renameSession: () => Effect.void,
            backgroundTasks: () => Effect.succeed(false),
            mcpServerStatus: Effect.succeed([]),
            readMcpResource: () => Effect.die("unexpected MCP resource read"),
            callMcpTool: () => Effect.die("unexpected MCP tool call"),
            mcpAuthenticate: () => Effect.die("unexpected MCP sign-in"),
            mcpSubmitOAuthCallbackUrl: () => Effect.die("unexpected MCP sign-in"),
            reconnectMcpServer: () => Effect.die("unexpected MCP reconnect"),
            listPermissionRules: Effect.die("unexpected permission rules read"),
            stopTask: () => Effect.void,
            interrupt: Effect.void,
            close: Effect.void,
          };
        }),
      forkSession: () => Effect.die("unused"),
      subagentLaunchToolUseId: () => Effect.succeed(null),
      subagentModel: () => Effect.succeed(null),
      assertComplete: Effect.void,
    };
    const made = ClaudeAdapter.makeClaudeAdapter({
      instanceId: ClaudeAdapter.CLAUDE_DEFAULT_INSTANCE_ID,
      settings: {
        ...DEFAULT_CLAUDE_SETTINGS,
        ...(options.launchArgs === undefined ? {} : { launchArgs: options.launchArgs }),
        ...(options.autoCompactWindow === undefined
          ? {}
          : { autoCompactWindow: options.autoCompactWindow }),
      },
      ...(options.sdkSettings === undefined ? {} : { sdkSettings: options.sdkSettings }),
      environment: {},
      attachmentsDir: yield* fileSystem.makeTempDirectoryScoped({ prefix: "fwai-claude-att-" }),
      fileSystem,
      path: yield* Path.Path,
      random: yield* SecureRandom.SecureRandom,
      idAllocator: yield* IdAllocator.IdAllocatorV2,
      queryRunner,
    });
    const adapter = yield* options.driverEnvironment === undefined
      ? made
      : ClaudeAdapter.createClaudeAdapter(
          {
            instanceId: ClaudeAdapter.CLAUDE_DEFAULT_INSTANCE_ID,
            displayName: undefined,
            environment: options.driverEnvironment,
            enabled: true,
            config: { ...DEFAULT_CLAUDE_SETTINGS, binaryPath: process.execPath },
          },
          {},
        ).pipe(
          Effect.provideService(ClaudeAdapter.ClaudeAgentSdkQueryRunner, queryRunner),
          Effect.provide(ServerConfig.layerTest(cwd, { prefix: "fwai-claude-driver-" })),
        );
    const runtimePolicy = ProviderAdapter.ProviderAdapterRuntimePolicy.make({
      runtimeMode: "full-access",
      interactionMode: "default",
      cwd,
    });
    const threadId = ThreadId.make("thread-fwai-settings");
    yield* (yield* McpProviderSessions.McpProviderSessions).set({
      environmentId: EnvironmentId.make("environment-fwai-settings"),
      threadId,
      providerSessionId: "mcp-session-fwai-settings",
      providerInstanceId: ClaudeAdapter.CLAUDE_DEFAULT_INSTANCE_ID,
      endpoint: "http://127.0.0.1:43123/mcp",
      authorizationHeader: "Bearer secret-claude-token",
      browserToolsAvailable: true,
      tools: { servers: [], disabledSkills: ["grill-me"], fingerprint: "a" },
    });
    const runtime = yield* adapter.openSession({
      threadId,
      providerSessionId: ProviderSessionId.make("provider-session-fwai-settings"),
      modelSelection,
      runtimePolicy,
    });
    const providerThread = yield* runtime.ensureThread({
      threadId,
      modelSelection,
      runtimePolicy,
    });
    const now = yield* DateTime.now;
    const attemptId = RunAttemptId.make("attempt-fwai-settings");
    const exit = yield* runtime
      .startTurn({
        appThread: {
          createdBy: "user",
          creationSource: "web",
          id: threadId,
          projectId: ProjectId.make("project-fwai-settings"),
          title: "Gateway settings",
          providerInstanceId: modelSelection.instanceId,
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          activeProviderThreadId: providerThread.id,
          lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
          forkedFrom: null,
          createdAt: now,
          updatedAt: now,
          archivedAt: null,
          settledOverride: null,
          settledAt: null,
          lastVisitedAt: null,
          deletedAt: null,
        },
        threadId,
        runId: RunId.make("run-fwai-settings"),
        runOrdinal: 1,
        providerTurnOrdinal: 1,
        attemptId,
        rootNodeId: NodeId.make("node-fwai-settings"),
        providerThread,
        message: {
          createdBy: "user",
          creationSource: "web",
          messageId: MessageId.make("message-fwai-settings"),
          text: "Hello",
          attachments: [],
        },
        modelSelection,
        runtimePolicy,
      })
      .pipe(Effect.exit);

    assert.isTrue(Exit.isSuccess(exit));
    return { opened, flagSettings, runtime };
  });

const testLayer = Layer.mergeAll(
  IdAllocator.layer,
  McpProviderSessions.layer,
  ProviderInstallationGate.layer,
).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

// fwai: the gateway's settings go over the --settings launch argument, which upstream now merges
// with the thread's skill switches; all three reach the Claude query.
it.effect("sends gateway settings over the launch settings and the thread's skill switches", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { opened } = yield* startTurn({
        launchArgs: `--settings '{"skillOverrides":{"lint":"off"},"env":{"FROM_LAUNCH":"1"}}'`,
        sdkSettings: { env: { ANTHROPIC_BASE_URL: "https://api.fwaii.com" } },
      });
      assert.lengthOf(opened, 1);
      assert.deepInclude(opened[0]!.settings, {
        skillOverrides: { lint: "off", "grill-me": "off" },
        env: { FROM_LAUNCH: "1", ANTHROPIC_BASE_URL: "https://api.fwaii.com" },
      });
    }).pipe(Effect.provide(testLayer)),
  ),
);

const HOUR_MS = 60 * 60 * 1000;
const signing = Layer.succeed(FwaiAttestation.FwaiAttestation, {
  registration: () => Effect.succeed(null),
  report: () => Effect.void,
  sign: (claims) =>
    Clock.currentTimeMillis.pipe(
      Effect.flatMap((now) =>
        Effect.succeedSome({
          token: `signed-${now / 60_000}:${claims.sid}:${claims.thr}`,
          expiresAtMs: now + HOUR_MS,
        }),
      ),
    ),
});

// fwai: a query whose project settings send Claude to the gateway carries X-FWAI-Attestation,
// and the running process gets a new header before that one expires, so no reopen is due.
it.effect("attests a query bound for the gateway and renews its header while it runs", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { flagSettings, opened, runtime } = yield* startTurn({
        autoCompactWindow: "300000",
        projectSettings: { env: { ANTHROPIC_BASE_URL: "https://api.fwaii.com" } },
      });
      assert.lengthOf(opened, 1);
      const env = (opened[0]!.settings as { env?: Record<string, string> } | undefined)?.env;
      assert.equal(
        env?.ANTHROPIC_CUSTOM_HEADERS,
        "X-FWAI-Attestation: signed-0:native-thread-fwai-settings:thread-fwai-settings",
      );
      assert.isDefined(runtime.attestationRenewalDue);
      assert.isFalse(yield* runtime.attestationRenewalDue!);
      yield* TestClock.adjust(Duration.minutes(31));
      assert.isFalse(yield* runtime.attestationRenewalDue!);
      assert.deepEqual(flagSettings, [
        {
          env: {
            CLAUDE_CODE_AUTO_COMPACT_WINDOW: "300000",
            ANTHROPIC_CUSTOM_HEADERS:
              "X-FWAI-Attestation: signed-30:native-thread-fwai-settings:thread-fwai-settings",
          },
        },
      ]);
    }).pipe(Effect.provide(Layer.mergeAll(testLayer, signing))),
  ),
);

// fwai: a renewal late enough that its key ends within the renewal window keeps the process, as
// at open: restarting would only sign another short header every turn.
it.effect("does not reopen a process renewed onto a key that ends soon", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { flagSettings, runtime } = yield* startTurn({
        projectSettings: { env: { ANTHROPIC_BASE_URL: "https://api.fwaii.com" } },
      });
      yield* TestClock.adjust(Duration.minutes(46));
      assert.lengthOf(flagSettings, 1);
      assert.isFalse(yield* runtime.attestationRenewalDue!);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          testLayer,
          Layer.succeed(FwaiAttestation.FwaiAttestation, {
            registration: () => Effect.succeed(null),
            report: () => Effect.void,
            // An hour's header at open, no key until minute 45, then one that ends at 70.
            sign: () =>
              Clock.currentTimeMillis.pipe(
                Effect.map((now) =>
                  now === 0
                    ? Option.some({ token: "first", expiresAtMs: HOUR_MS })
                    : now < 45 * 60_000
                      ? Option.none()
                      : Option.some({ token: "late", expiresAtMs: 70 * 60_000 }),
                ),
              ),
          }),
        ),
      ),
    ),
  ),
);

it.effect("leaves a query that does not go to the gateway unattested", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { opened, runtime } = yield* startTurn({
        projectSettings: { env: { ANTHROPIC_BASE_URL: "https://api.anthropic.com" } },
      });
      assert.notInclude(JSON.stringify(opened[0]!.settings), "X-FWAI-Attestation");
      assert.isFalse(yield* runtime.attestationRenewalDue!);
    }).pipe(Effect.provide(Layer.mergeAll(testLayer, signing))),
  ),
);

// fwai: the driver gives a routed instance the gateway's endpoint and key helper.
it.effect("routes a Claude instance built by the driver through the gateway", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { opened } = yield* startTurn({
        driverEnvironment: [{ name: FWAI_GATEWAY_ROUTE_ENV, value: "1", sensitive: false }],
      });
      const settings = opened[0]!.settings as
        | { apiKeyHelper?: string; env?: Record<string, string> }
        | undefined;
      assert.equal(settings?.env?.ANTHROPIC_BASE_URL, "https://api-staging.fwaii.com");
      assert.include(settings?.apiKeyHelper, "__fwai-gateway-token");
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          testLayer,
          Layer.mock(CodexManagedTokenBroker.CodexManagedTokenBroker)({
            endpoint: Effect.succeed("/tmp/t3-token-test/s"),
          }),
          Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
            getEnvironmentId: Effect.succeed(EnvironmentId.make("environment-claude-driver")),
          }),
          ConfigProvider.layer(
            ConfigProvider.fromUnknown({
              T3CODE_FWAI_GATEWAY_URL: "https://api-staging.fwaii.com",
            }),
          ),
        ),
      ),
    ),
  ),
);
