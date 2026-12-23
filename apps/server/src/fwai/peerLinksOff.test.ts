import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import {
  AuthAccessReadScope,
  AuthAccessWriteScope,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  FWAI_WS_METHODS,
  PEER_LINK_THREAD_STREAM_ROUTE,
  ProviderInstanceId,
  WS_METHODS,
  WsRpcGroup,
} from "@t3tools/contracts";
import {
  T3_CODE_ORCHESTRATION_INSTRUCTIONS,
  t3AcpPromptWithInstructions,
  t3CodeOrchestrationSections,
} from "@t3tools/provider-core/server/orchestrationInstructions";
import { agentMcpToolName } from "@t3tools/shared/fwaiMcpNames";
import { mentionsPeerLinkTool, PEER_LINK_MCP_TOOLS } from "@t3tools/shared/fwaiPeerLinks";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import { McpServer } from "effect/ai";
import { HttpRouter, HttpServerResponse } from "effect/http";
import * as RpcTest from "effect/rpc/RpcTest";

import * as RpcAuthorization from "../auth/RpcAuthorization.ts";
import { RPC_REQUIRED_SCOPES } from "../auth/RpcAuthorization.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import { PeerLinks } from "../peer/PeerLinks.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import {
  CLAUDE_PROVIDER,
  makeClaudeQueryOptions,
} from "../orchestration-v2/Adapters/ClaudeAdapter.ts";
import { buildCodexAdditionalContext } from "../provider/CodexDeveloperInstructions.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ThreadAccessPolicy from "../threadShare/ThreadAccessPolicy.ts";
import * as PeerLinksOff from "./peerLinksOff.ts";
import { NodeHttpServer } from "@effect/platform-node";
import * as PeerLinksTestkit from "../peer/PeerLinks.testkit.ts";
import * as FwaiCallAuthorization from "./ws/FwaiCallAuthorization.ts";
import * as FwaiMcpToolList from "../../testkit/fwai/FwaiMcpToolList.ts";

describe("peer link RPCs", () => {
  const group = WsRpcGroup.omit(
    ...[...WsRpcGroup.requests.keys()].filter(
      (
        tag,
      ): tag is Exclude<
        keyof typeof RPC_REQUIRED_SCOPES,
        | typeof WS_METHODS.serverProbe
        | typeof WS_METHODS.peerLinksList
        | typeof WS_METHODS.threadHandoffStart
      > =>
        tag !== WS_METHODS.serverProbe &&
        tag !== WS_METHODS.peerLinksList &&
        tag !== WS_METHODS.threadHandoffStart,
    ),
  );
  const ownerScopes = [
    AuthAccessReadScope,
    AuthAccessWriteScope,
    AuthOrchestrationReadScope,
    AuthOrchestrationOperateScope,
  ];

  const allowAll = Layer.mock(ThreadAccessPolicy.ThreadAccessPolicy)({
    authorizeCall: () => Effect.void,
  });

  const setup = () => {
    const handled: Array<string> = [];
    const layer = Layer.mergeAll(
      group.toLayerHandler(WS_METHODS.serverProbe, () =>
        Effect.sync(() => handled.push(WS_METHODS.serverProbe)).pipe(Effect.as({})),
      ),
      group.toLayerHandler(WS_METHODS.peerLinksList, () =>
        Effect.sync(() => handled.push(WS_METHODS.peerLinksList)).pipe(Effect.as({ links: [] })),
      ),
      group.toLayerHandler(WS_METHODS.threadHandoffStart, () =>
        Effect.sync(() => handled.push(WS_METHODS.threadHandoffStart)).pipe(
          Effect.andThen(Effect.never),
        ),
      ),
      RpcAuthorization.layer(ownerScopes),
    );
    return { handled, layer };
  };

  it.effect("refuses peer link and handoff RPCs to the owner without running them", () =>
    Effect.gen(function* () {
      const { handled, layer } = setup();
      // Same order as ws.ts: the session's authorization wraps the scope layer.
      const client = yield* RpcTest.makeClient(group).pipe(
        Effect.provide(layer),
        FwaiCallAuthorization.provide(undefined),
        Effect.provide(allowAll),
      );

      expect(yield* client[WS_METHODS.peerLinksList]({}).pipe(Effect.flip)).toMatchObject({
        _tag: "EnvironmentAuthorizationError",
        message: PeerLinksOff.PEER_LINKS_NOT_ENABLED_MESSAGE,
      });
      expect(
        yield* client[WS_METHODS.threadHandoffStart]({
          threadId: "thread-1",
          environmentId: "environment-2",
        } as never).pipe(Effect.flip),
      ).toMatchObject({
        _tag: "EnvironmentAuthorizationError",
        message: PeerLinksOff.PEER_LINKS_NOT_ENABLED_MESSAGE,
      });
      expect(yield* client[WS_METHODS.serverProbe]({})).toEqual({});
      expect(handled).toEqual([WS_METHODS.serverProbe]);
    }).pipe(Effect.scoped),
  );

  it.effect("refuses every peer link and handoff method and no linked-threads method", () =>
    Effect.gen(function* () {
      const peerMethods = Object.entries(WS_METHODS)
        .filter(([key]) => key.startsWith("peerLinks") || key.startsWith("threadHandoff"))
        .map(([, method]) => method);
      expect(peerMethods.length).toBe(14);
      const guard = (method: string) =>
        FwaiCallAuthorization.guard(Effect.void, method, {}).pipe(
          FwaiCallAuthorization.provide(undefined),
          Effect.provide(allowAll),
        );
      for (const method of peerMethods) {
        const refused = yield* guard(method).pipe(Effect.flip);
        expect(refused.message, method).toBe(PeerLinksOff.PEER_LINKS_NOT_ENABLED_MESSAGE);
      }
      for (const method of Object.values(FWAI_WS_METHODS)) yield* guard(method);
    }),
  );
});

