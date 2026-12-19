import { NodeHttpServer } from "@effect/platform-node";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import {
  EnvironmentId,
  type OrchestrationV2Run,
  OrchestratorMcpFailure,
  ProviderInstanceId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { Tool, Toolkit } from "effect/ai";
import { HttpBody, HttpClient, HttpRouter } from "effect/http";

import * as ChatBotStore from "../../chatBot/ChatBotStore.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as McpClientInput from "../McpClientInput.ts";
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
    // fwai: it also counts as a group chat caller, whose tool off the list waits for an owner.
    Effect.map((body) => {
      expect(body).toContain('"isError":true');
      expect(body).not.toContain('\\"ran\\"');
    }),
  ),
);

// A group run's call that waits for its bot's owner, over the real `/mcp` transport and
// registration chain: nothing here provides `McpClientInput`, and the client is sessionless.

const groupThreadId = ThreadId.make("chat-bot-delivery-delivery-1");

const groupScope: McpInvocationContext.McpThreadInvocationScope = {
  environmentId: EnvironmentId.make("environment"),
  requestNamespace: "token",
  thread: {
    threadId: groupThreadId,
    providerSessionId: "token",
    providerInstanceId,
    subagent: false,
  },
  client: undefined,
  capabilities: new Set(["orchestration"]),
  issuedAt: 1,
};

/** The delivery's run in its side chat: a group run, below full access. */
const groupRun = {
  id: RunId.make("run-1"),
  threadId: groupThreadId,
  ordinal: 1,
  status: "running",
  startedAt: DateTime.makeUnsafe(0),
  completedAt: null,
  actingAccountId: "alice",
  originBotDeliveryId: "delivery-1",
  botDeliveryId: "delivery-1",
} as unknown as OrchestrationV2Run;

const Probe = {
  parameters: Schema.Struct({ html: Schema.optional(Schema.String) }),
  success: Schema.Struct({ ran: Schema.String }),
};
const OwnerProbeToolkit = Toolkit.make(
  Tool.make("html_render", Probe),
  Tool.make("pull_request_create", Probe),
);

const runs: Array<string> = [];

const groupRegistration = McpHttpServer.toolkitRegistration(
  OwnerProbeToolkit,
  McpToolAccess.toLayer(OwnerProbeToolkit, {
    html_render: McpToolAccess.reads(() =>
      Effect.sync(() => {
        runs.push("html_render");
        return { ran: "html_render" };
      }),
    ),
    // Like the real one: its push hook asks its own question once the call may go ahead.
    // Like the real one: a hook edited while the person reads the question is asked about again.
    pull_request_create: McpToolAccess.reads(() =>
      Effect.gen(function* () {
        const reply = yield* McpClientInput.answered("push-hooks");
        const approved = reply?.answer === "accepted" ? Number(reply.state.slice(6)) : 0;
        if (reply !== undefined && reply.answer !== "accepted") return { ran: reply.answer };
        if (approved < 2) {
          const hooks = yield* McpClientInput.askApproval({
            key: "push-hooks",
            state: `hooks-${approved + 1}`,
            message: `Run this repository's pre-push hook (version ${approved + 1})?`,
          });
          if (hooks !== "accepted") return { ran: hooks };
        }
        runs.push("pull_request_create");
        return { ran: "pull_request_create" };
      }),
    ),
  }),
);

interface Asked {
  readonly key: string | undefined;
  readonly message: string | undefined;
  readonly requestState: string | undefined;
  readonly result: Record<string, unknown>;
}

