// fwai: `fwai_code_plugins` through `/mcp` follows Labs → Plugins per request: off, tools/list and
// tool_search leave it out and a direct call is refused; on, it is back, and `guide` reads through
// tool_search and tool_call too.
import { NodeHttpServer } from "@effect/platform-node";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { EnvironmentId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { HttpBody, HttpClient, HttpRouter } from "effect/http";

import * as ServerConfig from "../../../config.ts";
import * as ServerEnvironment from "../../../environment/ServerEnvironment.ts";
import * as FwaiPluginService from "../../../fwai/plugins/FwaiPluginService.ts";
import * as SqlitePersistence from "../../../persistence/Sqlite.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as McpHttpServer from "../../McpHttpServer.ts";
import type * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpSessionRegistry from "../../McpSessionRegistry.ts";
import * as McpToolAccessTestkit from "../../McpToolAccess.testkit.ts";
import * as PluginsHandlers from "./handlers.ts";
import { FwaiPluginsToolkit } from "./tools.ts";

const environmentId = EnvironmentId.make("environment-plugins-switch");

const scope = (token: string): McpInvocationContext.McpThreadInvocationScope => ({
  environmentId,
  requestNamespace: token,
  thread: {
    threadId: ThreadId.make(`thread-${token}`),
    providerSessionId: token,
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
  client: undefined,
  capabilities: new Set(["orchestration"]),
  issuedAt: 1,
});

const serverLayer = (settings: ServerSettings.ServerSettingsService["Service"]) =>
  McpHttpServer.layerMcpTransport(
    Layer.mergeAll(
      McpHttpServer.toolkitRegistration(FwaiPluginsToolkit, PluginsHandlers.layer),
      McpHttpServer.layerToolSearch,
    ),
  ).pipe(
    Layer.provide(McpToolAccessTestkit.liveThreadsLayer),
    Layer.provide(
      Layer.succeed(McpSessionRegistry.McpSessionRegistry, {
        resolve: (token: string) => Effect.succeed(scope(token)),
      } as unknown as McpSessionRegistry.McpSessionRegistry["Service"]),
    ),
    Layer.provide(
      Layer.succeed(ServerEnvironment.ServerEnvironment, {
        getDescriptor: Effect.succeed({ environmentId }),
      } as unknown as ServerEnvironment.ServerEnvironment["Service"]),
    ),
    Layer.provide(FwaiPluginService.layer),
    Layer.provide(Layer.succeed(ServerSettings.ServerSettingsService, settings)),
    Layer.provide(
      Layer.mergeAll(
        SqlitePersistence.layerMemory,
        SecureRandom.layerWebCrypto,
        ServerConfig.layerTest(process.cwd(), { prefix: "fwai-plugins-switch-mcp-" }).pipe(
          Layer.provide(NodeServices.layer),
        ),
        NodeServices.layer,
      ),
    ),
  );

it.effect("fwai_code_plugins is listed, found and callable only while Labs → Plugins is on", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const settings = yield* ServerSettings.ServerSettingsService;
      yield* HttpRouter.serve(serverLayer(settings), {
        disableListenLog: true,
        disableLogger: true,
      }).pipe(Layer.build);
      const httpClient = yield* HttpClient.HttpClient;
      const headers = {
        accept: "application/json, text/event-stream",
        authorization: "Bearer pluginsToken",
      };
      const initialize = yield* httpClient.post("/mcp", {
        headers,
        body: HttpBody.text(
          `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"probe","version":"1.0.0"}}}`,
          "application/json",
        ),
      });
      let id = 1;
      const rpc = (method: string, params: Record<string, unknown>) =>
        Effect.gen(function* () {
          id += 1;
          const response = yield* httpClient.post("/mcp", {
            headers: {
              ...headers,
              "mcp-session-id": initialize.headers["mcp-session-id"]!,
              "mcp-protocol-version": "2025-06-18",
            },
            body: HttpBody.text(
              JSON.stringify({ jsonrpc: "2.0", id, method, params }),
              "application/json",
            ),
          });
          // A tool call can answer as an event stream; its last `data:` line is the response.
          const text = yield* response.text;
          const body = text.startsWith("{")
            ? text
            : text
                .split("\n")
                .filter((line) => line.startsWith("data: "))
                .at(-1)!
                .slice("data: ".length);
          return JSON.parse(body) as {
            readonly error?: { readonly message: string };
            readonly result: {
              readonly tools?: ReadonlyArray<{ readonly name: string }>;
              readonly isError?: boolean;
              readonly content?: ReadonlyArray<{ readonly text?: string }>;
              readonly structuredContent?: {
                readonly tools?: ReadonlyArray<{ readonly name: string }>;
              };
            };
          };
        });
      const view = Effect.gen(function* () {
        const listed = yield* rpc("tools/list", {});
        const searched = yield* rpc("tools/call", {
          name: "tool_search",
          arguments: { query: "plugins" },
        });
        const called = yield* rpc("tools/call", {
          name: "fwai_code_plugins",
          arguments: { action: "list" },
        });
        return {
          listed: listed.result.tools?.map((tool) => tool.name),
          searched: searched.result.structuredContent?.tools?.map((tool) => tool.name),
          called,
        };
      });

      const off = yield* view;
      expect(off.listed).not.toContain("fwai_code_plugins");
      expect(off.searched).toEqual([]);
      // The MCP server refuses a hidden tool before its handler; FwaiPluginService refuses too.
      expect(off.called.error?.message).toMatch(/not found/);

      yield* settings.updateSettings({ fwaiPluginsEnabled: true });
      const on = yield* view;
      expect(on.listed).toContain("fwai_code_plugins");
      expect(on.searched).toContain("fwai_code_plugins");
      expect(on.called.error).toBeUndefined();
      expect(on.called.result.isError).not.toBe(true);
      // An agent asked to build a plugin finds the tool and reads the guide through tool_call.
      const found = yield* rpc("tools/call", {
        name: "tool_search",
        arguments: { query: "build a plugin" },
      });
      expect(found.result.structuredContent?.tools?.[0]?.name).toBe("fwai_code_plugins");
      const guide = yield* rpc("tools/call", {
        name: "tool_call",
        arguments: { name: "fwai_code_plugins", arguments: { action: "guide" } },
      });
      expect(guide.result.isError).not.toBe(true);
      expect(guide.result.content?.[0]?.text).toContain("# Building a fwai plugin");

      yield* settings.updateSettings({ fwaiPluginsEnabled: false });
      expect((yield* view).listed).not.toContain("fwai_code_plugins");
    }),
  ).pipe(
    Effect.provide(
      Layer.merge(NodeHttpServer.layerTest, ServerSettings.ServerSettingsService.layerTest()),
    ),
  ),
);