describe("peer link HTTP routes", () => {
  it("answer 403 before upstream's handlers; linked-thread routes still run", async () => {
    const layerRoutes = Layer.effectDiscard(
      Effect.gen(function* () {
        const router = yield* HttpRouter.HttpRouter;
        for (const path of [
          "/api/peer-link/client-pairing",
          PEER_LINK_THREAD_STREAM_ROUTE,
          "/api/link/envelope",
        ] as const) {
          yield* router.add("*", path, HttpServerResponse.text("handled"));
        }
      }),
    );
    const { handler, dispose } = HttpRouter.toWebHandler(
      Layer.merge(layerRoutes, PeerLinksOff.layerHttp),
      { disableLogger: true },
    );
    try {
      for (const path of [
        "/api/peer-link/client-pairing",
        `${PEER_LINK_THREAD_STREAM_ROUTE}?threadId=t`,
      ]) {
        const response = await handler(new Request(`http://localhost${path}`, { method: "POST" }));
        expect(response.status, path).toBe(403);
        expect(await response.json()).toMatchObject({ error: "peer_links_not_enabled" });
      }
      const envelope = await handler(
        new Request("http://localhost/api/link/envelope", { method: "POST" }),
      );
      expect(await envelope.text()).toBe("handled");
    } finally {
      await dispose();
    }
  });
});

describe("thread groups setting", () => {
  const layerServerSettings = ServerSettings.layer.pipe(
    Layer.provide(ServerSecretStore.layer),
    Layer.provide(ManagedPolicy.layerTest()),
    Layer.provideMerge(Layer.fresh(SqlitePersistence.layerMemory)),
    Layer.provideMerge(
      Layer.fresh(ServerConfig.layerTest(process.cwd(), { prefix: "fwai-peer-links-off-" })),
    ),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );

  it.effect("holds upstream Thread groups off too", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      yield* fs.writeFileString(config.settingsPath, `{ "threadGroupsEnabled": true }`);
      const service = yield* ServerSettings.ServerSettingsService;
      expect((yield* service.getSettings).threadGroupsEnabled).toBe(false);
      yield* service.updateSettings({ threadGroupsEnabled: true });
      expect((yield* service.getSettings).threadGroupsEnabled).toBe(false);
    }).pipe(Effect.provide(layerServerSettings)),
  );
});

