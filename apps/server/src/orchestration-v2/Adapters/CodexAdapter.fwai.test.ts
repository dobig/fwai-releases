import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  CheckpointId,
  CodexSettings,
  EnvironmentId,
  ProviderInstanceId,
  type OrchestrationV2ProviderTurn,
  type ModelSelection,
  ProviderSessionId,
  ProviderTurnId,
  ThreadId,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { FWAI_ATTESTATION_HEADER } from "@t3tools/shared/fwaiGateway";
import type * as CodexClient from "effect-codex-app-server/client";
import * as Digest from "effect/crypto/Digest";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { TestClock } from "effect/testing";

import * as FwaiAttestation from "../../fwaiGateway/FwaiAttestation.ts";
import {
  CODEX_GATEWAY_PROVIDER_ID,
  FWAI_GATEWAY_PROJECT_ENV,
  FWAI_GATEWAY_ROUTE_ENV,
} from "../../fwaiGateway/routeEnv.ts";
import * as ProviderReplayHarness from "../../../testkit/ProviderReplayHarness.ts";
import * as CodexAdapter from "./CodexAdapter.ts";

// fwai: the gateway provider, the quota project and X-FWAI-Attestation reach every Codex thread
// start, fork and resume, and the session asks for a restart before the header expires.

const DEFAULT_CODEX_SETTINGS = Schema.decodeSync(CodexSettings)({});
const modelSelection = {
  instanceId: CodexAdapter.CODEX_DEFAULT_INSTANCE_ID,
  model: "gpt-5.4",
} satisfies ModelSelection;
const runtimePolicy = ProviderAdapter.ProviderAdapterRuntimePolicy.make({
  runtimeMode: "full-access",
  interactionMode: "default",
  cwd: "/workspace",
});
const ATTESTATION_KEY = `model_providers.fwai_gateway.http_headers.${FWAI_ATTESTATION_HEADER}`;
const HOUR_MS = 60 * 60 * 1000;

const codexThread = (id: string) => ({
  id,
  sessionId: id,
  projectId: null,
  forkedFromId: null,
  preview: "",
  ephemeral: false,
  modelProvider: CODEX_GATEWAY_PROVIDER_ID,
  createdAt: 1782622440,
  updatedAt: 1782622440,
  status: { type: "idle" },
  path: `/tmp/${id}.jsonl`,
  cwd: "/workspace",
  cliVersion: "0.171.0",
  source: "vscode",
  threadSource: null,
  agentNickname: null,
  agentRole: null,
  gitInfo: null,
  name: null,
  turns: [],
});

interface Recorded {
  readonly method: string;
  readonly params: { readonly config?: Record<string, unknown>; readonly modelProvider?: string };
}

/** An app-server that answers what a thread start, fork and rollback ask, and records requests. */
const fakeClient = (requests: Array<Recorded>) => {
  const answer = (method: string, params: unknown): unknown => {
    requests.push({ method, params: params as Recorded["params"] });
    switch (method) {
      case "initialize":
        return {
          userAgent: "codex/0.171.0",
          codexHome: "/tmp/codex-home",
          platformFamily: "unix",
          platformOs: "macos",
        };
      case "config/read":
        return {
          config: { model_providers: { fwai_gateway: { base_url: "https://api.fwaii.com/v1" } } },
          origins: {},
        };
      case "thread/start":
        return {
          thread: codexThread("native-fwai-start"),
          model: "gpt-5.4",
          modelProvider: CODEX_GATEWAY_PROVIDER_ID,
          serviceTier: null,
          cwd: "/workspace",
          instructionSources: [],
          approvalPolicy: "never",
          approvalsReviewer: "user",
          sandbox: { type: "dangerFullAccess" },
          reasoningEffort: "medium",
        };
      case "thread/fork":
        return { thread: codexThread("native-fwai-fork") };
      case "thread/read":
        return { thread: { historyMode: "paginated", status: { type: "notLoaded" } } };
      case "thread/resume":
        return { thread: codexThread("native-fwai-start") };
      case "thread/revert":
        return { thread: codexThread("native-fwai-start") };
      default:
        return {};
    }
  };
  const request = (method: string, params: unknown) => Effect.sync(() => answer(method, params));
  return {
    raw: { request, notify: () => Effect.void },
    awaitTermination: Effect.never,
    request,
    notify: () => Effect.void,
    handleServerRequest: () => Effect.void,
    handleServerNotification: () => Effect.void,
    handleUnknownServerRequest: () => Effect.void,
    handleUnknownServerNotification: () => Effect.void,
  } as unknown as CodexClient.CodexAppServerClient["Service"];
};

