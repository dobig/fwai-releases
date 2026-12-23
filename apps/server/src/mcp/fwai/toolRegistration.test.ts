import { expect, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { EnvironmentId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { McpSchema, McpServer, Tool, Toolkit } from "effect/ai";

import * as FwaiPeerLinksOff from "../../fwai/peerLinksOff.ts";
import * as PersonalAgentService from "../../personalAgent/PersonalAgentService.ts";
import * as McpHttpServer from "../McpHttpServer.ts";
import * as McpInvocationContext from "../McpInvocationContext.ts";
import * as McpToolAccess from "../McpToolAccess.ts";
import * as McpToolAccessTestkit from "../McpToolAccess.testkit.ts";
import * as FwaiToolRegistration from "./toolRegistration.ts";

// Upstream's tool_search and tool_call reach every tool by name. They must see fwai's
// agent-facing names, and calls through them must pass the personal-agent gate.

const requestThreadId = ThreadId.make("thread-colleague-request");
const ownThreadId = ThreadId.make("thread-own");

const invocationFor = (threadId: ThreadId) => ({
  environmentId: EnvironmentId.make("environment-fwai-tools"),
  requestNamespace: `session-${threadId}`,
  thread: {
    threadId,
    providerSessionId: `session-${threadId}`,
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
  client: undefined,
  capabilities: new Set<never>(),
  issuedAt: 1,
  toolExposure: "deferred-proxy" as const,
});

const client = McpSchema.McpServerClient.of({
  clientId: 1,
  clientCapabilities: {},
  clientInfo: { name: "fwai-tools-test", version: "1.0.0" },
  protocolVersion: "2025-06-18",
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "fwai-tools-test", version: "1.0.0" },
  },
  getClient: Effect.die("unused"),
});

const probeTool = (name: string, description: string) =>
  Tool.make(name, {
    description,
    success: Schema.Struct({ ran: Schema.String }),
  });

const ProbeToolkit = Toolkit.make(
  probeTool("t3_probe", "Counts probes; read them with t3_probe_read."),
  probeTool("fwai_agent_propose", "Proposes an answer to a colleague."),
  probeTool("t3_peer_hidden", "A peer link tool."),
);

const layerProbe = (calls: Array<string>) => {
  const ran = (name: string) =>
    McpToolAccess.reads(() => Effect.sync(() => (calls.push(name), { ran: name })));
  return Layer.mergeAll(
    McpHttpServer.toolkitRegistration(
      ProbeToolkit,
      McpToolAccess.toLayer(ProbeToolkit, {
        t3_probe: ran("t3_probe"),
        fwai_agent_propose: ran("fwai_agent_propose"),
        t3_peer_hidden: ran("t3_peer_hidden"),
      }),
    ),
    McpHttpServer.layerToolSearch,
  ).pipe(
    Layer.provide(Layer.succeed(FwaiPeerLinksOff.DisabledMcpTools, new Set(["t3_peer_hidden"]))),
    Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
    Layer.provide(
      Layer.mergeAll(
        McpToolAccessTestkit.liveThreadsLayer,
        Layer.mock(PersonalAgentService.PersonalAgentService)({
          isRequestThread: (threadId) => threadId === requestThreadId,
        }),
      ),
    ),
    Layer.provideMerge(NodeServices.layer),
  );
};

const call = (threadId: ThreadId, name: string, args: Record<string, unknown>) =>
  Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    return yield* server
      .callTool({ name, arguments: args })
      .pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, invocationFor(threadId)),
        Effect.provideService(McpSchema.McpServerClient, client),
        Effect.result,
      );
  });

const text = (result: unknown) => JSON.stringify(result);

it.effect("tool_search finds tools under their agent-facing names and text", () => {
  const calls: Array<string> = [];
  return Effect.gen(function* () {
    const found = yield* call(ownThreadId, "tool_search", { query: "probes" });
    expect(found._tag).toBe("Success");
    const tools = (
      found as { success: { structuredContent: { tools: ReadonlyArray<{ name: string }> } } }
    ).success.structuredContent.tools;
    expect(tools).toEqual([
      expect.objectContaining({
        name: "fwai_code_probe",
        description: "Counts probes; read them with fwai_code_probe_read.",
      }),
    ]);
    expect(text(yield* call(ownThreadId, "tool_search", { query: "peer link" }))).not.toContain(
      "peer_hidden",
    );
  }).pipe(Effect.provide(layerProbe(calls)));
});

it.effect("tool_call reaches a tool by its agent-facing name only", () => {
  const calls: Array<string> = [];
  return Effect.gen(function* () {
    yield* call(ownThreadId, "tool_call", { name: "fwai_code_probe", arguments: {} });
    expect(calls).toEqual(["t3_probe"]);
    const internal = yield* call(ownThreadId, "tool_call", { name: "t3_probe", arguments: {} });
    expect(text(internal)).toContain("not found");
    const hidden = yield* call(ownThreadId, "tool_call", {
      name: "t3_peer_hidden",
      arguments: {},
    });
    expect(text(hidden)).toContain("not found");
    expect(calls).toEqual(["t3_probe"]);
  }).pipe(Effect.provide(layerProbe(calls)));
});

it.effect("tool_call and tool_search keep a colleague request's thread to the agent tools", () => {
  const calls: Array<string> = [];
  return Effect.gen(function* () {
    const refused = yield* call(requestThreadId, "tool_call", {
      name: "fwai_code_probe",
      arguments: {},
    });
    expect(text(refused)).toContain('"isError":true');
    expect(text(refused)).toContain("fwai_code_agent_propose");
    expect(calls).toEqual([]);

    const searched = yield* call(requestThreadId, "tool_search", { query: "probes" });
    expect(text(searched)).toContain("fwai_code_agent_propose");
    expect(text(searched)).not.toContain('"name":"fwai_code_probe"');

    yield* call(requestThreadId, "tool_call", { name: "fwai_code_agent_propose", arguments: {} });
    expect(calls).toEqual(["fwai_agent_propose"]);
  }).pipe(Effect.provide(layerProbe(calls)));
});

it("schedule_task's description claims timed requests from the provider's own scheduler", () => {
  const description = FwaiToolRegistration.withFwaiToolDescription({
    name: "schedule_task",
    description: "Create scheduled work.",
  });
  expect(description).toMatch(/^Create scheduled work\. Use it for any timed or recurring request/);
  expect(
    FwaiToolRegistration.withFwaiToolDescription({ name: "t3_probe", description: "Probe." }),
  ).toBe("Probe.");
});