describe("peer link MCP tools", () => {
  it.effect("are not registered; fwai's link tools are", () =>
    Effect.gen(function* () {
      const mcp = yield* McpServer.McpServer;
      const names = mcp.tools.map(({ tool }) => tool.name);
      for (const tool of PEER_LINK_MCP_TOOLS) {
        expect(names).not.toContain(tool);
        expect(names).not.toContain(agentMcpToolName(tool));
      }
      for (const tool of ["fwai_link_peers", "fwai_link_assign", "fwai_link_activity"]) {
        expect(names).toContain(agentMcpToolName(tool));
      }
      const advertised = mcp.tools.map(({ tool }) =>
        JSON.stringify({ description: tool.description, inputSchema: tool.inputSchema }),
      );
      expect(advertised.filter(mentionsPeerLinkTool)).toEqual([]);
    }).pipe(Effect.provide(FwaiMcpToolList.layerRegisteredTools)),
  );
});

describe("agent instructions", () => {
  it("name no peer link tool", () => {
    const claude = makeClaudeQueryOptions({
      modelSelection: {
        instanceId: ProviderInstanceId.make(CLAUDE_PROVIDER),
        model: "claude-opus-5-5",
      },
      nativeThreadId: "peer-links-off",
      resume: false,
      cwd: null,
      mcpServers: { "fwai-code": { type: "http", url: "http://127.0.0.1/mcp" } },
    }).systemPrompt;
    const codex = Object.values(
      buildCodexAdditionalContext(
        { model: "gpt-6.1-sol", modelName: "GPT-6.1 Sol", reasoningEffort: "high" },
        { browser: true, device: true },
      ),
    ).map((entry) => entry.value);
    const texts = [
      T3_CODE_ORCHESTRATION_INSTRUCTIONS,
      ...t3CodeOrchestrationSections(false),
      JSON.stringify(claude),
      ...codex,
      t3AcpPromptWithInstructions({
        prompt: "hi",
        state: {
          interactionMode: "default",
          hasT3Mcp: true,
          hasDeviceTools: true,
          hasBrowserTools: true,
        },
      }),
    ];
    expect(texts.filter(mentionsPeerLinkTool)).toEqual([]);
    // The rest of the guidance is still there.
    expect(T3_CODE_ORCHESTRATION_INSTRUCTIONS).toContain("fwai_code_thread_read");
  });
});

describe("peer link denial", () => {
  const laptop = PeerLinksTestkit.descriptorOf("environment-laptop", "Laptop");
  const box = PeerLinksTestkit.descriptorOf("environment-box", "Box");
  // Each box on a socket of its own.
  const serveBox = Layer.build(Layer.fresh(NodeHttpServer.layerTest)).pipe(
    Effect.flatMap((server) =>
      PeerLinksTestkit.servePeer(box, Layer.empty).pipe(Effect.provideContext(server)),
    ),
  );
  const linking = Layer.build(PeerLinksTestkit.layerLinkingEnvironment(laptop)).pipe(
    Effect.map((context) => Context.get(context, PeerLinks)),
  );

  it.effect("refuses linking here and pairing there while the runtime holds links off", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const offBox = yield* PeerLinksOff.provideLinkDenial(serveBox);
        const offLinks = yield* PeerLinksOff.provideLinkDenial(linking);
        const onLinks = yield* linking;

        expect(yield* PeerLinksTestkit.linkTo(offLinks, offBox).pipe(Effect.flip)).toMatchObject({
          reason: "disabled",
          message: PeerLinksOff.PEER_LINKS_NOT_ENABLED_MESSAGE,
        });
        const refusedThere = yield* PeerLinksTestkit.linkTo(onLinks, offBox).pipe(Effect.flip);
        expect(refusedThere.message).toContain(PeerLinksOff.PEER_LINKS_NOT_ENABLED_MESSAGE);
        expect(yield* offBox.linkedSessions).toEqual([]);

        const onBox = yield* serveBox;
        yield* PeerLinksTestkit.linkTo(onLinks, onBox);
        expect(yield* onBox.linkedSessions).toHaveLength(1);
      }),
    ),
  );
});