const openSession = (scenario: string) =>
  Effect.gen(function* () {
    const requests: Array<Recorded> = [];
    const environments: Array<NodeJS.ProcessEnv> = [];
    const adapter = yield* CodexAdapter.makeCodexAdapter({
      instanceId: CodexAdapter.CODEX_DEFAULT_INSTANCE_ID,
      settings: DEFAULT_CODEX_SETTINGS,
      environment: { [FWAI_GATEWAY_ROUTE_ENV]: "1" },
      clientFactory: {
        open: (input) =>
          Effect.sync(() => {
            environments.push(input.environment);
            return fakeClient(requests);
          }),
      },
      digest: yield* Digest.Digest,
      sampleUsage: { record: () => Effect.void }, // fwai: no prompt suggestions here
      fileSystem: yield* FileSystem.FileSystem,
      idAllocator: yield* IdAllocator.IdAllocatorV2,
      serverConfig: yield* ProviderReplayHarness.makeReplayServerConfig(scenario).pipe(
        Effect.orDie,
      ),
      continuationRequests: { offer: () => Effect.void },
      watchCommandStops: () => Effect.void,
    });
    const threadId = ThreadId.make(`thread-${scenario}`);
    const runtime = yield* adapter.openSession({
      threadId,
      providerSessionId: ProviderSessionId.make(`provider-session-${scenario}`),
      modelSelection,
      runtimePolicy,
      fwaiGatewayProjectId: "project-quota",
    });
    const providerThread = yield* runtime.ensureThread({ threadId, modelSelection, runtimePolicy });
    const sent = (method: string) => requests.filter((request) => request.method === method);
    return { runtime, providerThread, environments, sent };
  });

const signing = Layer.succeed(FwaiAttestation.FwaiAttestation, {
  registration: () => Effect.succeed(null),
  report: () => Effect.void,
  sign: () => Effect.succeedSome({ token: "signed", expiresAtMs: HOUR_MS }),
});
const testLayer = Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer, signing).pipe(
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

it.effect("starts a routed thread on the gateway with its quota project and attestation", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { runtime, providerThread, environments, sent } = yield* openSession("fwai-start");
      assert.equal(environments[0]?.[FWAI_GATEWAY_PROJECT_ENV], "project-quota");
      const [start] = sent("thread/start");
      assert.equal(start?.params.modelProvider, CODEX_GATEWAY_PROVIDER_ID);
      assert.equal(start?.params.config?.[ATTESTATION_KEY], "signed");
      assert.deepEqual(providerThread.nativeMetadata, {
        modelProviderId: CODEX_GATEWAY_PROVIDER_ID,
      });
      assert.isDefined(runtime.attestationRenewalDue);
      assert.isFalse(yield* runtime.attestationRenewalDue!);
      yield* TestClock.adjust(Duration.minutes(31));
      assert.isTrue(yield* runtime.attestationRenewalDue!);
    }).pipe(Effect.provide(testLayer)),
  ),
);

it.effect("forks a thread with the attestation", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { runtime, providerThread, sent } = yield* openSession("fwai-fork");
      yield* runtime.forkThread({
        sourceProviderThread: providerThread,
        targetThreadId: ThreadId.make("thread-fwai-fork-target"),
      });
      const [fork] = sent("thread/fork");
      assert.equal(fork?.params.config?.[ATTESTATION_KEY], "signed");
    }).pipe(Effect.provide(testLayer)),
  ),
);

it.effect("resumes an unloaded thread for a rollback with the attestation", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { runtime, providerThread, sent } = yield* openSession("fwai-rollback");
      yield* runtime
        .rollbackThread({
          providerThread,
          target: {
            type: "thread_start",
            checkpointId: CheckpointId.make("checkpoint-fwai-rollback"),
            appRunOrdinal: 0,
          },
          providerThreadTurns: [
            {
              id: ProviderTurnId.make("provider-turn-fwai-rollback"),
              providerThreadId: providerThread.id,
              ordinal: 1,
              status: "completed",
              nativeTurnRef: { driver: "codex", nativeId: "native-turn-1", strength: "strong" },
            } as unknown as OrchestrationV2ProviderTurn,
          ],
        })
        .pipe(Effect.exit);
      const [resume] = sent("thread/resume");
      assert.equal(resume?.params.config?.[ATTESTATION_KEY], "signed");
    }).pipe(Effect.provide(testLayer)),
  ),
);

it.effect(
  "approves only run_on_local and the read and plugin tools on Codex's side, on both of fwai's servers",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const scenario = "fwai-run-on-local";
        yield* (yield* McpProviderSessions.McpProviderSessions).set({
          environmentId: EnvironmentId.make("environment-fwai-run-on-local"),
          threadId: ThreadId.make(`thread-${scenario}`),
          providerSessionId: `provider-session-${scenario}`,
          providerInstanceId: ProviderInstanceId.make("codex"),
          endpoint: "http://127.0.0.1:43123/mcp",
          authorizationHeader: "Bearer secret-codex-token",
          browserToolsAvailable: true,
        });
        const { sent } = yield* openSession(scenario);
        const config = sent("thread/start")[0]?.params.config ?? {};
        // Codex reads mcp_servers.<name>.tools.<tool>.approval_mode; LocalExecService asks instead.
        const approvals = {
          run_on_local: { approval_mode: "approve" },
          fwai_code_tool_permissions: { approval_mode: "approve" },
          fwai_code_plugin_query: { approval_mode: "approve" },
          fwai_code_plugin_call: { approval_mode: "approve" },
        };
        for (const server of ["mcp_servers.fwai-code", "mcp_servers.fwai-code-direct"]) {
          assert.deepEqual(Reflect.get(Object(config[server]), "tools"), approvals, server);
        }
        const approvalKeys = Object.entries(config).filter(
          ([key, value]) => key.includes("approval") || JSON.stringify(value).includes("approval"),
        );
        assert.deepEqual(
          approvalKeys.map(([key]) => key),
          ["mcp_servers.fwai-code", "mcp_servers.fwai-code-direct"],
        );
      }).pipe(Effect.provide(testLayer)),
    ),
);
