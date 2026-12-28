// Calls through the real registration: the gates read raw arguments, and the tool gets them decoded.
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  type RuntimeMode,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import { McpSchema, McpServer, Tool, Toolkit } from "effect/ai";

import * as FwaiPeerLinksOff from "../../fwai/peerLinksOff.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as PersonalAgentService from "../../personalAgent/PersonalAgentService.ts";
import * as VaultService from "../../vault/VaultService.ts";
import * as McpHttpServer from "../McpHttpServer.ts";
import * as McpInvocationContext from "../McpInvocationContext.ts";
import * as McpToolAccess from "../McpToolAccess.ts";
import * as McpToolAccessTestkit from "../McpToolAccess.testkit.ts";
import * as OrchestratorMcpService from "../OrchestratorMcpService.ts";
import { OrchestratorToolkit } from "../toolkits/orchestrator/tools.ts";
import { JSON_TEXT_ARGUMENTS } from "./agentWorkGate.ts";

const WORK = "personal-agent-work-areq_1";
const { request_secret, delegate_task } = OrchestratorToolkit.tools;
const SecretToolkit = Toolkit.make(request_secret, delegate_task);

const invocationFor = (threadId: string, marker: string | undefined, runtimeMode: RuntimeMode) => ({
  environmentId: EnvironmentId.make("environment"),
  requestNamespace: `session-${threadId}`,
  thread: {
    threadId: ThreadId.make(threadId),
    providerSessionId: `session-${threadId}`,
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
  client: undefined,
  capabilities: new Set<McpInvocationContext.McpCapability>(["orchestration"]),
  issuedAt: 1,
  toolExposure: "deferred-proxy" as const,
  fwaiRun: {
    modes: { runtimeMode, interactionMode: "default" as const },
    ...(marker === undefined ? {} : { originAgentRequestId: marker }),
  },
});

const client = McpSchema.McpServerClient.of({
  clientId: 1,
  clientCapabilities: {},
  clientInfo: { name: "argument-values", version: "1.0.0" },
  protocolVersion: "2025-06-18",
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "argument-values", version: "1.0.0" },
  },
  getClient: Effect.die("unused"),
});

const layerCalls = (reached: Array<Record<string, unknown>>, asked: Array<unknown>) => {
  // The input as the tool gets it: a vault entry is used when it has a name and no value.
  const record = (input: object) =>
    Effect.sync(() => {
      reached.push(
        Object.fromEntries(Object.entries(input).filter(([, value]) => value !== undefined)),
      );
      return { status: "saved" as const, file: "/tmp/file" };
    });
  return Layer.mergeAll(
    McpHttpServer.toolkitRegistration(
      SecretToolkit,
      McpToolAccess.toLayer(SecretToolkit, {
        request_secret: McpToolAccess.actsAsCaller(record),
        delegate_task: McpToolAccess.actsAsCaller((input) =>
          Effect.andThen(record(input), Effect.die("recorded")),
        ),
      }),
    ),
    McpHttpServer.layerToolSearch,
  ).pipe(
    Layer.provide(Layer.succeed(FwaiPeerLinksOff.DisabledMcpTools, new Set<string>())),
    Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
    Layer.provide(
      Layer.mergeAll(
        McpToolAccessTestkit.liveThreadsLayer.pipe(Layer.orDie),
        Layer.succeed(
          OrchestratorMcpService.OrchestratorMcpService,
          {} as OrchestratorMcpService.OrchestratorMcpService["Service"],
        ),
        Layer.succeed(ProjectionStore.ProjectionStoreV2, {
          getThreadRecords: (id: ThreadId) =>
            Effect.succeed({ thread: { id, projectId: ProjectId.make("p"), deletedAt: null } }),
        } as unknown as ProjectionStore.ProjectionStoreV2["Service"]),
        Layer.succeed(PersonalAgentService.PersonalAgentService, {
          isRequestThread: () => false,
          currentWindow: Effect.succeed(null),
          workGranted: () => Effect.succeed(false),
          askForWork: (_key: string, need: unknown) =>
            Effect.sync(() => {
              asked.push(need);
              return "asked" as const;
            }),
        } as unknown as PersonalAgentService.PersonalAgentService["Service"]),
      ),
    ),
    Layer.provideMerge(NodeServices.layer),
  );
};

