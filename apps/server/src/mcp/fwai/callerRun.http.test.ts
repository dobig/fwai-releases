import { NodeHttpServer } from "@effect/platform-node";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  type OrchestrationV2Run,
  OrchestratorMcpFailure,
  ProviderInstanceId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { Tool, Toolkit } from "effect/ai";
import { HttpBody, HttpClient, HttpRouter } from "effect/http";

import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as McpHttpServer from "../McpHttpServer.ts";
import * as McpInvocationContext from "../McpInvocationContext.ts";
import * as McpSessionRegistry from "../McpSessionRegistry.ts";
import * as McpToolAccess from "../McpToolAccess.ts";
import { liveThreadShell } from "../McpToolAccess.testkit.ts";

// #20: `/mcp` auth reads the calling run, so a collaborator's approval ceiling reaches every tool.
const threadId = ThreadId.make("thread-shared-full-access");
const providerInstanceId = ProviderInstanceId.make("codex");

const probe = {
  success: Schema.Struct({ ran: Schema.String }),
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagement.ThreadManagementService,
  ],
};
const ProbeToolkit = Toolkit.make(Tool.make("changes_environment", probe));
const probeRegistration = McpHttpServer.toolkitRegistration(
  ProbeToolkit,
  McpToolAccess.toLayer(ProbeToolkit, {
    changes_environment: McpToolAccess.writesEnvironment(() => Effect.succeed({ ran: "ran" })),
  }),
);

const scope: McpInvocationContext.McpThreadInvocationScope = {
  environmentId: EnvironmentId.make("environment"),
  requestNamespace: "token",
  thread: { threadId, providerSessionId: "token", providerInstanceId, subagent: false },
  client: undefined,
  capabilities: new Set(["orchestration"]),
  issuedAt: 1,
};

const run = (status: OrchestrationV2Run["status"], actingAccountId?: string) =>
  ({
    id: RunId.make("run-1"),
    threadId,
    ordinal: 1,
    status,
    startedAt: DateTime.makeUnsafe(0),
    completedAt: null,
    ...(actingAccountId === undefined
      ? {}
      : { actingAccountId, runtimeModeCeiling: "approval-required" }),
  }) as unknown as OrchestrationV2Run;

const callThroughMcp = (runs: Effect.Effect<ReadonlyArray<OrchestrationV2Run>, never>) =>
  Effect.scoped(
    Effect.gen(function* () {
      const serverLayer = McpHttpServer.layerMcpTransport(probeRegistration).pipe(
        Layer.provide(ServerSettings.layerTest()),
        Layer.provide(
          Layer.mock(McpSessionRegistry.McpSessionRegistry)({
            resolve: (token) => Effect.succeed(token === "token" ? scope : undefined),
          }),
        ),
        Layer.provide(
          Layer.mergeAll(
            Layer.mock(ThreadManagement.ThreadManagementService)({
              getThreadShell: (id) => Effect.succeed(liveThreadShell(id)),
            }),
            Layer.mock(ProjectionStore.ProjectionStoreV2)({
              getThreadShell: () => Effect.succeed(null),
              getThreadRecords: () =>
                runs.pipe(
                  Effect.map(
                    (list) =>
                      ({
                        thread: { activeProviderThreadId: null },
                        runs: list,
                        turnItems: [],
                      }) as never,
                  ),
                ),
            }),
            NodeServices.layer,
            NodeCrypto.layer,
          ),
        ),
      );
      yield* HttpRouter.serve(serverLayer, { disableListenLog: true, disableLogger: true }).pipe(
        Layer.build,
      );
      const http = yield* HttpClient.HttpClient;
      const headers = {
        accept: "application/json, text/event-stream",
        authorization: "Bearer token",
      };
      const initialize = yield* http.post("/mcp", {
        headers,
        body: HttpBody.text(
          `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"probe","version":"1.0.0"}}}`,
          "application/json",
        ),
      });
      const called = yield* http.post("/mcp", {
        headers: {
          ...headers,
          "mcp-session-id": initialize.headers["mcp-session-id"]!,
          "mcp-protocol-version": "2025-06-18",
        },
        body: HttpBody.text(
          `{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"changes_environment","arguments":{}}}`,
          "application/json",
        ),
      });
      return JSON.stringify(yield* called.json);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest));

it.effect.each([
  ["running", "capability_denied"],
  ["waiting", "capability_denied"],
  ["completed", "capability_denied"],
] as const)("a collaborator run that is %s cannot change the environment", ([status, code]) =>
  callThroughMcp(Effect.succeed([run(status, "account:bob")])).pipe(
    Effect.map((body) => expect(body).toContain(code)),
  ),
);

it.effect("the owner's run on the same full-access thread can", () =>
  callThroughMcp(Effect.succeed([run("running")])).pipe(
    Effect.map((body) => {
      expect(body).toContain('\\"ran\\"');
      expect(body).not.toContain("capability_denied");
    }),
  ),
);

it.effect("an unreadable calling run is refused", () =>
  callThroughMcp(Effect.die("unreadable")).pipe(
    // fwai: it also counts as a group chat caller, whose allowlist hides the tool.
    Effect.map((body) => {
      expect(body).toContain('"error"');
      expect(body).not.toContain('\\"ran\\"');
    }),
  ),
);
