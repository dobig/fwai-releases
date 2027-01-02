import { CodexSettings, ProviderSessionId, ThreadId } from "@t3tools/contracts";
import * as AdapterHarness from "@t3tools/provider-testing/adapterHarness";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { FWAI_ATTESTATION_HEADER } from "@t3tools/shared/fwaiGateway";
import { assert, describe, it } from "@effect/vitest";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";

import * as FwaiAttestation from "../../../fwaiGateway/FwaiAttestation.ts";
import { jobsGoLive } from "../../../personalAgent/jobs/jobsLive.ts";
import * as ProviderReplayHarness from "../../../../testkit/ProviderReplayHarness.ts";
import * as CodexAdapter from "../CodexAdapter.ts";
import {
  codexRpcError,
  makeFakeCodexClient,
  type FakeCodexClientOptions,
} from "../CodexFakeClient.ts";
import * as FwaiCodex from "./codexAdapter.ts";

const DEFAULT_CODEX_SETTINGS = Schema.decodeSync(CodexSettings)({});
const ATTESTATION_KEY = `model_providers.fwai_gateway.http_headers.${FWAI_ATTESTATION_HEADER}`;
const GATEWAY_CONFIG = {
  model_providers: { fwai_gateway: { base_url: "https://api.fwaii.com/v1" } },
};
const MODEL_SELECTION = { instanceId: CodexAdapter.CODEX_DEFAULT_INSTANCE_ID, model: "gpt-5.4" };
const RUNTIME_POLICY = ProviderAdapter.ProviderAdapterRuntimePolicy.make({
  runtimeMode: "full-access",
  interactionMode: "default",
  cwd: "/workspace",
});

const layer = Layer.mergeAll(
  AdapterHarness.testLayer(),
  Layer.succeed(FwaiAttestation.FwaiAttestation, {
    registration: () => Effect.succeed(null),
    report: () => Effect.void,
    sign: () => Effect.succeedSome({ token: "signed", expiresAtMs: 4_102_444_800_000 }),
  }),
);

const openGatewayHarness = Effect.fn("FwaiCodexAdapter.test.open")(function* (input: {
  readonly scenario: string;
  readonly client: FakeCodexClientOptions;
}) {
  const fake = yield* makeFakeCodexClient(input.client);
  const adapter = yield* CodexAdapter.makeCodexAdapter({
    instanceId: CodexAdapter.CODEX_DEFAULT_INSTANCE_ID,
    settings: DEFAULT_CODEX_SETTINGS,
    environment: {},
    clientFactory: { open: () => Effect.succeed(fake.client) },
    digest: yield* Digest.Digest,
    sampleUsage: { record: () => Effect.void }, // fwai: no prompt suggestions here
    fileSystem: yield* FileSystem.FileSystem,
    idAllocator: yield* IdAllocator.IdAllocatorV2,
    serverConfig: yield* ProviderReplayHarness.makeReplayServerConfig(input.scenario).pipe(
      Effect.orDie,
    ),
  });
  const harness = yield* AdapterHarness.open(adapter, {
    threadId: ThreadId.make(`thread-${input.scenario}`),
    providerSessionId: ProviderSessionId.make(`provider-session-${input.scenario}`),
    modelSelection: MODEL_SELECTION,
    runtimePolicy: RUNTIME_POLICY,
  });
  const thread = yield* harness.ensureThread({
    threadId: harness.defaultThreadId,
    modelSelection: MODEL_SELECTION,
    runtimePolicy: RUNTIME_POLICY,
  });
  return { harness, thread, controller: fake.controller };
});

const configOf = (params: unknown): Record<string, unknown> =>
  Predicate.hasProperty(params, "config") && Predicate.isObject(params.config)
    ? { ...params.config }
    : {};

