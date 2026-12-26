import { expect, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { EnvironmentId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import { CODEX_DIRECT_ONLY_T3_TOOL_SET } from "@t3tools/provider-core/server/mcpSession";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { McpSchema, McpServer, Tool, Toolkit } from "effect/ai";

import * as FwaiPeerLinksOff from "../../fwai/peerLinksOff.ts";
import * as FwaiCodex from "../../orchestration-v2/Adapters/fwai/codexAdapter.ts";
import * as McpHttpServer from "../McpHttpServer.ts";
import * as McpInvocationContext from "../McpInvocationContext.ts";
import * as McpToolAccess from "../McpToolAccess.ts";
import * as McpToolAccessTestkit from "../McpToolAccess.testkit.ts";
import * as FwaiToolRegistration from "./toolRegistration.ts";

// Upstream's tools are `t3_*` and fwai's `fwai_*` in source; agents call both `fwai_code_*`.

const threadId = ThreadId.make("thread-tool-names");

const invocation = {
  environmentId: EnvironmentId.make("environment-tool-names"),
  requestNamespace: "session-tool-names",
  thread: {
    threadId,
    providerSessionId: "session-tool-names",
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
  client: undefined,
  capabilities: new Set<never>(),
  issuedAt: 1,
};

const client = McpSchema.McpServerClient.of({
  clientId: 1,
  clientCapabilities: {},
  clientInfo: { name: "fwai-tool-names-test", version: "1.0.0" },
  protocolVersion: "2025-06-18",
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "fwai-tool-names-test", version: "1.0.0" },
  },
  getClient: Effect.die("unused"),
});

const probe = (name: string) =>
  Tool.make(name, {
    description: `Probe ${name}.`,
    success: Schema.Struct({ ran: Schema.String }),
  });

const registration = <Tools extends Record<string, Tool.Any>>(
  toolkit: Toolkit.Toolkit<Tools>,
  calls: Array<string>,
) =>
  McpHttpServer.toolkitRegistration(
    toolkit,
    McpToolAccess.toLayer(
      toolkit,
      Object.fromEntries(
        Object.keys(toolkit.tools).map((name) => [
          name,
          McpToolAccess.reads(() => Effect.sync(() => (calls.push(name), { ran: name }))),
        ]),
      ) as never,
    ),
  );

const serve = (layer: Layer.Layer<never, never, McpServer.McpServer>) =>
  layer.pipe(
    Layer.provide(Layer.succeed(FwaiPeerLinksOff.DisabledMcpTools, new Set<string>())),
    Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
    Layer.provide(McpToolAccessTestkit.liveThreadsLayer),
    Layer.provideMerge(NodeServices.layer),
  );

const startupDefect = (layer: Layer.Layer<never, never, McpServer.McpServer>) =>
  Effect.gen(function* () {
    const exit = yield* Effect.exit(Effect.provide(Effect.void, serve(layer)));
    expect(Exit.isFailure(exit)).toBe(true);
    return Exit.isFailure(exit) ? Cause.pretty(exit.cause) : "";
  });

it.effect("an fwai_ tool reaches agents as fwai_code_ and is called by that name", () => {
  const calls: Array<string> = [];
  return Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    expect(server.tools.map(({ tool }) => tool.name)).toEqual([
      "fwai_code_probe",
      "fwai_code_agent_inbox",
      "delegate_task",
    ]);
    for (const name of ["fwai_code_agent_inbox", "fwai_code_probe", "delegate_task"]) {
      yield* server
        .callTool({ name, arguments: {} })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
          Effect.provideService(McpSchema.McpServerClient, client),
        );
    }
    expect(calls).toEqual(["fwai_agent_inbox", "t3_probe", "delegate_task"]);
  }).pipe(
    Effect.provide(
      serve(
        registration(
          Toolkit.make(probe("t3_probe"), probe("fwai_agent_inbox"), probe("delegate_task")),
          calls,
        ),
      ),
    ),
  );
});

it.effect("t3_x and fwai_x in one server stop it from starting", () =>
  Effect.gen(function* () {
    const together = yield* startupDefect(
      registration(Toolkit.make(probe("t3_agent_inbox"), probe("fwai_agent_inbox")), []),
    );
    expect(together).toContain(
      "MCP tools t3_agent_inbox and fwai_agent_inbox would both reach agents as fwai_code_agent_inbox",
    );
    const apart = yield* startupDefect(
      Layer.mergeAll(
        registration(Toolkit.make(probe("fwai_link_peers")), []),
        registration(Toolkit.make(probe("t3_link_peers")), []),
      ),
    );
    expect(apart).toContain("would both reach agents as fwai_code_link_peers");
  }),
);

it.effect("an fwai_ tool missing from FWAI_MCP_TOOLS stops the server from starting", () =>
  Effect.gen(function* () {
    expect(yield* startupDefect(registration(Toolkit.make(probe("fwai_unlisted")), []))).toContain(
      "MCP tool fwai_unlisted is missing from FWAI_MCP_TOOLS",
    );
  }),
);

it("Codex's direct-only registration matches upstream's tools by their agent-facing names", () => {
  expect(FwaiCodex.directOnlyToolNames).toEqual([
    "fwai_code_thread_wait",
    "delegate_task",
    "fwai_code_plugin_query",
    "fwai_code_plugin_call",
  ]);
  for (const name of FwaiCodex.directOnlyToolNames) {
    expect(FwaiToolRegistration.isCodexDirectTool(CODEX_DIRECT_ONLY_T3_TOOL_SET, name)).toBe(true);
  }
  expect(
    FwaiToolRegistration.hasAgentToolName(CODEX_DIRECT_ONLY_T3_TOOL_SET, "t3_thread_wait"),
  ).toBe(false);
  expect(
    FwaiToolRegistration.hasAgentToolName(CODEX_DIRECT_ONLY_T3_TOOL_SET, "fwai_code_thread_read"),
  ).toBe(false);
});