const call = (
  invocation: ReturnType<typeof invocationFor>,
  args: Record<string, unknown>,
  name = "request_secret",
) =>
  Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    for (const [tool, given] of [
      [name, args],
      ["tool_call", { name, arguments: args }],
    ] as const) {
      yield* server.callTool({ name: tool, arguments: given }).pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
        Effect.provideService(McpSchema.McpServerClient, client),
        Effect.provideService(VaultService.VaultService, {
          findByName: () => Effect.succeed({ type: "ok", entry: { id: "entry-1", name: "npm" } }),
        } as unknown as VaultService.VaultService["Service"]),
        Effect.exit,
      );
    }
  });

const base = { label: "npm", reason: "publish" };

it.effect("a null value never carries a vault entry past the gates", () => {
  const reached: Array<Record<string, unknown>> = [];
  const asked: Array<unknown> = [];
  return Effect.gen(function* () {
    const named = { ...base, name: "npm", value: null };
    for (const mode of ["auto", "full-access"] as const) {
      yield* call(invocationFor(WORK, "areq_1", mode), named);
      yield* call(invocationFor("work-task", "areq_1", mode), named);
    }
    // Supervised: an entry takes a card, and there is none to ask here.
    yield* call(invocationFor("own", undefined, "approval-required"), named);
    expect(reached).toEqual([]);
    // Only the work thread itself asks, directly and through tool_call, in both modes.
    expect(asked).toEqual(
      Array.from({ length: 4 }, () => ({ kind: "vault-use", entryId: "entry-1", name: "npm" })),
    );
  }).pipe(Effect.provide(layerCalls(reached, asked)));
});

it.effect("null for what was left out is ordinary work, in a colleague's work too", () => {
  const reached: Array<Record<string, unknown>> = [];
  const asked: Array<unknown> = [];
  return Effect.gen(function* () {
    const work = invocationFor(WORK, "areq_1", "auto");
    yield* call(work, { ...base, name: null, value: null });
    yield* call(work, { task: '{"threadId":"x"}', target: null, title: null }, "delegate_task");
    // The tool sees neither null, so the person's own prompt opens.
    expect(reached).toEqual([
      base,
      base,
      { task: '{"threadId":"x"}' },
      { task: '{"threadId":"x"}' },
    ]);
    expect(asked).toEqual([]);
  }).pipe(Effect.provide(layerCalls(reached, asked)));
});

const jsonTextPaths = (schema: unknown, path: string): ReadonlyArray<string> => {
  if (Array.isArray(schema)) return schema.flatMap((item) => jsonTextPaths(item, path));
  if (typeof schema !== "object" || schema === null) return [];
  const { properties, ...rest } = schema as Record<string, unknown>;
  return [
    ...(rest.contentMediaType === "application/json" ? [path] : []),
    ...Object.entries((properties ?? {}) as Record<string, unknown>).flatMap(([key, value]) =>
      jsonTextPaths(value, `${path}.${key}`),
    ),
    ...Object.values(rest).flatMap((value) => jsonTextPaths(value, path)),
  ];
};

it.effect("reads as JSON text exactly the arguments whose tools do", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const mcp = path.resolve(import.meta.dirname, "..");
    const files: Array<string> = [];
    for (const folder of ["toolkits", "fwai"]) {
      for (const name of yield* fs.readDirectory(path.join(mcp, folder))) {
        const file = path.join(mcp, folder, name, "tools.ts");
        if (yield* fs.exists(file).pipe(Effect.orElseSucceed(() => false))) files.push(file);
      }
    }
    const found = new Set<string>();
    let tools = 0;
    for (const file of files) {
      const exported = Object.values(
        (yield* Effect.promise(() => import(file))) as Record<string, unknown>,
      );
      for (const value of exported) {
        if (!Predicate.hasProperty(value, "tools")) continue;
        for (const tool of Object.values(value.tools as unknown as Record<string, Tool.Any>)) {
          tools += 1;
          for (const at of jsonTextPaths(Tool.getJsonSchema(tool), tool.name)) found.add(at);
        }
      }
    }
    expect(tools).toBeGreaterThan(100);
    expect([...found].sort()).toEqual(
      Object.entries(JSON_TEXT_ARGUMENTS)
        .flatMap(([tool, names]) => names.map((name) => `${tool}.${name}`))
        .sort(),
    );
  }).pipe(Effect.provide(NodeServices.layer)),
);