describe("CodexAdapter on the fwai Gateway", () => {
  // The reload after a stdio MCP server is removed keeps sending the gateway attestation.
  it.effect(
    "reloads a thread whose stdio MCP server was removed with the fwai Gateway attestation",
    () =>
      Effect.gen(function* () {
        let configuredMcpServers: Record<string, unknown> = {
          alpha: { command: "python3" },
          beta: { command: "node" },
        };
        let loaded = false;
        let loadedConfig: Record<string, unknown> = {};
        let turns = 0;
        const { thread } = yield* openGatewayHarness({
          scenario: "fwai-attested-removed-stdio-mcp",
          client: {
            onRequest: (method, params, _controller, fallback) => {
              switch (method) {
                case "config/read":
                  return Effect.succeed({
                    config: { mcp_servers: configuredMcpServers, ...GATEWAY_CONFIG },
                    origins: {},
                  });
                case "thread/start":
                  loaded = true;
                  loadedConfig = configOf(params);
                  return fallback();
                case "thread/unsubscribe":
                  loaded = false;
                  loadedConfig = {};
                  return fallback();
                case "thread/resume":
                  // Codex keeps a loaded thread's config overrides on an in-place resume.
                  if (!loaded) {
                    loaded = true;
                    loadedConfig = configOf(params);
                  }
                  return fallback();
                case "turn/start": {
                  // Codex rejects an env override for a server the config no longer defines.
                  const orphan = Object.keys(loadedConfig).some((key) => {
                    const name = /^mcp_servers\.([^.]+)\.env\./.exec(key)?.[1];
                    return name !== undefined && !(name in configuredMcpServers);
                  });
                  if (orphan) {
                    return Effect.fail(
                      codexRpcError(
                        method,
                        -32603,
                        "failed to load workspace requirements: invalid data",
                      ),
                    );
                  }
                  turns += 1;
                  return fallback();
                }
                default:
                  return fallback();
              }
            },
          },
        });

        yield* thread.turn("attempt-1");
        configuredMcpServers = { alpha: { command: "python3" } };
        yield* thread.turn("attempt-2");

        assert.equal(turns, 2);
        assert.isUndefined(loadedConfig["mcp_servers.beta.env.T3CODE_THREAD_ID"]);
        assert.equal(loadedConfig[ATTESTATION_KEY], "signed");
      }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  // A thread resumed for an MCP request keeps sending the gateway attestation.
  it.effect("resumes an unloaded native thread with the fwai Gateway attestation", () =>
    Effect.gen(function* () {
      let reads = 0;
      const { harness, thread, controller } = yield* openGatewayHarness({
        scenario: "fwai-attested-thread-recovery",
        client: {
          onRequest: (method, params, _controller, fallback) => {
            if (method === "config/read")
              return Effect.succeed({ config: GATEWAY_CONFIG, origins: {} });
            if (method === "mcpServer/resource/read") {
              reads += 1;
              return reads === 1
                ? Effect.fail(
                    codexRpcError(
                      method,
                      -32600,
                      `thread not found: ${(params as { readonly threadId: string }).threadId}`,
                    ),
                  )
                : Effect.succeed({ contents: [] });
            }
            return fallback();
          },
        },
      });
      yield* harness.session.mcpApps!.readResource({
        providerThread: thread.currentProviderThread(),
        server: "weather",
        uri: "ui://weather/dashboard",
      });
      const resumes = controller.requests().filter((request) => request.method === "thread/resume");
      assert.equal(resumes.length, 1);
      assert.equal(configOf(resumes[0]?.params)[ATTESTATION_KEY], "signed");
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  // Resuming a thread for a turn keeps sending the gateway attestation.
  it.effect("resumes a thread for a turn with the fwai Gateway attestation", () =>
    Effect.gen(function* () {
      const { harness, thread, controller } = yield* openGatewayHarness({
        scenario: "fwai-attested-thread-resume",
        client: {
          onRequest: (method, _params, _controller, fallback) =>
            method === "config/read"
              ? Effect.succeed({ config: GATEWAY_CONFIG, origins: {} })
              : fallback(),
        },
      });
      yield* harness.session.resumeThread({
        providerThread: thread.currentProviderThread(),
        modelSelection: MODEL_SELECTION,
        runtimePolicy: RUNTIME_POLICY,
      });
      const resumes = controller.requests().filter((request) => request.method === "thread/resume");
      assert.equal(resumes.length, 1);
      assert.equal(configOf(resumes[0]?.params)[ATTESTATION_KEY], "signed");
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );
});

describe("CodexAdapter in fwai Bot's window", () => {
  it.effect("gives the window's thread no hook of fwai's and asks Codex nothing for one", () =>
    Effect.gen(function* () {
      yield* Effect.acquireRelease(Effect.sync(jobsGoLive), (off) => Effect.sync(off));
      const asked: Array<string> = [];
      // A Codex that would name and hash a hook, as the old lookup stop asked it to.
      const raw = {
        request: (method: string) =>
          Effect.sync(() => {
            asked.push(method);
            switch (method) {
              case "config/read":
                return { layers: [{ name: { type: "sessionFlags" }, config: { hooks: {} } }] };
              case "thread/start":
                return { thread: { id: "probe" } };
              case "hooks/list":
                return {
                  data: [
                    {
                      hooks: [
                        {
                          key: "flags:0",
                          currentHash: "sha256:1",
                          source: "sessionFlags",
                          tool: "fwai_code_lookup_gate",
                        },
                      ],
                    },
                  ],
                };
              default:
                return {};
            }
          }),
      };
      const client = { request: () => Effect.succeed({ config: {} }), raw };
      const fwai = yield* FwaiCodex.attestation(Effect.void, client, {});
      const window = "personal-agent-00000000-0000-4000-8000-000000001085";
      const config = yield* fwai.of({ runtimePolicy: { cwd: "/home/user/agent" } }, "n", window);
      assert.notProperty(config, "hooks");
      assert.isEmpty(asked);
    }).pipe(Effect.scoped),
  );
});