const withServer = <A, E>(
  body: (input: {
    readonly call: (
      name: string,
      args: object,
      continuation?: { readonly key: string; readonly action: string; readonly state: string },
    ) => Effect.Effect<Asked>;
    readonly sessions: McpProviderSessions.McpProviderSessions["Service"];
  }) => Effect.Effect<A, E>,
) =>
  Effect.scoped(
    Effect.gen(function* () {
      const sessionsContext = yield* Layer.build(McpProviderSessions.layer);
      const sessions = Context.get(sessionsContext, McpProviderSessions.McpProviderSessions);
      // The thread's adapter shows T3's own requests and passes on the owner's answers.
      yield* sessions.showsApprovalRequests(providerInstanceId);
      const serverLayer = McpHttpServer.layerMcpTransport(groupRegistration).pipe(
        Layer.provide(ServerSettings.layerTest()),
        Layer.provide(
          Layer.mock(McpSessionRegistry.McpSessionRegistry)({
            resolve: (token) => Effect.succeed(token === "token" ? groupScope : undefined),
          }),
        ),
        Layer.provide(
          Layer.mergeAll(
            Layer.succeedContext(sessionsContext),
            Layer.mock(ChatBotStore.ChatBotStore)({ get: () => Effect.undefined }),
            Layer.mock(ThreadManagement.ThreadManagementService)({
              getThreadShell: (id) => Effect.succeed(liveThreadShell(id)),
            }),
            Layer.mock(ProjectionStore.ProjectionStoreV2)({
              getThreadShell: () => Effect.succeed(null),
              getThreadRecords: () =>
                Effect.succeed({
                  thread: {
                    activeProviderThreadId: null,
                    projectId: "project-bot",
                    worktreePath: null,
                    runtimeMode: "approval-required",
                  },
                  runs: [groupRun],
                  turnItems: [],
                } as never),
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
      const call = (
        name: string,
        args: object,
        continuation?: { readonly key: string; readonly action: string; readonly state: string },
      ) =>
        http
          .post("/mcp", {
            headers: {
              accept: "application/json, text/event-stream",
              authorization: "Bearer token",
              "mcp-method": "tools/call",
              "mcp-name": name,
              "mcp-protocol-version": "2026-07-28",
            },
            body: HttpBody.text(
              JSON.stringify({
                jsonrpc: "2.0",
                id: 1,
                method: "tools/call",
                params: {
                  name,
                  arguments: args,
                  ...(continuation === undefined
                    ? {}
                    : {
                        inputResponses: { [continuation.key]: { action: continuation.action } },
                        requestState: continuation.state,
                      }),
                  _meta: {
                    "io.modelcontextprotocol/protocolVersion": "2026-07-28",
                    "io.modelcontextprotocol/clientCapabilities": { elicitation: { form: {} } },
                    "io.modelcontextprotocol/clientInfo": { name: "claude", version: "1.0.0" },
                  },
                },
              }),
              "application/json",
            ),
          })
          .pipe(
            Effect.flatMap((response) => response.json),
            Effect.map((body) => {
              const result = (body as { readonly result: Record<string, unknown> }).result;
              const requests = (result.inputRequests ?? {}) as Record<
                string,
                { readonly params: { readonly message: string } }
              >;
              const [key, request] = Object.entries(requests)[0] ?? [];
              return {
                key,
                message: request?.params.message,
                requestState: result.requestState as string | undefined,
                result,
              } satisfies Asked;
            }),
            Effect.orDie,
          );
      return yield* body({ call, sessions });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest));

it.effect("a sessionless client gets the owner's question as the call's answer, then runs it", () =>
  withServer(({ call, sessions }) =>
    Effect.gen(function* () {
      runs.length = 0;
      const first = yield* call("html_render", { html: "<p>x</p>" });
      expect(first.result).toMatchObject({ resultType: "input_required" });
      expect(first.key).toBe("group-owner");
      expect(first.message).toContain("Tool: html_render");
      expect(runs).toEqual([]);
      // A reply only the client made, without the owner's answer on the card, runs nothing.
      const madeUp = yield* call(
        "html_render",
        { html: "<p>x</p>" },
        { key: "group-owner", action: "accept", state: first.requestState! },
      );
      expect(JSON.stringify(madeUp.result)).toContain("did not approve");
      expect(runs).toEqual([]);
      // The owner approves on the card; the client calls again with its reply.
      const asked = yield* call("html_render", { html: "<p>x</p>" });
      yield* sessions.answerApprovalRequests(groupThreadId, asked.message!, true);
      const approved = yield* call(
        "html_render",
        { html: "<p>x</p>" },
        { key: "group-owner", action: "accept", state: asked.requestState! },
      );
      expect(approved.result).toMatchObject({ structuredContent: { ran: "html_render" } });
      expect(runs).toEqual(["html_render"]);
    }),
  ),
);

it.effect(
  "an approved call's own questions (push hooks, asked twice) do not ask the owner again",
  () =>
    withServer(({ call, sessions }) =>
      Effect.gen(function* () {
        runs.length = 0;
        const owner = yield* call("pull_request_create", {});
        expect(owner.key).toBe("group-owner");
        yield* sessions.answerApprovalRequests(groupThreadId, owner.message!, true);
        let asked = yield* call(
          "pull_request_create",
          {},
          { key: "group-owner", action: "accept", state: owner.requestState! },
        );
        // The hook asks twice; the owner's approval holds for both.
        for (const version of [1, 2]) {
          expect(asked.key).toBe("push-hooks");
          expect(asked.message).toContain(`version ${version}`);
          yield* sessions.answerApprovalRequests(groupThreadId, asked.message!, true);
          asked = yield* call(
            "pull_request_create",
            {},
            { key: "push-hooks", action: "accept", state: asked.requestState! },
          );
        }
        expect(asked.result).toMatchObject({ structuredContent: { ran: "pull_request_create" } });
        expect(runs).toEqual(["pull_request_create"]);
      }),
    ),
);

it.effect("a call that ended keeps no approval to send again, not even with a made-up reply", () =>
  withServer(({ call, sessions }) =>
    Effect.gen(function* () {
      runs.length = 0;
      const asked = yield* call("html_render", { html: "<p>x</p>" });
      yield* sessions.answerApprovalRequests(groupThreadId, asked.message!, true);
      const done = yield* call(
        "html_render",
        { html: "<p>x</p>" },
        { key: "group-owner", action: "accept", state: asked.requestState! },
      );
      expect(done.result).toMatchObject({ structuredContent: { ran: "html_render" } });
      // Its bearer token replays the same call with a reply to some other question.
      const replay = yield* call(
        "html_render",
        { html: "<p>x</p>" },
        { key: "push-hooks", action: "accept", state: "hooks-1" },
      );
      expect(replay.key).toBe("group-owner");
      expect(runs).toEqual(["html_render"]);
    }),
  ),
);
