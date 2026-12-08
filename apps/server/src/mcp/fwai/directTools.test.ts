import { NodeHttpServer } from "@effect/platform-node";
import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  OrchestratorMcpFailure,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import { MCP_DIRECT_TOOLS_HEADER } from "@t3tools/provider-core/server/mcpSession";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { Tool, Toolkit } from "effect/ai";
import { HttpBody, HttpClient, HttpRouter } from "effect/http";

import * as ServerSettings from "../../serverSettings.ts";
import * as McpHttpServer from "../McpHttpServer.ts";
import * as McpInvocationContext from "../McpInvocationContext.ts";
import * as McpSessionRegistry from "../McpSessionRegistry.ts";
import * as McpToolAccess from "../McpToolAccess.ts";
import * as McpToolAccessTestkit from "../McpToolAccess.testkit.ts";

const tool = (name: string) =>
  Tool.make(name, {
    description: name,
    success: Schema.Struct({ ok: Schema.Boolean }),
    failure: OrchestratorMcpFailure,
    failureMode: "return",
  });

const DirectToolkit = Toolkit.make(
  tool("t3_thread_wait"),
  tool("delegate_task"),
  tool("t3_project_list"),
);

it.effect("a direct-tools provider session lists only the Codex direct tools", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const scope = (token: string): McpInvocationContext.McpThreadInvocationScope => ({
        environmentId: EnvironmentId.make("environment-direct"),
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
      const reads = McpToolAccess.reads(() => Effect.succeed({ ok: true }));
      const serverLayer = McpHttpServer.layerMcpTransport(
        Layer.mergeAll(
          McpHttpServer.toolkitRegistration(
            DirectToolkit,
            McpToolAccess.toLayer(DirectToolkit, {
              t3_thread_wait: reads,
              delegate_task: reads,
              t3_project_list: reads,
            }),
          ),
          McpHttpServer.layerToolSearch,
        ),
      ).pipe(
        Layer.provide(ServerSettings.layerTest()),
        Layer.provide(McpToolAccessTestkit.liveThreadsLayer),
        Layer.provide(
          Layer.mock(McpSessionRegistry.McpSessionRegistry)({
            resolve: (token) => Effect.succeed(scope(token)),
          }),
        ),
      );
      yield* HttpRouter.serve(serverLayer, { disableListenLog: true, disableLogger: true }).pipe(
        Layer.build,
      );
      const httpClient = yield* HttpClient.HttpClient;
      const listed = (token: string, extra: Record<string, string>) =>
        Effect.gen(function* () {
          const headers = {
            accept: "application/json, text/event-stream",
            authorization: `Bearer ${token}`,
            ...extra,
          };
          const initialize = yield* httpClient.post("/mcp", {
            headers,
            body: HttpBody.text(
              `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"probe","version":"1.0.0"}}}`,
              "application/json",
            ),
          });
          const response = yield* httpClient.post("/mcp", {
            headers: {
              ...headers,
              "mcp-session-id": initialize.headers["mcp-session-id"]!,
              "mcp-protocol-version": "2025-06-18",
            },
            body: HttpBody.text(
              `{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}`,
              "application/json",
            ),
          });
          const body = (yield* response.json) as {
            result: { tools: ReadonlyArray<{ name: string }> };
          };
          return body.result.tools.map((listed) => listed.name).sort();
        });

      expect(yield* listed("directToken", { [MCP_DIRECT_TOOLS_HEADER]: "1" })).toEqual([
        "delegate_task",
        "fwai_code_thread_wait",
      ]);
      expect(yield* listed("plainToken", {})).toEqual([
        "delegate_task",
        "fwai_code_project_list",
        "fwai_code_thread_wait",
      ]);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);
